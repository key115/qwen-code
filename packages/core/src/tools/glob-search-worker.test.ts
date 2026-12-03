/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { Config } from '../config/config.js';
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { GlobTool } from './glob.js';
import { ToolErrorType } from './tool-error.js';

// 【補足】このファイルの役割: glob ツール（glob.ts）がファイル検索を別スレッド/プロセスのワーカー
// （glob-search-worker.ts）で実行する仕組みを、本物のワーカーで検証する統合テスト。
// ワーカーに分けるのは、病的なパターン（バックトラックが爆発する正規表現的マッチ）でメインの
// イベントループが固まらないようにし、制限時間を超えたらワーカーごと強制終了できるようにするため。検証する観点:
//  - シンボリックリンク経由のパスでも同じ結果、ignore（.gitignore / .qwenignore）が効く、ルート外へ出ない
//  - 以前は重かったパターンが期限内に終わる
//  - 応答しないワーカーを期限超過・キャンセルで終了させ、次の検索は正常に動く
//  - ソース実行（tsx による開発モード）でも TypeScript のワーカーを読み込める

// 【補足】vi.hoisted() で作った値は vi.mock() のファクトリ（モジュール読み込み時に先に実行される）から参照できる。
// directory: esbuild でビルドしたワーカーの置き場所、stalled: true なら「応答しないワーカー」を使う。
// bundlePaths.js の resolveBundleDir() を差し替え、glob.ts がワーカー JS をこのディレクトリから探すようにする。
const globWorkerAssets = vi.hoisted(() => ({ directory: '', stalled: false }));
vi.mock('../utils/bundlePaths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/bundlePaths.js')>()),
  resolveBundleDir: () =>
    path.join(
      globWorkerAssets.directory,
      globWorkerAssets.stalled ? 'stalled' : '',
    ),
}));

describe('bounded Glob search (real worker)', () => {
  let temporary: string;
  let root: string;
  let config: Config;

  // 【補足】スイート開始時に一度だけ:
  //  1. glob-search-worker.ts を esbuild で 1 つの ESM ファイルにバンドルする（本番の配布物と同じ形）
  //     banner は、ESM 内で CommonJS の require を使えるようにするための前置きコード
  //  2. stalled/ に、何もせず永遠に生き続けるだけの偽ワーカーを置く
  beforeAll(async () => {
    globWorkerAssets.directory = await fs.mkdtemp(
      path.join(os.tmpdir(), 'glob-worker-asset-'),
    );
    const { build } = await import('esbuild');
    await build({
      entryPoints: [path.join(import.meta.dirname, 'glob-search-worker.ts')],
      outfile: path.join(globWorkerAssets.directory, 'glob-search-worker.js'),
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      banner: {
        js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
      },
    });
    const stalled = path.join(globWorkerAssets.directory, 'stalled');
    await fs.mkdir(stalled);
    // Exercise deadlines independently of matcher optimizations.
    // マッチャーの最適化の有無に関係なく、期限（deadline）処理そのものを検証できるようにする。
    await fs.writeFile(
      path.join(stalled, 'glob-search-worker.js'),
      'setInterval(() => {}, 1000);',
    );
  }, 30_000);

  afterAll(async () => {
    if (globWorkerAssets.directory)
      await fs.rm(globWorkerAssets.directory, { recursive: true, force: true });
  });

  // 【補足】テストごとに検索対象ルート session/ を作り、safe.ts と 32 文字名の .ts（重いパターンの対象）を置く。
  beforeEach(async () => {
    temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'glob-worker-test-'));
    root = path.join(temporary, 'session');
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, 'safe.ts'), 'safe');
    await fs.writeFile(
      path.join(root, 'a'.repeat(32) + '.ts'),
      'matcher witness',
    );
    config = {
      getTargetDir: () => root,
      getTruncateToolOutputLines: () => 1000,
      getWorkspaceContext: () => createMockWorkspaceContext(root),
      getFileService: () => new FileDiscoveryService(root),
      getFileFilteringOptions: () => ({
        respectGitIgnore: true,
        respectQwenIgnore: true,
      }),
    } as unknown as Config;
  });

  afterEach(async () => {
    globWorkerAssets.stalled = false;
    await fs.rm(temporary, { recursive: true, force: true });
  });

  // 【補足】containmentRoot（検索がこの外に出ないための境界）と実行時間上限を指定して GlobTool を作るヘルパー。
  const tool = (executionTimeoutMs = 10_000) =>
    new GlobTool(config, {
      containmentRoot: root,
      executionTimeoutMs,
    });

  // 【補足】作業ディレクトリがシンボリックリンク（Windows では junction）経由で指定されていても、
  // 実パス経由と同じファイルが見つかることを確認する（path 省略時と明示時の両方）。
  it('finds the same files through real and symlinked search paths', async () => {
    const realRoot = await fs.realpath(root);
    const alias = path.join(temporary, 'session-alias');
    await fs.symlink(realRoot, alias, 'junction');
    const aliasTool = new GlobTool(
      {
        ...config,
        getTargetDir: () => alias,
        getWorkspaceContext: () => createMockWorkspaceContext(realRoot),
        getFileService: () => new FileDiscoveryService(alias),
      } as unknown as Config,
      { containmentRoot: alias, executionTimeoutMs: 10_000 },
    );
    for (const searchPath of [undefined, alias]) {
      const result = await aliasTool
        .build({ pattern: '**/safe.ts', path: searchPath })
        .execute(new AbortController().signal);
      expect(result.error).toBeUndefined();
      expect(
        await Promise.all(
          (result.collectedFilePaths ?? []).map((file) => fs.realpath(file)),
        ),
      ).toEqual([path.join(realRoot, 'safe.ts')]);
    }
  });

  // 【補足】以前はバックトラックで非常に時間がかかったパターン（拡張 glob の +(...) や *? の 20 回繰り返し）でも、
  // 0.5 秒の期限内に「見つからない」として正常終了し、その後の検索も問題なく動くことを確認する。
  it.each(['+(?|?|?)Z', '*?'.repeat(20) + 'Z'])(
    'finishes formerly expensive matching for %s and permits the next search',
    async (pattern) => {
      const controller = new AbortController();
      // Keeps a missing-deadline regression bounded while retaining its wrong outcome.
      // 期限処理が壊れる回帰が起きてもテストが無限に待たないよう 5 秒で外側から中断する。その場合も誤った結果としてテストは失敗する。
      const fallback = setTimeout(
        () => controller.abort(new Error('outer test deadline')),
        5_000,
      );
      try {
        const result = await tool(500)
          .build({ pattern })
          .execute(controller.signal);
        expect(result.error).toBeUndefined();
        expect(result.returnDisplay).toBe('No files found');
        const next = await tool()
          .build({ pattern: 'safe.ts' })
          .execute(new AbortController().signal);
        expect(next.error).toBeUndefined();
        expect(next.collectedFilePaths).toEqual([path.join(root, 'safe.ts')]);
      } finally {
        clearTimeout(fallback);
      }
    },
    15_000,
  );

  // 【補足】応答しない偽ワーカーを使い、0.5 秒の期限で強制終了されてエラー（GLOB_EXECUTION_ERROR）になることを確認する。
  // heartbeat: 50ms 後に発火するタイマーが結果より先に動けた＝待機中もメインのイベントループが止まっていなかった証拠。
  // エラーメッセージにルートの絶対パスを含めない（情報漏えい防止）ことと、次の検索が正常に動くことも確認する。
  it('terminates an unresponsive worker and permits the next search', async () => {
    globWorkerAssets.stalled = true;
    const controller = new AbortController();
    const fallback = setTimeout(
      () => controller.abort(new Error('outer test deadline')),
      5_000,
    );
    let responsiveBeforeResult = false;
    const heartbeat = setTimeout(() => {
      responsiveBeforeResult = true;
    }, 50);
    try {
      const result = await tool(500)
        .build({ pattern: 'safe.ts' })
        .execute(controller.signal);
      expect(responsiveBeforeResult).toBe(true);
      expect(result.error?.type).toBe(ToolErrorType.GLOB_EXECUTION_ERROR);
      expect(result.llmContent).toContain('Glob search exceeded 0.5 seconds.');
      expect(result.llmContent).not.toContain(root);
      globWorkerAssets.stalled = false;
      const next = await tool()
        .build({ pattern: 'safe.ts' })
        .execute(new AbortController().signal);
      expect(next.error).toBeUndefined();
      expect(next.collectedFilePaths).toEqual([path.join(root, 'safe.ts')]);
    } finally {
      globWorkerAssets.stalled = false;
      clearTimeout(fallback);
      clearTimeout(heartbeat);
    }
  }, 15_000);

  // 【補足】`npm run dev` のようにビルドせず TypeScript ソースを直接動かす開発モードでも、
  // ワーカー（glob-search-worker.ts）を読み込めることを確認する。
  // 別の Node プロセスを tsx ローダー付き（--import tsx）で起動し、スクリプトを --eval で実行して結果 JSON を受け取る。
  it('loads the TypeScript worker in source development mode', async () => {
    const script = `
      import { GlobTool } from ${JSON.stringify(new URL('./glob.ts', import.meta.url).href)};
      import { FileDiscoveryService } from ${JSON.stringify(new URL('../services/fileDiscoveryService.ts', import.meta.url).href)};
      const root = ${JSON.stringify(root)};
      const config = {
        getTargetDir: () => root,
        getTruncateToolOutputLines: () => 1000,
        getWorkspaceContext: () => ({ getDirectories: () => [root] }),
        getFileService: () => new FileDiscoveryService(root),
        getFileFilteringOptions: () => ({ respectGitIgnore: true, respectQwenIgnore: true }),
      };
      const result = await new GlobTool(config, {
        containmentRoot: root, executionTimeoutMs: 10000,
      }).build({ pattern: 'safe.ts' }).execute(new AbortController().signal);
      process.stdout.write(JSON.stringify(result));
    `;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        '--import',
        createRequire(import.meta.url).resolve('tsx'),
        '--input-type=module',
        '--eval',
        script,
      ],
      { timeout: 30_000, encoding: 'utf8' },
    );
    const result = JSON.parse(stdout);
    expect(result.error).toBeUndefined();
    expect(result.collectedFilePaths).toEqual([path.join(root, 'safe.ts')]);
  }, 35_000);

  // 【補足】応答しないワーカーの実行中にユーザーが中断（300ms 後に abort）した場合、中断理由がエラーとして返り、
  // ワーカーは後片付けされて次の検索が正常に動くことを確認する。
  it('cancels an unresponsive worker and permits the next search', async () => {
    globWorkerAssets.stalled = true;
    const controller = new AbortController();
    const cancel = setTimeout(
      () => controller.abort(new Error('test cancellation')),
      300,
    );
    try {
      const result = await tool()
        .build({ pattern: '+(?|?|?)Z' })
        .execute(controller.signal);
      expect(result.error?.type).toBe(ToolErrorType.GLOB_EXECUTION_ERROR);
      expect(result.llmContent).toContain('test cancellation');
      globWorkerAssets.stalled = false;
      const next = await tool()
        .build({ pattern: 'safe.ts' })
        .execute(new AbortController().signal);
      expect(next.error).toBeUndefined();
      expect(next.collectedFilePaths).toEqual([path.join(root, 'safe.ts')]);
    } finally {
      globWorkerAssets.stalled = false;
      clearTimeout(cancel);
    }
  }, 15_000);

  // 【補足】ワーカー内でも .gitignore / .qwenignore による除外が効き、`../sibling/*.ts` のような
  // 上方向へのパターンや、ルート外を指すディレクトリリンク outside/ の中身は結果に含まれないことを確認する。
  it('retains ignore filtering and prunes outward traversal in the worker', async () => {
    await fs.mkdir(path.join(root, '.git'));
    await fs.writeFile(path.join(root, '.gitignore'), 'git-hidden.ts\n');
    await fs.writeFile(path.join(root, '.qwenignore'), 'qwen-hidden.ts\n');
    await fs.writeFile(path.join(root, 'git-hidden.ts'), 'hidden');
    await fs.writeFile(path.join(root, 'qwen-hidden.ts'), 'hidden');
    const sibling = path.join(temporary, 'sibling');
    await fs.mkdir(sibling);
    await fs.writeFile(path.join(sibling, 'secret.ts'), 'outside');
    await fs.symlink(sibling, path.join(root, 'outside'), 'dir');
    const result = await tool()
      .build({ pattern: '{*.ts,../sibling/*.ts,outside/*.ts}' })
      .execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(result.collectedFilePaths?.sort()).toEqual(
      [
        path.join(root, 'a'.repeat(32) + '.ts'),
        path.join(root, 'safe.ts'),
      ].sort(),
    );
    expect(result.llmContent).not.toContain('secret.ts');
  }, 15_000);
});
