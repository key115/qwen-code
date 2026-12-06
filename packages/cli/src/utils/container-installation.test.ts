/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  link,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { containerTrustedDirectories } from './container-installation.js';

// 【補足】このファイルの役割: container-installation.ts の containerTrustedDirectories() の単体テスト。
// この関数はエージェントをコンテナで実行する際（config/agent-execution.ts から呼ばれる）、ホスト側の CLI
// インストール（dist/ と node_modules の検索パス）のうち、コンテナ側で信頼してよい
// 「信頼ディレクトリ」を返す（ContainerExecutionEnvironment の trustedDirectories に渡される）。ワークスペース（エージェントが書き換えられる場所）を指すリンクが紛れていると、
// エージェントが CLI 自身のコードを書き換えて権限を奪える（サンドボックス脱出）ため、怪しい構成はすべて例外で拒否する。
// 各テストは一時ディレクトリに dist/（cli.js, execution-worker.js）と node_modules/ を作り、
// シンボリックリンク・ハードリンクなどの攻撃的な構成を組み立てて、拒否されるかを確認する。
// Windows はシンボリックリンクの扱いが異なるため describe.skipIf で丸ごとスキップしている。

// 【補足】Node のモジュール検索パス（createRequire(entry).resolve.paths()）をモックし、
// 「どのディレクトリから依存を探すか」をテストごとに自由に設定できるようにする。
const { lookupPaths } = vi.hoisted(() => ({ lookupPaths: vi.fn() }));
vi.mock('node:module', () => ({
  createRequire: (entry: string) => ({
    resolve: { paths: () => lookupPaths(entry) },
  }),
}));

describe.skipIf(process.platform === 'win32')(
  'container CLI installation',
  () => {
    let root: string;
    let bundle: string;
    let dependencies: string;
    let signal: AbortSignal;

    // 【補足】一時ディレクトリは realpath で正規化しておく（macOS の /tmp → /private/tmp のように
    // tmpdir 自体がリンクだと、それだけで「リンクを含む」と判定されてしまうため）。
    // 既定では検索パスは node_modules 1 つだけ、中断シグナルは未中断のものを使う。
    beforeEach(async () => {
      root = await realpath(
        await mkdtemp(join(tmpdir(), 'container-installation-')),
      );
      bundle = join(root, 'dist');
      dependencies = join(root, 'node_modules');
      await mkdir(bundle);
      await mkdir(dependencies);
      await writeFile(join(bundle, 'cli.js'), '');
      await writeFile(join(bundle, 'execution-worker.js'), '');
      lookupPaths.mockReset().mockReturnValue([dependencies]);
      signal = new AbortController().signal;
    });
    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    // 【補足】正常系: バンドルと、検索パス上のすべてのディレクトリ（まだ存在しない future も含む）を返す。
    // 存在しないディレクトリも保護対象にするのは、後から作られたときにそこへ悪意あるモジュールを置かれないため【推測】。
    it('protects hoisted dependencies and future lookup directories', async () => {
      const future = join(root, 'future', 'node_modules');
      lookupPaths.mockReturnValue([dependencies, future]);
      expect(await containerTrustedDirectories(bundle, signal)).toEqual([
        bundle,
        dependencies,
        future,
      ]);
    });

    // 【補足】検索パスそのもの、またはその親ディレクトリがシンボリックリンクなら拒否する。
    // リンク先を書き換えられると、モジュールの読み込み元をワークスペースへ差し替えられるため。
    it.each(['root', 'ancestor'])(
      'rejects a symlinked lookup %s that the workspace could redirect',
      async (location) => {
        const alias = join(root, 'alias');
        await symlink(dependencies, alias, 'dir');
        lookupPaths.mockReturnValue([
          location === 'root' ? alias : join(alias, 'nested', 'node_modules'),
        ]);
        await expect(
          containerTrustedDirectories(bundle, signal),
        ).rejects.toThrow('does not support symlinked');
      },
    );

    // 【補足】グローバルインストールなどで、正規化した入口（cli.js）から見た検索パスに追加の祖先ディレクトリがある場合、
    // それも信頼ディレクトリに含めることを確認する（検索パスはエントリーごとに異なるため、モックで entry によって返し分けている）。
    it('includes lookup ancestors of canonical/global roots', async () => {
      const globalRoot = join(root, 'global', '.node_modules');
      const ancestorLookup = join(root, 'global', 'node_modules');
      await mkdir(globalRoot, { recursive: true });
      lookupPaths.mockImplementation((entry: string) =>
        entry === join(globalRoot, 'cli.js')
          ? [globalRoot, ancestorLookup]
          : [globalRoot],
      );
      expect(await containerTrustedDirectories(bundle, signal)).toContain(
        ancestorLookup,
      );
    });

    // 【補足】dist/ や node_modules/ の中に、保護対象の外（workspace）を指すリンクがあれば拒否する。
    it.each(['bundle', 'dependency'])(
      'rejects a %s link to workspace code outside the protected roots',
      async (location) => {
        const workspace = join(root, 'workspace');
        await mkdir(workspace);
        const parent = location === 'bundle' ? bundle : dependencies;
        await symlink(workspace, join(parent, 'linked-code'), 'dir');
        await expect(
          containerTrustedDirectories(bundle, signal),
        ).rejects.toThrow(
          'without links outside its protected dependency directories',
        );
      },
    );

    // 【補足】pnpm の .store や .bin のように「保護対象の内側どうしを指すリンク」は許可する。
    // ただしリンク先の中身も走査し、そこに外部へ抜けるリンク（escape）があれば拒否することを確認する。
    it('allows internal dependency links and checks their targets for escaping links', async () => {
      const packageRoot = join(dependencies, '.store', 'package');
      await mkdir(packageRoot, { recursive: true });
      await symlink(packageRoot, join(dependencies, 'package'), 'dir');
      await mkdir(join(dependencies, '.bin'));
      await writeFile(join(packageRoot, 'cli.js'), '');
      await symlink(
        '../.store/package/cli.js',
        join(dependencies, '.bin', 'package'),
      );
      await expect(
        containerTrustedDirectories(bundle, signal),
      ).resolves.toContain(dependencies);
      await symlink(root, join(packageRoot, 'escape'), 'dir');
      await expect(containerTrustedDirectories(bundle, signal)).rejects.toThrow(
        'without links outside',
      );
    });

    // 【補足】最終的なリンク先は内側でも、途中で外側のリンク（workspace-link）を経由するチェーンは拒否する。
    // 途中のリンクを書き換えられれば行き先を変えられるため、最終地点だけでなく経路も検査する必要がある。
    it('rejects a link chain that leaves the protected roots and returns inside', async () => {
      const packageRoot = join(dependencies, 'real-package');
      await mkdir(packageRoot);
      const redirect = join(root, 'workspace-link');
      await symlink(packageRoot, redirect, 'dir');
      await symlink(redirect, join(dependencies, 'package'), 'dir');
      await expect(containerTrustedDirectories(bundle, signal)).rejects.toThrow(
        'without links outside',
      );
    });

    // 【補足】ハードリンク（同じ inode を共有する別名ファイル）がワークスペースにあると、
    // ワークスペース側から書き換えるだけで信頼コードが変わってしまうため拒否する。
    it('rejects trusted code sharing an inode with a writable workspace file', async () => {
      const workspace = join(root, 'workspace');
      await mkdir(workspace);
      const code = join(dependencies, 'host-code.js');
      await writeFile(code, 'trusted code');
      await link(code, join(workspace, 'alias.js'));
      await expect(containerTrustedDirectories(bundle, signal)).rejects.toThrow(
        'hard-linked installation files',
      );
    });

    // 【補足】リンク先の文字列に `..` を含み、途中でワークスペース内のリンク（redirect）を通るケース。
    // realpath では結局 dist/real-package に着くが、文字列上の正規化とファイルシステム上の解決が食い違うので、
    // 正規化されていないリンクは一律に拒否する。
    it('rejects link targets whose parent segments hide an intermediate workspace path', async () => {
      const workspace = join(root, 'workspace');
      await mkdir(join(workspace, 'placeholder'), { recursive: true });
      await mkdir(join(bundle, 'real-package'));
      await symlink(
        join(workspace, 'placeholder'),
        join(workspace, 'redirect'),
        'dir',
      );
      const packageLink = join(dependencies, 'package');
      await symlink(
        '../workspace/redirect/../../dist/real-package',
        packageLink,
        'dir',
      );
      expect(await realpath(packageLink)).toBe(join(bundle, 'real-package'));
      await expect(containerTrustedDirectories(bundle, signal)).rejects.toThrow(
        'normalized package links',
      );
    });

    // 【補足】リンク先が存在しない（dangling）リンクを「無いディレクトリ」として見逃さないことを確認する。
    // 後からリンク先を作られると有効になってしまうため、検索パス上ならリンク扱いで拒否、
    // パッケージ内なら ENOENT エラーとして失敗させる。
    it.each(['lookup-root', 'package-entry'])(
      'rejects a dangling %s link instead of treating it as an absent lookup',
      async (location) => {
        const link = join(
          location === 'lookup-root' ? root : bundle,
          'dangling',
        );
        await symlink(join(root, 'missing'), link, 'dir');
        if (location === 'lookup-root') lookupPaths.mockReturnValue([link]);
        if (location === 'lookup-root') {
          await expect(
            containerTrustedDirectories(bundle, signal),
          ).rejects.toThrow('does not support symlinked');
        } else {
          await expect(
            containerTrustedDirectories(bundle, signal),
          ).rejects.toMatchObject({ code: 'ENOENT' });
        }
      },
    );

    // 【補足】cli.js が無い（ソースからの実行や tsc 出力での実行）場合は、コンテナ実行に対応しないとして拒否する。
    it('rejects source/tsc directories without the complete bundle', async () => {
      await rm(join(bundle, 'cli.js'));
      await expect(containerTrustedDirectories(bundle, signal)).rejects.toThrow(
        'source and tsc launches are unsupported',
      );
    });

    // 【補足】既に中断（abort）されたシグナルを渡すと、走査を始める前に中断理由そのもので reject する。
    it('honors cancellation before scanning', async () => {
      const controller = new AbortController();
      const reason = new Error('cancelled');
      controller.abort(reason);
      await expect(
        containerTrustedDirectories(bundle, controller.signal),
      ).rejects.toBe(reason);
      expect(lookupPaths).not.toHaveBeenCalled();
    });
  },
);
