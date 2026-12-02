/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import * as tar from 'tar';
import {
  compileManagedExtensionPackage,
  prepareManagedExtensionPackage,
  managedPackageRelativePath,
} from './managed-package.js';
import { findReleaseAsset } from './github.js';

// 【補足】このファイルの役割: managed-package.ts の Managed パッケージ処理（拡張機能を qwen serve の
// ホスト環境で安全に配布・実行できる形へ正規化する処理）の単体テスト。
// - compileManagedExtensionPackage(): 展開済みディレクトリを検証し、マニフェストと contributions
//   （skills / commands / agents / context / MCP / hooks / settings）を生成する。
// - prepareManagedExtensionPackage(): ソースを取得して秘密ファイルを除去し、package.tar.gz と SHA-256 を作る。
// 本番の呼び出し元は packages/cli/src/serve/managed-context-worker.ts や
// packages/cli/src/serve/routes/managed-package-preparation.ts。
// 実ファイルシステム（一時ディレクトリ）と実 tar を使い、モックは使っていない。
// 検証の主眼は「上限・非対応項目・秘密ファイル・シンボリックリンク・ターゲット不一致」をすべて拒否する安全側の動作。

// 【補足】テスト全体で使う実行ターゲット（linux/x64）。`as const` でリテラル型に固定し、
// ManagedPackageTarget 型の platform/arch に代入できるようにしている。
const target = { platform: 'linux', arch: 'x64' } as const;
let temporary: string;
let root: string;
// 【補足】パッケージのルート配下に（親ディレクトリを作りつつ）ファイルを書き込むヘルパー。
async function file(name: string, content: string): Promise<void> {
  const destination = path.join(root, name);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.writeFile(destination, content);
}

// 【補足】各テストの前に一時ディレクトリを作り、最小限のマニフェスト（name と version のみ）を置いた
// source ディレクトリを用意する。テストごとに必要なファイルを file() で追加・上書きする。
beforeEach(async () => {
  temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'managed-package-test-'));
  root = path.join(temporary, 'source');
  await fs.mkdir(root);
  await file(
    'qwen-extension.json',
    JSON.stringify({ name: 'fixture', version: '1.0.0' }),
  );
});
afterEach(async () => {
  await fs.rm(temporary, { recursive: true, force: true });
});

describe('Managed raw package compiler', () => {
  // 【補足】設定（settings）宣言数の上限が 128 件であることの境界値テスト。128 件は成功し、129 件は
  // 'component catalog limit exceeded' で拒否される。resolveRecipes: false でプレースホルダー置換を省いている。
  // compiled は await せず Promise のまま保持し、分岐ごとに解決値か reject を検証している。
  it.each([128, 129])(
    'bounds the declared settings catalog at 128 (%s declarations)',
    async (count) => {
      await file(
        'qwen-extension.json',
        JSON.stringify({
          name: 'fixture',
          version: '1.0.0',
          settings: Array.from({ length: count }, (_, index) => ({
            name: `Setting ${index}`,
            envVar: `SETTING_${index}`,
          })),
        }),
      );
      const compiled = compileManagedExtensionPackage(root, {
        target,
        resolveRecipes: false,
      });
      if (count === 128)
        expect((await compiled).contributions.settings).toHaveLength(128);
      else
        await expect(compiled).rejects.toThrow(
          'component catalog limit exceeded',
        );
    },
  );

  // 【補足】arch: 'any'（アーキテクチャ非依存）で準備したパッケージは、展開後に x64 / arm64 のどちらで
  // コンパイルしても同じマニフェストになること、一方で OS（platform）が異なる環境では
  // 'package target does not match this Runtime' で拒否されることを確認する。
  it('preserves an architecture-independent publication when compiled on either target architecture', async () => {
    const prepared = await prepareManagedExtensionPackage(
      { type: 'local', source: root },
      {
        target: { platform: 'linux', arch: 'any' },
        destination: path.join(temporary, 'prepared'),
      },
    );
    const extracted = path.join(temporary, 'target');
    await fs.mkdir(extracted);
    await tar.x({ file: prepared.archivePath, cwd: extracted });
    for (const arch of ['x64', 'arm64'] as const) {
      const compiled = await compileManagedExtensionPackage(extracted, {
        target: { platform: 'linux', arch },
        resolveRecipes: false,
      });
      expect(compiled.manifest).toEqual(prepared.manifest);
    }
    await expect(
      compileManagedExtensionPackage(extracted, {
        target: { platform: 'darwin', arch: 'arm64' },
      }),
    ).rejects.toThrow('package target does not match this Runtime');
  });

  // 【補足】7 種類のコンポーネント（skills, commands, agents, context, mcp, hooks, settings）をすべて含む拡張機能を
  // コンパイルし、次を確認する総合ケース:
  // - manifest.components に 7 種が既定の順序で記録される。
  // - Skill 名が「拡張名:スキル名」に修飾され、disable-model-invocation がモデル呼び出し不可に変換される。
  // - コマンドの `!{git status}`（シェル実行構文）は展開されずプロンプト文字列として残る。
  // - MCP の `${extensionPath}` はパッケージのルートに、`${TOKEN}` は引数 environment の値に置換される。
  // - 処理の前後で process.cwd() と process.env['TOKEN'] が変わらない（グローバル状態を汚さない）。
  it('compiles all seven categories using only target roots and supplied settings', async () => {
    await file(
      'qwen-extension.json',
      JSON.stringify({
        name: 'fixture',
        version: '1.0.0',
        mcpServers: {
          echo: {
            command: 'node',
            args: ['${extensionPath}/server.js'],
            env: { TOKEN: '${TOKEN}' },
          },
        },
        hooks: {
          PreToolUse: [
            {
              hooks: [
                {
                  type: 'command',
                  command: 'node ${CLAUDE_PLUGIN_ROOT}/hook.js',
                },
              ],
            },
          ],
        },
        settings: [{ name: 'Token', envVar: 'TOKEN', sensitive: true }],
      }),
    );
    await file(
      'skills/inspect/SKILL.md',
      '---\nname: inspect\ndescription: inspect assets\ndisable-model-invocation: true\n---\nRead assets/data.txt.',
    );
    await file('skills/inspect/assets/data.txt', 'durable asset');
    await file(
      'commands/review.md',
      '---\ndescription: Review\nargument-hint: <file>\n---\nReview @{README.md} and !{git status}.',
    );
    await file(
      'agents/reviewer.md',
      '---\nname: reviewer\ndescription: Reviews changes\ntools: Read, Glob\nmodel: inherit\n---\nReview precisely.',
    );
    await file('QWEN.md', 'Use the fixed context.');
    const before = { cwd: process.cwd(), token: process.env['TOKEN'] };
    const compiled = await compileManagedExtensionPackage(root, {
      target,
      workspaceDirectory: '/target/workspace',
      environment: { TOKEN: 'explicit-value' },
    });
    expect(compiled.manifest.components).toEqual([
      'skills',
      'commands',
      'agents',
      'context',
      'mcp',
      'hooks',
      'settings',
    ]);
    expect(compiled.contributions.skills[0]).toMatchObject({
      name: 'fixture:inspect',
      assetDirectory: 'skills/inspect',
      model_invocable: false,
      user_invocable: true,
    });
    expect(compiled.contributions.commands[0].prompt).toContain(
      '!{git status}',
    );
    expect(compiled.contributions.mcpServers).toMatchObject({
      echo: {
        args: [path.join(root, 'server.js')],
        env: { TOKEN: 'explicit-value' },
      },
    });
    expect({ cwd: process.cwd(), token: process.env['TOKEN'] }).toEqual(before);
  });

  // 【補足】SKILL.md のフロントマターに動的な宣言（使用ツールの制限、フック、モデル指定、適用パス）があると、
  // 静的な変換では安全に再現できないため 'unsupported' で拒否されることをパラメータ化して確認する。
  it.each([
    'allowed-tools: Read',
    'hooks: {PreToolUse: []}',
    'model: large',
    'paths: [src/**]',
  ])(
    'rejects dynamic Skill declarations before static conversion: %s',
    async (declaration) => {
      await file(
        'skills/unsafe/SKILL.md',
        `---\nname: unsafe\ndescription: fixture\n${declaration}\n---\nBody`,
      );
      await expect(
        compileManagedExtensionPackage(root, { target }),
      ).rejects.toThrow('unsupported');
    },
  );

  // 【補足】Gemini 形式（gemini-extension.json）から Qwen 形式へ変換する際に、変換器が非対応フィールド（lspServers）を
  // 黙って捨ててしまう前に、元の形式の段階で検出して拒否することを確認する（機能が気付かれずに欠落するのを防ぐ）。
  it('checks unsupported fields in source format before a converter can discard them', async () => {
    await fs.rm(path.join(root, 'qwen-extension.json'));
    await file(
      'gemini-extension.json',
      JSON.stringify({ name: 'source', version: '1', lspServers: { x: {} } }),
    );
    await expect(
      compileManagedExtensionPackage(root, { target }),
    ).rejects.toThrow('lspServers');
  });

  // 【補足】MCP コマンド中の `${HOME}` のような変数は、明示的に渡された environment からのみ解決し、
  // ホスト側プロセスの環境変数を黙って読み込まない（'required' エラー）ことを確認する。
  // resolveRecipes: false なら置換せずに原文のまま残ることも確認する。
  it('never silently reads a publisher environment variable', async () => {
    await file(
      'qwen-extension.json',
      JSON.stringify({
        name: 'fixture',
        mcpServers: { x: { command: '${HOME}/bin/server' } },
      }),
    );
    await expect(
      compileManagedExtensionPackage(root, { target }),
    ).rejects.toThrow('required');
    const raw = await compileManagedExtensionPackage(root, {
      target,
      resolveRecipes: false,
    });
    expect(raw.contributions.mcpServers).toMatchObject({
      x: { command: '${HOME}/bin/server' },
    });
  });

  // 【補足】prepareManagedExtensionPackage() でパッケージ化して展開し直したとき:
  // - マニフェストの `${extensionPath}` は置換されず生のまま（実行環境側で解決するため）。
  // - .env や .qwen-extension-settings.json（秘密情報を含みうる付随ファイル）が除去されている。
  // - run.js の実行権限（0o111 のビット）が保持されている。
  // - packageDigest が 64 桁の 16 進数（SHA-256）である。
  it('prepares raw recipes, strips private sidecars and preserves assets and executable modes', async () => {
    await file(
      'qwen-extension.json',
      JSON.stringify({
        name: 'fixture',
        mcpServers: {
          x: { command: 'node', args: ['${extensionPath}/run.js'] },
        },
      }),
    );
    await file('run.js', 'console.log("ok")');
    await fs.chmod(path.join(root, 'run.js'), 0o755);
    await file('.env', 'DO_NOT_DISTRIBUTE=value');
    await file('.qwen-extension-settings.json', 'DO_NOT_DISTRIBUTE');
    const result = await prepareManagedExtensionPackage(
      { source: root, type: 'local' },
      { target, destination: path.join(temporary, 'output') },
    );
    const restored = path.join(temporary, 'restored');
    await fs.mkdir(restored);
    await tar.x({ file: result.archivePath, cwd: restored });
    expect(
      await fs.readFile(path.join(restored, 'qwen-extension.json'), 'utf8'),
    ).toContain('${extensionPath}');
    expect(await fs.readdir(restored)).not.toContain('.env');
    expect(await fs.readdir(restored)).not.toContain(
      '.qwen-extension-settings.json',
    );
    expect((await fs.stat(path.join(restored, 'run.js'))).mode & 0o111).toBe(
      0o111,
    );
    expect(result.packageDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  // 【補足】インストール済みディレクトリ（.qwen-extension-install.json がある）を元ソースの指定なしに
  // パッケージ化しようとすると拒否されること（ローカル固有の状態を含むコピーを配布させない）。
  it('refuses an installed copy without a separately supplied original source', async () => {
    await file('.qwen-extension-install.json', '{}');
    await expect(
      prepareManagedExtensionPackage(
        { source: root, type: 'local' },
        { target, destination: path.join(temporary, 'output') },
      ),
    ).rejects.toThrow('original source');
  });

  // 【補足】パッケージ内のシンボリックリンク（ここでは /etc/passwd を指す）は 'unsupported resource' で拒否されること、
  // また managedPackageRelativePath() が親ディレクトリ参照・絶対パス・Windows ドライブ・バックスラッシュ・
  // 空セグメントなど、パッケージのルートから抜け出しうる相対パスをすべて例外にすることを確認する。
  it('rejects symbolic links and package root escapes', async () => {
    await fs.symlink('/etc/passwd', path.join(root, 'outside'));
    await expect(
      compileManagedExtensionPackage(root, { target }),
    ).rejects.toThrow('unsupported resource');
    for (const unsafe of ['../x', '/x', 'C:/x', 'a/../x', 'a\\x', 'a//x'])
      expect(() => managedPackageRelativePath(unsafe)).toThrow();
  });

  // 【補足】github.ts の findReleaseAsset() が、公開作業を行った OS ではなく指定したターゲット（linux/x64）に
  // 一致する GitHub Release のアセットを選ぶこと、一致するものが無ければ undefined を返すことを確認する。
  it('chooses the target release asset when publication happens on another OS', () => {
    const asset = (name: string) => ({
      name,
      browser_download_url: `https://example.test/${name}`,
    });
    const assets = [
      asset('darwin.arm64.package.tar.gz'),
      asset('linux.x64.package.tar.gz'),
    ];
    expect(findReleaseAsset(assets, target)?.name).toBe(
      'linux.x64.package.tar.gz',
    );
    expect(
      findReleaseAsset(assets, { platform: 'linux', arch: 'arm64' }),
    ).toBeUndefined();
  });
});
