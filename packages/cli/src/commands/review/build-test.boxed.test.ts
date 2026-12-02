/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from './build-test.js';
import { CONTAINER_HOME, containerCommandEnv } from './lib/sandboxed-exec.js';

// 【補足】このファイルの役割: build-test.ts の run()（レビュー対象 PR のコマンドを
// 1 つ実行する中核関数）のうち、「コンテナ（docker 等）で隔離して実行する分岐」を検証する。
// - 実際のコンテナランタイムは起動しない。node:child_process の spawnSync をモックし、
//   run() が docker や npm に渡した argv / 環境変数だけを観察する。
// - lib/sandboxed-exec.js もモックし、サンドボックス判定を常に「container (docker)」に固定する。
// - 主題は「ルートの build スクリプトが宣言したヒープ（--max-old-space-size）が、
//   build / install コマンドではコンテナへ届き、test コマンドには渡らないこと」と、
//   npm の node-options をコンテナと同じ条件（ホストの設定や変数を見ない）で問い合わせること。
// 関連: build-test.ts の containerised() / npmNodeOptions() / buildRunEnv()。

// `run()` on its boxed branch: a sandboxed review is how `/review` runs a
// PR's own commands, and no runtime is needed to see the argv it is handed.
//
// 日本語
// コンテナ分岐（boxed）での `run()` を検証する。サンドボックス化したレビューは、`/review` が
// PR 自身のコマンドを実行する方法であり、渡される argv を確かめるだけならランタイムは不要。
// 【補足】vi.hoisted() は vi.mock() の工場関数（モジュール読み込み時に先に実行される）から
// 参照する値を、import より前に用意するための仕組み。mountRoot は beforeEach で一時
// ディレクトリに差し替え、mountRootFor() のモックがそれを返す。
const mocks = vi.hoisted(() => ({
  spawnSync: vi.fn(),
  mountRoot: '',
}));

// 【補足】spawnSync だけを差し替え、他の child_process API は本物を残す。
// `default` にも入れているのは、default import 経由で参照される場合にも効かせるため。
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    default: { ...actual, spawnSync: mocks.spawnSync },
    spawnSync: mocks.spawnSync,
  };
});

// 【補足】サンドボックス関連の判定を固定するモック:
// - sandboxVerdict: 常に docker コンテナで実行すると判定させる
// - mountRootFor: マウントするルートを一時ディレクトリにする
// - containerPathFor: コンテナ内の作業ディレクトリ（--workdir）を固定値にする
// - runtimeIsRootless / reviewSandboxImage: 実環境を調べずに固定値を返す
// containerCommandEnv や CONTAINER_HOME などは本物（actual）を使う。
vi.mock('./lib/sandboxed-exec.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./lib/sandboxed-exec.js')>();
  return {
    ...actual,
    sandboxVerdict: () => ({ kind: 'container', runtime: 'docker' }),
    mountRootFor: () => mocks.mountRoot,
    containerPathFor: () => '/workspace/review-pr-9',
    runtimeIsRootless: () => false,
    reviewSandboxImage: () => 'example/image:tag',
  };
});

describe('run (boxed): the declared heap reaches the container', () => {
  let root: string;
  // 【補足】各テストの前に、build スクリプトでヒープ 6144MB を宣言した package.json を持つ
  // 一時リポジトリを作る。run() はここから declaredBuildHeapMb() でヒープ値を読み取る。
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'bt-boxed-'));
    mocks.mountRoot = root;
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        scripts: {
          build: 'cross-env NODE_OPTIONS="--max-old-space-size=6144" node b.js',
        },
      }),
    );
    mocks.spawnSync.mockReset();
    // The host asks npm for the tree's own node-options; the runtime runs
    // the command.
    // ホストは npm にツリー自身の node-options を尋ね、コマンドはランタイム（docker）が実行する。
    // 【補足】そのため file === 'npm' の呼び出しにだけ node-options（preload 付き、ヒープ 512MB）を
    // 返し、docker の呼び出しは空出力で成功させる。
    mocks.spawnSync.mockImplementation((file: string) => ({
      status: 0,
      signal: null,
      stdout:
        file === 'npm'
          ? '--require=/w/preload.cjs --max-old-space-size=512\n'
          : '',
      stderr: '',
    }));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  // 【補足】callsOf: 指定した実行ファイル（'docker' / 'npm'）に対する spawnSync 呼び出しだけを抽出する。
  // envEntries: 最初の docker 呼び出しの argv から `--env` の直後の値（KEY=VALUE）を集める。
  const callsOf = (file: string): unknown[][] =>
    mocks.spawnSync.mock.calls.filter((c) => c[0] === file);
  const envEntries = (): string[] => {
    const args = callsOf('docker')[0]![1] as string[];
    return args.filter((_, i) => args[i - 1] === '--env');
  };

  // 【補足】build と install のコマンドには宣言ヒープを NODE_OPTIONS と npm_config_node_options
  // の両方で渡し、test コマンドにはどちらも渡さないことを検証する。npm はライフサイクル
  // スクリプトで NODE_OPTIONS を自身の node-options で置き換えるため、両方に入れないと
  // ヒープの引き上げが効かない。
  it('hands a build and an install the heap, and a test none', () => {
    for (const kind of ['build', 'install'] as const) {
      mocks.spawnSync.mockClear();
      run('npm run build', root, 30_000, kind);
      expect(callsOf('docker')).toHaveLength(1);
      expect(envEntries()).toContain('NODE_OPTIONS=--max-old-space-size=6144');
      // The tree's own npm options, raised and kept whole.
      // ツリー自身の npm オプションは、ヒープだけを引き上げ、それ以外（--require など）はそのまま保つ。
      expect(envEntries()).toContain(
        'npm_config_node_options=--require=/w/preload.cjs --max-old-space-size=6144',
      );
    }
    mocks.spawnSync.mockClear();
    run('npm test', root, 30_000, 'test');
    expect(
      envEntries().some(
        (e) =>
          e.startsWith('NODE_OPTIONS=') ||
          e.startsWith('npm_config_node_options='),
      ),
    ).toBe(false);
  });

  // 【補足】node-options の問い合わせが「コンテナから見える設定」で行われることを検証する:
  // ツリーの .npmrc のみ（--userconfig / --globalconfig でユーザー・グローバル設定を無効化）、
  // 環境変数はコンテナ用のもの＋npm 起動に必要な最小限（PATH 等）だけで、ホストの
  // npm_config_node_options や秘密の変数（QWEN_BT_SECRET）は渡さない。
  // ホストの値が混ざると、コンテナ内での実際の挙動と異なる値を読んでしまううえ、秘密が漏れる。
  it("asks npm what the container sees: the tree's .npmrc, no user or global file, no host variable", () => {
    vi.stubEnv('npm_config_node_options', '--max-old-space-size=700');
    vi.stubEnv('QWEN_BT_SECRET', 'host-secret');
    try {
      run('npm run build', root, 30_000, 'build');
      const [, args, opts] = callsOf('npm')[0]! as [
        string,
        string[],
        { cwd: string; env: NodeJS.ProcessEnv },
      ];
      expect(args.slice(0, 3)).toEqual(['config', 'get', 'node-options']);
      expect(args).toContain('--userconfig');
      expect(args).toContain('--globalconfig');
      expect(opts.cwd).toBe(root);
      // The container's own environment, where npm expands a `${VAR}` — and
      // of the host's, only what npm needs to start.
      // npm が `${VAR}` を展開する環境はコンテナ自身のもので、ホストからは npm の起動に
      // 必要なものだけを渡す。
      // 【補足】下の 2 つの expect で「必要なものはすべて含む」「それ以外は含まない」を両方確かめる。
      const startup = ['path', 'pathext', 'systemroot', 'comspec'];
      const own = containerCommandEnv({
        tmpDir: root,
        kind: 'build',
        heapMb: 6144,
      }).map((e) => e.slice(0, e.indexOf('=')));
      expect(
        Object.keys(opts.env).filter((k) => !startup.includes(k.toLowerCase())),
      ).toEqual(expect.arrayContaining([...own, 'PWD']));
      expect(
        Object.keys(opts.env).every(
          (k) =>
            startup.includes(k.toLowerCase()) || own.includes(k) || k === 'PWD',
        ),
      ).toBe(true);
      expect(opts.env['PWD']).toBe('/workspace/review-pr-9');
      expect(opts.env['HOME']).toBe(CONTAINER_HOME);
      // A stand-in, so no preload runs on the host.
      // NODE_OPTIONS は代役（stand-in）の値に置き換わるので、ホスト上で preload は実行されない。
      expect(opts.env['NODE_OPTIONS']).not.toContain('--max-old-space-size');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
