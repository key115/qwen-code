/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  access,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import {
  isPackageInstallation,
  ContainerExecutionEnvironment,
  workerContainerArguments,
  type ContainerExecutionOptions,
} from './container-execution-environment.js';
import type { ExecutionWorkerOptions } from './execution-environment.js';
import { ExecutionCleanupError } from './execution-environment.js';
import type { ToolResult } from '../tools/tools.js';
import {
  isShellResultDisplay,
  shellResultText,
} from '../utils/shell-result.js';

// 【補足】このファイルの役割: container-execution-environment.ts（ツールの実行を Docker / Podman
// コンテナ内で行う実行環境）のテスト。主にセキュリティ境界（boundary）を検証する。
//   1. 準備・後始末（cleanup）の失敗時に、元のエラーや実行結果を失わず、後始末の責任を正しく持ち続けること
//   2. ネットワーク有効のコンテナで実行してよい「純粋なパッケージインストールコマンド」の判定
//      （isPackageInstallation）。`&&` やコマンド置換などが混ざれば外部通信の抜け道になるので拒否する
//   3. ワークスペースが CLI バンドル・依存ディレクトリ・Qwen の認証情報ディレクトリ・一時ディレクトリと
//      重ならないこと（シンボリックリンク経由の別名も含む）。重なるとコンテナ内のツールが信頼済みの
//      コードや秘密情報を書き換え・読み出せてしまう
//   4. docker create に渡す引数（workerContainerArguments）がマウント範囲・ネットワーク遮断・
//      ホスト資格情報の非流出を満たすこと
// 実際のコンテナは起動しない。内部状態を直接組み立てたインスタンスや、一時ディレクトリでの検証で代用する。

/** Runs `body` in a fresh temporary directory, removed afterwards. （新しい一時ディレクトリで body を実行し、終了後に削除する） */
async function inTempDir(
  prefix: string,
  body: (directory: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  try {
    await body(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe('container execution boundary', () => {
  // 【補足】Object.create(prototype) でコンストラクタ（実際のコンテナ起動）を通さずにインスタンスを作り、
  // Object.assign で内部フィールドを直接差し込む。Java でいえばリフレクションでフィールドを設定する手法に近い。
  // 準備（prepare）が失敗し、さらにその後始末も失敗した場合に:
  //   - エラーメッセージに両方の原因が含まれ、cause に元のエラーが入る
  //   - 後で dispose() を呼ぶと後始末の失敗が改めて報告され、primary.dispose が 1 回だけ呼ばれる
  //   - git マウントポイントは解放しない（後始末が終わっていないのに共有資源を手放さない）
  // ことを確認する。
  it('preserves preparation errors and cleanup ownership when release fails', async () => {
    const failure = new Error('invalid working directory');
    const cleanupFailure = new ExecutionCleanupError('removal failed');
    const releaseGitMountPoint = vi.fn();
    const primary = {
      request: vi
        .fn()
        .mockRejectedValueOnce(failure)
        .mockRejectedValue(cleanupFailure),
      dispose: vi.fn().mockRejectedValue(cleanupFailure),
    };
    const environment: ContainerExecutionEnvironment = Object.assign(
      Object.create(ContainerExecutionEnvironment.prototype),
      {
        primary,
        options: { runtime: 'docker' },
        temporaryDirectory: '/tmp/failed-container',
        workers: new Set([primary]),
        invocations: new Map(),
        releaseGitMountPoint,
      },
    );
    await expect(
      environment.prepare(
        { id: 'read', toolName: 'Read', params: {} },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      message: expect.stringMatching(
        /invalid working directory.*removal failed/,
      ),
      cause: failure,
    });
    await expect(environment.dispose()).rejects.toBe(cleanupFailure);
    expect(primary.dispose).toHaveBeenCalledOnce();
    expect(releaseGitMountPoint).not.toHaveBeenCalled();
  });

  // 【補足】インストール用の使い捨てコンテナの後始末（dispose）が失敗しても、ツールの実行結果
  // （文字列・パーツ配列・エラー付き・shell_result 形式の 4 パターン）を保持し、
  // 「コンテナの後始末に失敗した。自動で再試行しないこと」という注意をモデル向け・表示向けの両方に追記すること。
  // また出力予算（outputBudgetApplied）の適用済みフラグは外れ（追記で内容が変わるため）、
  // 一時ディレクトリは削除されずに残り、後の dispose() で失敗が再度報告されることも確認する。
  // `satisfies ToolResult[]` は「型を満たすか検査しつつ、推論された具体的な型は保つ」TypeScript の演算子。
  it.each([
    {
      llmContent: 'installed package',
      returnDisplay: 'installation complete',
      outputBudgetApplied: true,
    },
    {
      llmContent: [{ text: 'installed package' }],
      returnDisplay: 'installation complete',
      outputBudgetApplied: true,
    },
    {
      llmContent: 'partial installation output',
      returnDisplay: 'installation failed',
      outputBudgetApplied: true,
      error: { message: 'partial installation output' },
    },
    {
      llmContent: 'installed package',
      returnDisplay: {
        type: 'shell_result',
        version: 1,
        text: 'installation complete',
        output: 'installed package',
        directory: '/workspace',
        exitCode: 0,
        signal: null,
        pid: 42,
        error: null,
        outcome: 'completed',
        notices: ['existing notice'],
        truncated: false,
        outputFiles: [],
      },
      outputBudgetApplied: true,
    },
  ] satisfies ToolResult[])(
    'preserves the tool result and cleanup ownership when installation cleanup fails: %j',
    (toolResult) =>
      inTempDir('execution-cleanup-', async (temporaryDirectory) => {
        const failure = new ExecutionCleanupError(
          'container removal failed' +
            (toolResult.error ? 'x'.repeat(35_000) : ''),
        );
        const primary = { dispose: vi.fn().mockResolvedValue(undefined) };
        const install = {
          request: vi.fn().mockResolvedValue(structuredClone(toolResult)),
          dispose: vi.fn().mockRejectedValue(failure),
        };
        const environment: ContainerExecutionEnvironment = Object.assign(
          Object.create(ContainerExecutionEnvironment.prototype),
          {
            primary,
            options: { runtime: 'docker' },
            temporaryDirectory,
            workers: new Set([primary, install]),
            invocations: new Map([['install', install]]),
          },
        );
        const result = await environment.execute(
          'install',
          new AbortController().signal,
        );
        expect(JSON.stringify(result.llmContent)).toContain(
          typeof toolResult.llmContent === 'string'
            ? toolResult.llmContent
            : toolResult.llmContent[0].text,
        );
        expect(shellResultText(result.returnDisplay)).toContain(
          shellResultText(toolResult.returnDisplay),
        );
        expect(JSON.stringify(result.llmContent)).toContain(
          'Container cleanup failed after tool execution',
        );
        expect(shellResultText(result.returnDisplay)).toContain(
          'do not automatically retry',
        );
        if (isShellResultDisplay(toolResult.returnDisplay)) {
          expect(result.returnDisplay).toMatchObject({
            output: toolResult.returnDisplay.output,
            notices: [
              'existing notice',
              expect.stringContaining('Container cleanup failed'),
            ],
          });
        }
        expect(result.outputBudgetApplied).not.toBe(true);
        if (toolResult.error) {
          expect(result.error?.message).toContain(toolResult.error.message);
          expect(result.error?.message).toContain('container removal failed');
          expect(result.error?.message).toBe(result.llmContent);
          expect(result.error?.message.length).toBeGreaterThan(30_000);
        } else {
          expect(result.error).toBeUndefined();
        }
        await expect(environment.dispose()).rejects.toBe(failure);
        await expect(access(temporaryDirectory)).resolves.toBeUndefined();
        expect(primary.dispose).toHaveBeenCalledOnce();
      }),
  );

  it.each([
    'npm ci',
    'npm install',
    'npm install --ignore-scripts',
    'pnpm install --frozen-lockfile',
    'yarn install',
  ])('recognizes standalone installation: %s', (command) => {
    // 【補足】単独のインストールコマンドだけを「ネットワーク許可でよい」と判定する。
    expect(isPackageInstallation(command)).toBe(true);
  });
  it.each([
    'npm test',
    'npm run build',
    'pnpm test',
    'yarn build',
    'npm ci && curl example.com',
    'npm ci; npm test',
    'npm ci\ncurl example.com',
    'npm install $(curl example.com)',
    'npm install `whoami`',
    'npm ci | cat',
    'npm ci > output',
    'npm ci &',
    'env TOKEN=value npm ci',
    'sh -c "npm ci"',
    'npm install "${TOKEN}"',
    'npm install <(curl example.com)',
  ])('keeps other shell expressions offline: %s', (command) => {
    // 【補足】連結（&&, ;, 改行, |, &）、リダイレクト、コマンド置換（$(), ``）、プロセス置換 <()、
    // 変数展開、env や sh -c による包み込みなどを含むものは、ネットワーク無しのまま実行させる。
    expect(isPackageInstallation(command)).toBe(false);
  });

  // 【補足】以下のテストで共通に使うコンテナ設定とワーカー設定。runtimeEnv の OPENAI_API_KEY は
  // ホスト専用の秘密情報で、コンテナ引数に漏れてはいけないことを後のテストで確認する。
  // onPosix は Windows では skip する it（シンボリックリンクやパス表記が POSIX 前提のため）。
  const options: ContainerExecutionOptions = {
    runtime: 'docker',
    image: 'trusted-image',
    bundleDirectory: '/trusted/cli',
    trustedDirectories: [],
    runtimeEnv: { OPENAI_API_KEY: 'host-only' },
    environment: ['CI=1', 'HOME=/executor-home'],
    containerHome: '/executor-home',
  };
  const worker: ExecutionWorkerOptions = {
    workspace: '/workspace/project',
    outputDirectory: '/tmp/executor/output',
    sessionId: 'test-executor',
    truncateToolOutputLines: 100,
    truncateToolOutputThreshold: 10000,
    fileReadCacheDisabled: false,
  };
  const onPosix = it.skipIf(process.platform === 'win32');

  /** Creates an environment for `workspace`, overriding `options`. （workspace 用の実行環境を、options を上書きして作る） */
  const create = (
    workspace: string,
    overrides: Partial<ContainerExecutionOptions>,
  ) =>
    ContainerExecutionEnvironment.create(
      { getWorkingDir: () => workspace } as Config,
      { ...options, ...overrides },
      new AbortController().signal,
    );

  // 【補足】バンドル外の信頼済み依存ディレクトリ（node_modules）に対して、ワークスペースが
  // 祖先・同一・子孫のいずれでも作成を拒否すること。
  onPosix.each(['ancestor', 'equal', 'descendant'])(
    'rejects a %s workspace of dependencies outside the bundle',
    (relationship) =>
      inTempDir('execution-dependency-', async (directory) => {
        const root = await realpath(directory);
        const bundle = join(root, 'bundle');
        const dependencies = join(root, 'installation', 'node_modules');
        await mkdir(bundle);
        await mkdir(join(dependencies, 'sharp'), { recursive: true });
        const workspace =
          relationship === 'ancestor'
            ? join(root, 'installation')
            : relationship === 'equal'
              ? dependencies
              : join(dependencies, 'sharp');
        await expect(
          create(workspace, {
            bundleDirectory: bundle,
            trustedDirectories: [dependencies],
          }),
        ).rejects.toThrow('bundle or dependency directories');
      }),
  );

  // 【補足】信頼済み CLI バンドルとワークスペースの重なりを、シンボリックリンクの別名経由も含めて拒否すること。
  // 「before runtime access」= docker/podman を呼ぶ前の段階で弾く。
  onPosix.each([
    'ancestor',
    'equal',
    'descendant',
    'symlink-ancestor',
    'symlink-descendant',
  ])(
    'rejects a %s workspace alias of the trusted bundle before runtime access',
    (relationship) =>
      inTempDir('execution-bundle-overlap-', async (root) => {
        const bundle = join(root, 'bundle');
        const chunks = join(bundle, 'chunks');
        await mkdir(chunks, { recursive: true });
        let workspace = relationship.endsWith('ancestor')
          ? root
          : relationship === 'equal'
            ? bundle
            : chunks;
        if (relationship.startsWith('symlink-')) {
          const alias = join(root, 'workspace-alias');
          await symlink(workspace, alias, 'dir');
          workspace = alias;
        }
        await expect(
          create(workspace, { bundleDirectory: bundle }),
        ).rejects.toThrow('workspace must not overlap the trusted CLI bundle');
      }),
  );

  // 【補足】'project' と 'project-worktree' のように文字列の前方一致だけで重なりと誤判定しないこと。
  // 重なり検査を通過した結果、次の段階（ワーカースクリプトの存在確認）で ENOENT になることで確認している。
  onPosix('allows disjoint sibling names past the bundle overlap guard', () =>
    inTempDir('execution-bundle-siblings-', async (root) => {
      const bundle = join(root, 'project');
      const workspace = join(root, 'project-worktree');
      for (const directory of [bundle, workspace]) await mkdir(directory);
      await expect(
        create(workspace, { bundleDirectory: bundle }),
      ).rejects.toMatchObject({
        code: 'ENOENT',
        path: expect.stringContaining('execution-worker.js'),
      });
    }),
  );

  // 【補足】Qwen の認証情報ディレクトリやランタイムディレクトリを含むワークスペースはマウントを拒否する。
  // vi.spyOn(Storage, getter) で保護対象パスをワークスペース配下に向けて再現する。
  onPosix.each(['getGlobalQwenDir', 'getRuntimeBaseDir'] as const)(
    'refuses to mount a workspace containing %s',
    (getter) =>
      inTempDir('qwen-executor-boundary-', async (workspace) => {
        const protectedPath = join(workspace, 'private-state');
        await mkdir(protectedPath);
        const mock = vi.spyOn(Storage, getter).mockReturnValue(protectedPath);
        try {
          await expect(
            create(workspace, { bundleDirectory: workspace }),
          ).rejects.toThrow('Qwen credentials or runtime directory');
        } finally {
          mock.mockRestore();
        }
      }),
  );

  // 【補足】保護対象ディレクトリがまだ存在しない場合でも、存在する祖先（シンボリックリンク）を解決して判定すること。
  // inside=true ならリンク先がワークスペースなので拒否、false なら通過（次段階で ENOENT）。
  // どちらの場合も、判定のために保護ディレクトリを作成してしまわないこと（access が ENOENT）も確認する。
  onPosix.each([
    ['getGlobalQwenDir', true],
    ['getGlobalQwenDir', false],
    ['getRuntimeBaseDir', true],
    ['getRuntimeBaseDir', false],
  ] as const)(
    'resolves an uncreated %s through its symlink ancestor (inside=%s)',
    (getter, inside) =>
      inTempDir('execution-protected-root-', async (root) => {
        const workspace = join(root, 'workspace');
        const bundle = join(root, 'bundle');
        const outside = join(root, 'outside');
        const alias = join(root, 'alias');
        for (const directory of [workspace, bundle, outside])
          await mkdir(directory);
        await symlink(inside ? workspace : outside, alias, 'dir');
        const protectedPath = join(alias, 'missing', 'private-state');
        const mock = vi.spyOn(Storage, getter).mockReturnValue(protectedPath);
        try {
          const creation = create(workspace, { bundleDirectory: bundle });
          if (inside) {
            await expect(creation).rejects.toThrow(
              'Qwen credentials or runtime directory',
            );
          } else {
            await expect(creation).rejects.toMatchObject({
              code: 'ENOENT',
              path: expect.stringContaining('execution-worker.js'),
            });
          }
          await expect(access(protectedPath)).rejects.toMatchObject({
            code: 'ENOENT',
          });
        } finally {
          mock.mockRestore();
        }
      }),
  );

  // 【補足】一時ディレクトリ（TMPDIR）が書き込み可能なワークスペースの内側・同一・別名である場合は拒否する。
  // vi.stubEnv で環境変数を一時的に差し替え、finally で必ず元に戻す。
  onPosix.each(['inside', 'equal', 'symlink'])(
    'rejects a temporary root %s the writable workspace',
    (relationship) =>
      inTempDir('execution-temp-boundary-', async (root) => {
        const workspace = join(root, 'workspace');
        const bundle = join(root, 'bundle');
        for (const directory of [workspace, bundle]) await mkdir(directory);
        let temporaryRoot = workspace;
        if (relationship !== 'equal') {
          temporaryRoot = join(workspace, 'temporary');
          await mkdir(temporaryRoot);
        }
        if (relationship === 'symlink') {
          const alias = join(root, 'temporary-alias');
          await symlink(temporaryRoot, alias, 'dir');
          temporaryRoot = alias;
        }
        vi.stubEnv('TMPDIR', temporaryRoot);
        try {
          await expect(
            create(workspace, { bundleDirectory: bundle }),
          ).rejects.toThrow('temporary directory');
        } finally {
          vi.unstubAllEnvs();
        }
      }),
  );

  // 【補足】通常のワーカーコンテナの引数を検証する:
  //   - create --init --interactive --name ... --cap-drop（全 capability 削除）で始まる
  //   - マウントはワークスペース・出力ディレクトリ・バンドル（読み取り専用）・.git のマスク（読み取り専用）のみ
  //   - --network none でネットワーク遮断
  //   - API キーや docker.sock、--privileged を含まない
  //   - 末尾はイメージ名・ワーカースクリプト・ワーカー設定の JSON
  onPosix(
    'mounts only the workspace, trusted bundle and read-only Git mask, without host credentials',
    () => {
      const args = workerContainerArguments(
        options,
        worker,
        'agent-name',
        false,
        '/tmp/mask',
      );
      expect(args.slice(0, 6)).toEqual([
        'create',
        '--init',
        '--interactive',
        '--name',
        'agent-name',
        '--cap-drop',
      ]);
      expect(args).toContain('/workspace/project:/workspace/project');
      expect(args).toContain('/tmp/executor/output:/tmp/executor/output');
      expect(args).toContain('/trusted/cli:/opt/qwen-executor:ro');
      expect(args).toContain('/tmp/mask:/workspace/project/.git:ro');
      expect(
        args.slice(args.indexOf('--network'), args.indexOf('--network') + 2),
      ).toEqual(['--network', 'none']);
      expect(args.join(' ')).not.toMatch(
        /OPENAI_API_KEY|host-only|docker\.sock|--privileged/,
      );
      expect(args.slice(-3)).toEqual([
        'trusted-image',
        '/opt/qwen-executor/execution-worker.js',
        JSON.stringify(worker),
      ]);
    },
  );

  // 【補足】インストール用ワーカー（第 4 引数 true）だけは --network を付けず通常のネットワークを許可する。
  // rootless 実行（第 6 引数 true）では --user を付けず、ファイル所有者がずれないようにする。
  onPosix(
    'allows ordinary networking only for the install worker and preserves rootless ownership',
    () => {
      const args = workerContainerArguments(
        options,
        worker,
        'install-name',
        true,
        '/tmp/mask',
        true,
      );
      expect(args).not.toContain('--network');
      expect(args).not.toContain('--user');
      expect(args).toContain('/tmp/mask:/workspace/project/.git:ro');
      expect(args).toContain('HOME=/executor-home');
    },
  );
});
