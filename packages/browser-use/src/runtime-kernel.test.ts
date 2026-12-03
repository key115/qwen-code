/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { TestContext } from 'vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Import the packaged browser runtime inside the real Node REPL kernel,
// including its pinned Playwright dependency and its VM process binding.
//
// 日本語
// パッケージ済み（ビルド・配置済み）のブラウザランタイムを、本物の Node REPL カーネル内で
// import する。固定バージョンの Playwright 依存と、VM 内で使う process バインディングも含めて検証する。
// 【補足】このファイルの役割: 統合寄りのテスト。packages/node-repl のカーネル（モデルが JS を
// 実行するサンドボックス）の中で、スキル資産としてコピーされた Browser Use ランタイム
// （scripts/copy-browser-use-assets.js が配置）を読み込み、setupBrowserRuntime() から
// browsers.list() まで到達できるかを確認する。ビルド成果物（dist/）が無ければ skip する。
// Chrome には接続せず、ソケットの代わりに普通のファイルを置くことで「Chrome Host に接続できない」
// エラーを期待値とし、そこまでロードが成功したことの証拠にしている。
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const browserUseDist = path.join(repoRoot, 'packages/browser-use/dist');
const nodeReplDist = path.join(repoRoot, 'packages/node-repl/dist');
const requiredArtifacts = [
  path.join(nodeReplDist, 'kernel-manager.js'),
  path.join(nodeReplDist, 'security-policy.js'),
  path.join(nodeReplDist, 'runtime/kernel.mjs'),
  path.join(browserUseDist, 'index.js'),
  path.join(browserUseDist, 'native-host.js'),
];

// 【補足】以下の interface は動的 import する node-repl の dist モジュールの形を、テストで必要な
// 範囲だけ手書きしたもの（ビルド成果物を直接参照するため型を import できない）。
interface KernelOutcome {
  status: string;
  error?: { name: string; message: string; code?: string };
}

interface Kernel {
  exec(request: { code: string; timeoutMs: number }): Promise<KernelOutcome>;
  dispose(): Promise<void>;
}

interface KernelManagerModule {
  NodeReplKernelManager: new (options: {
    cwd: string;
    homeDir: string;
    tmpRootDir: string;
    policy: unknown;
    readableRoots: string[];
  }) => Kernel;
}

interface SecurityPolicyModule {
  NodeReplSecurityPolicy: { default(): unknown };
}

interface CopyAssetsModule {
  copyBrowserUseAssets(root: string, skillDir: string): void;
}

describe(
  'browser runtime inside the node_repl kernel',
  { timeout: 90_000 },
  () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    // 【補足】一連の準備（成果物チェック → node-repl の各モジュールを動的 import → 一時ディレクトリへ
    // ランタイム資産をコピー → prepareRuntime で壊す → 偽ソケット設定 → カーネルで実行）を行い、
    // カーネルの実行結果を返す共通ヘルパー。finally でカーネル破棄と一時ディレクトリ削除を必ず行う。
    async function runBrowserRuntime(
      context: TestContext,
      prepareRuntime: (runtimeDir: string) => void = () => {},
    ): Promise<{ outcome: KernelOutcome; runtimeDir: string }> {
      const missing = requiredArtifacts.filter((file) => !fs.existsSync(file));
      context.skip(
        missing.length > 0,
        'needs `npm run build` in packages/node-repl and packages/browser-use; ' +
          `missing ${missing.join(', ')}`,
      );
      context.skip(
        process.platform === 'win32',
        'asserts the Unix-socket bridge failure; the realm check is host-neutral',
      );

      const { NodeReplKernelManager } = (await import(
        pathToFileURL(path.join(nodeReplDist, 'kernel-manager.js')).href
      )) as KernelManagerModule;
      const { NodeReplSecurityPolicy } = (await import(
        pathToFileURL(path.join(nodeReplDist, 'security-policy.js')).href
      )) as SecurityPolicyModule;
      const { copyBrowserUseAssets } = (await import(
        pathToFileURL(path.join(repoRoot, 'scripts/copy-browser-use-assets.js'))
          .href
      )) as CopyAssetsModule;

      const tmpRootDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'qwen-browser-use-kernel-'),
      );
      const skillBase = path.join(tmpRootDir, 'skill');
      copyBrowserUseAssets(repoRoot, skillBase);
      const runtimeDir = fs.realpathSync(path.join(skillBase, 'runtime'));
      prepareRuntime(runtimeDir);
      // A regular file in place of a socket fails the private peer check after
      // the runtime has loaded, without touching the user's Chrome.
      // ソケットの代わりに通常ファイルを置くと、ランタイムのロード完了後に「プライベートな
      // ピア確認」で失敗する。これにより、ユーザーの Chrome に触れずに済む。
      const invalidSocket = path.join(tmpRootDir, 'bridge.sock');
      fs.writeFileSync(invalidSocket, 'not a socket');
      vi.stubEnv('QWEN_BROWSER_USE_SOCKET_PATH', invalidSocket);
      // The kernel also resolves bare packages from the cwd's node_modules, and
      // this package's own node_modules holds playwright-core. An empty
      // workspace leaves the SDK's own lookup as the only way to find it.
      // カーネルは cwd の node_modules からも素のパッケージ名を解決し、このパッケージ自身の
      // node_modules には playwright-core がある。空のワークスペースを cwd にすることで、
      // SDK 自身の探索処理だけが playwright-core を見つける手段になる。
      const workspace = path.join(tmpRootDir, 'workspace');
      fs.mkdirSync(workspace);
      const manager = new NodeReplKernelManager({
        cwd: workspace,
        homeDir: os.homedir(),
        tmpRootDir,
        policy: NodeReplSecurityPolicy.default(),
        readableRoots: [workspace],
      });
      try {
        const outcome = await manager.exec({
          code: `var browserRuntime = await import(${JSON.stringify(pathToFileURL(path.join(runtimeDir, 'index.js')).href)}); var browserRuntimeAgent = await browserRuntime.setupBrowserRuntime(); await browserRuntimeAgent.browsers.list();`,
          timeoutMs: 60_000,
        });
        return { outcome, runtimeDir };
      } finally {
        await manager.dispose();
        fs.rmSync(tmpRootDir, { recursive: true, force: true });
      }
    }

    // 【補足】カーネル実行結果が BrowserRuntimeError（指定コード・メッセージを含む）であることを確認する。
    function expectRuntimeError(
      outcome: KernelOutcome,
      code: string,
      message: string,
    ): void {
      expect(outcome.status).toBe('error');
      expect(outcome.error).toMatchObject({
        name: 'BrowserRuntimeError',
        code,
        message: expect.stringContaining(message),
      });
    }

    it('loads the SDK up to the Chrome bridge without a ReferenceError', async (context) => {
      const { outcome } = await runBrowserRuntime(context);

      // A `ReferenceError: process is not defined` here means the staged
      // runtime lost the kernel-realm `process` binding that build.mjs adds
      // through createRequire; "cannot resolve package 'playwright-core'"
      // means the SDK stopped loading its bundled dependency by itself.
      // ここで `ReferenceError: process is not defined` が出たら、配置されたランタイムが
      // build.mjs が createRequire 経由で付与するカーネル側 realm の `process` バインディングを
      // 失ったことを意味する。"cannot resolve package 'playwright-core'" が出たら、SDK が
      // 同梱の依存を自力で読み込まなくなったことを意味する。
      // 【補足】期待するのは TRANSPORT_UNAVAILABLE（Chrome Host 未接続）＝ロード自体は成功したという証拠。
      expectRuntimeError(
        outcome,
        'TRANSPORT_UNAVAILABLE',
        'Could not connect to the local Chrome Host',
      );
    });

    // 【補足】同梱の playwright-core を削除した場合、分かりにくい解決エラーではなく
    // 「ランタイムが不完全」という OPERATION_FAILED を報告すること。
    it('reports an incomplete runtime when its bundled playwright-core is missing', async (context) => {
      const { outcome, runtimeDir } = await runBrowserRuntime(
        context,
        (runtime) => {
          fs.rmSync(path.join(runtime, 'node_modules/playwright-core'), {
            recursive: true,
            force: true,
          });
        },
      );

      expectRuntimeError(
        outcome,
        'OPERATION_FAILED',
        `The Browser Use runtime in ${runtimeDir} is incomplete`,
      );
    });

    it('refuses a playwright-core other than the pinned version', async (context) => {
      // Stands in for a missing bundled copy that Node's lookup replaced with
      // an unrelated install further up the directory tree.
      // 同梱コピーが無く、Node のモジュール探索がディレクトリツリーの上位にある無関係な
      // インストールを代わりに拾ってしまった状況の代用。
      // 【補足】package.json の version を書き換え、固定バージョン以外を拒否することを検証する。
      const { outcome, runtimeDir } = await runBrowserRuntime(
        context,
        (runtime) => {
          const manifestPath = path.join(
            runtime,
            'node_modules/playwright-core/package.json',
          );
          const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
          fs.writeFileSync(
            manifestPath,
            JSON.stringify({ ...manifest, version: '0.0.0-foreign' }),
          );
        },
      );

      expectRuntimeError(
        outcome,
        'OPERATION_FAILED',
        `it resolved playwright-core 0.0.0-foreign at ${runtimeDir}/node_modules/playwright-core instead of its bundled`,
      );
    });
  },
);
