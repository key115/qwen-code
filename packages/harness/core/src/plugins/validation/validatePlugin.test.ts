/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BRAND_PLUGIN_META_DIR } from '../../config/brand.js';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { validatePlugin, validatePluginManifest } from './validatePlugin.js';

// 【補足】このファイルの役割: validatePlugin.ts の単体テスト。
// - validatePluginManifest(): plugin.json 単体を読み、スキーマ検証して errors / warnings を返す。
// - validatePlugin(): プラグインのディレクトリ（またはマニフェストのパス）を受け取り、
//   マニフェスト・コマンド・エージェント・フック等をまとめて検査した「統合レポート」を返す。
//   plugins/management/pluginManager.ts から呼ばれ、プラグインの検証コマンドの結果表示に使われる。
// テストは実際の一時ディレクトリ（OS の tmp 配下）にファイルを書き出して実行する。
// モックではなく実ファイルを使うのは、パス解決・シンボリックリンク・JSON 解析の挙動まで
// 本番と同じ経路で確認したいため。
//
// 【補足】BRAND_PLUGIN_META_DIR はマニフェストを置くディレクトリ名（既定 '.qwen-plugin'、
// 環境変数で差し替え可能）。テスト内でハードコードせずこの定数を使うのは、ブランド変更時にも通るようにするため。

// 【補足】作成した一時ディレクトリを記録し、afterEach でまとめて削除するためのリスト。

const tmpDirs: string[] = [];

// 【補足】plugin.json だけを置いた一時ディレクトリを作り、そのファイルパスを返す。
// validatePluginManifest() のテスト用（マニフェスト単体の検証）。
async function makeManifest(content: object): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'test-validate-test-'));
  tmpDirs.push(dir);
  const filePath = join(dir, 'plugin.json');
  await writeFile(filePath, JSON.stringify(content));
  return filePath;
}

// 【補足】プラグインのルートディレクトリを作り、そのパスを返す。
// manifest を渡した場合は <root>/<BRAND_PLUGIN_META_DIR>/plugin.json に書き出す。
// 省略時はマニフェストなしの空ディレクトリ（テスト側で自由にファイルを足す）。
async function makePlugin(manifest?: object): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'test-plugin-report-test-'));
  tmpDirs.push(dir);
  if (manifest) {
    const metaDir = join(dir, BRAND_PLUGIN_META_DIR);
    await mkdir(metaDir, { recursive: true });
    await writeFile(join(metaDir, 'plugin.json'), JSON.stringify(manifest));
  }
  return dir;
}

// 【補足】各テスト後に一時ディレクトリを削除する。splice(0) は配列の全要素を取り出して空にする書き方で、
// 次のテストに前のディレクトリが残らないようにしている。
afterEach(async () => {
  for (const dir of tmpDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

// 【補足】「仕様としては認識しているが Qwen Code ではまだ実装していない」フィールド
// （lspServers, channels）の扱いを検証する。他のツール向けに作られたプラグインでも
// インストールを妨げないよう、エラーではなく警告（warning）にとどめることが期待される。
describe('validatePluginManifest — recognized-but-unimplemented fields', () => {
  it('produces a warning for lspServers, not an error', async () => {
    const filePath = await makeManifest({
      name: 'test-plugin',
      version: '1.0.0',
      description: 'Test',
      lspServers: { ts: { command: 'tsserver' } },
    });

    const result = await validatePluginManifest(filePath);

    expect(result.success).toBe(true);
    expect(result.errors).toHaveLength(0);
    const lspWarning = result.warnings.find((w) => w.path === 'lspServers');
    expect(lspWarning).toBeDefined();
    expect(lspWarning?.message).toMatch(/not yet implemented/);
  });

  it('produces a warning for channels, not an error', async () => {
    const filePath = await makeManifest({
      name: 'test-plugin',
      version: '1.0.0',
      description: 'Test',
      channels: [{ server: 'x' }],
    });

    const result = await validatePluginManifest(filePath);

    expect(result.success).toBe(true);
    expect(result.errors).toHaveLength(0);
    const channelsWarning = result.warnings.find((w) => w.path === 'channels');
    expect(channelsWarning).toBeDefined();
  });

  it('produces two warnings when both fields are present', async () => {
    const filePath = await makeManifest({
      name: 'test-plugin',
      version: '1.0.0',
      description: 'Test',
      lspServers: { ts: 'value' },
      channels: [{ server: 'y' }],
    });

    const result = await validatePluginManifest(filePath);

    expect(result.success).toBe(true);
    expect(
      result.warnings.filter(
        (w) => w.path === 'lspServers' || w.path === 'channels',
      ),
    ).toHaveLength(2);
  });

  // 【補足】完全に未知のフィールド（bogus）は実行時に無視されるだけなので、エラーにはせず
  // code 'plugin.manifest.unknown_field' の警告として表に出す。タイプミスに気付けるようにするため。
  // 未実装フィールド（lspServers）の警告と同時に出ることも確認している。
  it('surfaces unknown fields as warnings because runtime ignores them', async () => {
    const filePath = await makeManifest({
      name: 'test-plugin',
      version: '1.0.0',
      description: 'Test',
      lspServers: { ts: 'value' },
      bogus: 1,
    });

    const result = await validatePluginManifest(filePath);

    expect(result.success).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(
      result.warnings.find(
        (warning) =>
          warning.path === 'bogus' &&
          warning.code === 'plugin.manifest.unknown_field',
      ),
    ).toBeDefined();
    expect(result.warnings.find((w) => w.path === 'lspServers')).toBeDefined();
  });
});

// 【補足】displayName（表示名）は正式なフィールドとして扱われ、厳格モード（strict mode）でも
// 未知フィールドの警告が出ないことを確認する。
describe('validatePluginManifest — displayName', () => {
  it('accepts displayName in strict mode without error or warning', async () => {
    const filePath = await makeManifest({
      name: 'test-plugin',
      version: '1.0.0',
      displayName: 'Test Plugin',
    });

    const result = await validatePluginManifest(filePath);

    expect(result.success).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(
      result.warnings.find((w) => w.path === 'displayName'),
    ).toBeUndefined();
  });
});

// 【補足】validatePlugin() が返す統合レポートの検証。主な項目:
// - valid: 全体として合格か
// - target.manifestPath: プラグインルートからのマニフェストの相対パス
// - plugin: マニフェストから読んだ名前・バージョン
// - resources: 検出したコマンド・エージェント等の一覧（インベントリ）
// - diagnostics: 問題の一覧（code で種類を識別）
// - summary: エラー件数やコンポーネント数の集計
// 例外を投げずに「レポートとして」問題を返すことが、CLI での一覧表示に重要。
describe('validatePlugin — unified report', () => {
  // 【補足】ディレクトリを渡しても、plugin.json のパスを直接渡しても、
  // 同じプラグインとして認識され、マニフェストに書いた name / version / commands が反映されることを検証。
  it.each(['directory', 'manifest'])(
    'validates a Qwen plugin %s with its declared identity and resources',
    async (target) => {
      const dir = await makePlugin();
      await mkdir(join(dir, '.qwen-plugin'));
      const manifestPath = join(dir, '.qwen-plugin', 'plugin.json');
      await writeFile(
        manifestPath,
        JSON.stringify({
          name: 'qwen-manifest-name',
          version: '1.0.0',
          commands: { hello: { content: 'Hello' } },
        }),
      );
      const report = await validatePlugin(
        target === 'directory' ? dir : manifestPath,
      );
      expect(report.valid).toBe(true);
      expect(report.target.manifestPath).toBe('.qwen-plugin/plugin.json');
      expect(report.plugin).toMatchObject({
        name: 'qwen-manifest-name',
        version: '1.0.0',
      });
      expect(report.resources?.commands).toHaveLength(1);
    },
  );

  // 【補足】「規約（convention）プラグイン」= マニフェストに列挙せず、commands/ などの
  // 決まったディレクトリにファイルを置くだけでリソースが見つかるプラグイン。
  // commands/hello.md の先頭は YAML フロントマター（--- で囲まれたメタデータ）で description を持つ。
  it('returns a valid report and resource inventory for a convention plugin', async () => {
    const dir = await makePlugin({
      name: 'test-plugin',
      version: '1.0.0',
      description: 'Test plugin',
    });
    await mkdir(join(dir, 'commands'), { recursive: true });
    await writeFile(
      join(dir, 'commands', 'hello.md'),
      '---\ndescription: Say hello\n---\nHello',
    );

    const report = await validatePlugin(dir);

    expect(report.valid).toBe(true);
    expect(report.schemaVersion).toBe(1);
    expect(report.plugin?.name).toBe('test-plugin');
    expect(report.target.manifestPath).toBe(`${BRAND_PLUGIN_META_DIR}/plugin.json`);
    expect(report.resources?.commands).toHaveLength(1);
    expect(report.summary.errorCount).toBe(0);
  });

  // 【補足】存在しないパスでも例外にせず、code 'plugin.target.not_found' の診断として返すこと。
  it('returns target errors instead of throwing for a missing path', async () => {
    const report = await validatePlugin(
      join(tmpdir(), 'test-plugin-does-not-exist'),
    );

    expect(report.valid).toBe(false);
    expect(report.diagnostics[0]?.code).toBe('plugin.target.not_found');
  });

  it('accepts a direct manifest path', async () => {
    const dir = await makePlugin({
      name: 'direct-manifest',
      version: '1.0.0',
      description: 'Direct manifest target',
      commands: { hello: { content: 'Hello' } },
    });

    const report = await validatePlugin(
      join(dir, BRAND_PLUGIN_META_DIR, 'plugin.json'),
    );

    expect(report.valid).toBe(true);
    expect(report.plugin?.name).toBe('direct-manifest');
    expect(report.resources?.commands).toHaveLength(1);
  });

  // 【補足】セキュリティ検証: マニフェストの mcpServers に './../outside.json' のような
  // プラグイン外を指すパス（パストラバーサル）があれば 'plugin.path.outside_root' として不合格にする。
  // これを許すと、プラグインがインストール先の外のファイルを読み込ませることができてしまう。
  it('reports path traversal in every manifest component family', async () => {
    const dir = await makePlugin({
      name: 'unsafe-plugin',
      version: '1.0.0',
      description: 'Unsafe plugin',
      mcpServers: './../outside.json',
    });

    const report = await validatePlugin(dir);

    expect(report.valid).toBe(false);
    expect(
      report.diagnostics.some(
        (diagnostic) => diagnostic.code === 'plugin.path.outside_root',
      ),
    ).toBe(true);
  });

  // 【補足】hooks/hooks.json が壊れた JSON の場合、黙って無視せず 'plugin.hooks.invalid' エラーにする。
  it('surfaces malformed conventional hooks as an error', async () => {
    const dir = await makePlugin({
      name: 'bad-hooks',
      version: '1.0.0',
      description: 'Bad hooks',
    });
    await mkdir(join(dir, 'hooks'), { recursive: true });
    await writeFile(join(dir, 'hooks', 'hooks.json'), '{not-json');

    const report = await validatePlugin(dir);

    expect(report.valid).toBe(false);
    expect(
      report.diagnostics.some(
        (diagnostic) => diagnostic.code === 'plugin.hooks.invalid',
      ),
    ).toBe(true);
  });

  // 【補足】エージェント定義（agents/*.md）は実行時と同じパーサーで検証される。
  // フロントマターに必須の description が無いので 'plugin.agent.invalid' になる。
  // 検証用に別パーサーを持つと「検証は通るのに実行時に失敗する」ズレが起きるため、同じものを使う。
  it('uses the runtime agent parser to surface invalid agent definitions', async () => {
    const dir = await makePlugin({
      name: 'bad-agent',
      version: '1.0.0',
      description: 'Bad agent',
    });
    await mkdir(join(dir, 'agents'), { recursive: true });
    await writeFile(
      join(dir, 'agents', 'broken.md'),
      '---\nname: broken\n---\nMissing description',
    );

    const report = await validatePlugin(dir);

    expect(report.valid).toBe(false);
    expect(
      report.diagnostics.some(
        (diagnostic) => diagnostic.code === 'plugin.agent.invalid',
      ),
    ).toBe(true);
  });

  // 【補足】マニフェストの agents で明示指定したファイルもインベントリに載ること。
  // エージェント名は「プラグイン名:エージェント名」の形で名前空間付けされる（他プラグインとの衝突回避）。
  it('includes a manifest-declared agent file in the resource inventory', async () => {
    const dir = await makePlugin({
      name: 'explicit-agent-plugin',
      version: '1.0.0',
      description: 'Plugin with an explicit agent file',
      agents: './agents/reviewer.md',
    });
    await mkdir(join(dir, 'agents'), { recursive: true });
    await writeFile(
      join(dir, 'agents', 'reviewer.md'),
      '---\nname: reviewer\ndescription: Reviews code\n---\nReview carefully.',
    );

    const report = await validatePlugin(dir);

    expect(report.valid).toBe(true);
    expect(report.resources?.agents).toEqual([
      {
        name: 'explicit-agent-plugin:reviewer',
        description: 'Reviews code',
        color: undefined,
      },
    ]);
    expect(report.summary.componentCount).toBe(1);
  });

  // 【補足】セキュリティ検証: commands/ ディレクトリ自体がプラグイン外へのシンボリックリンクの場合、
  // 中身を走査せず（resources が undefined）、'plugin.path.outside_root' で不合格にする。
  // シンボリックリンク経由で任意のディレクトリを読ませる攻撃を防ぐため。
  it('does not scan a conventional component symlinked outside the plugin', async () => {
    const dir = await makePlugin({
      name: 'symlink-plugin',
      version: '1.0.0',
      description: 'Symlink escape',
    });
    const outside = await mkdtemp(join(tmpdir(), 'test-plugin-outside-'));
    tmpDirs.push(outside);
    await writeFile(join(outside, 'outside.md'), 'outside');
    await symlink(outside, join(dir, 'commands'), 'dir');

    const report = await validatePlugin(dir);

    expect(report.valid).toBe(false);
    expect(report.resources).toBeUndefined();
    expect(
      report.diagnostics.some(
        (diagnostic) => diagnostic.code === 'plugin.path.outside_root',
      ),
    ).toBe(true);
  });

  // 【補足】上と同様だが、ファイル単位のシンボリックリンク（マニフェストの commands.source が
  // 指す ./escaped.md が外部ファイルへのリンク）も実体パスで判定して拒否することを確認する。
  it('rejects a manifest command source symlinked outside the plugin', async () => {
    const dir = await makePlugin({
      name: 'command-source-symlink',
      version: '1.0.0',
      description: 'Command source escape',
      commands: { escaped: { source: './escaped.md' } },
    });
    const outside = await mkdtemp(join(tmpdir(), 'test-command-outside-'));
    tmpDirs.push(outside);
    const outsideCommand = join(outside, 'outside.md');
    await writeFile(outsideCommand, 'outside');
    await symlink(outsideCommand, join(dir, 'escaped.md'));

    const report = await validatePlugin(dir);

    expect(report.valid).toBe(false);
    expect(
      report.diagnostics.some(
        (diagnostic) => diagnostic.code === 'plugin.path.outside_root',
      ),
    ).toBe(true);
  });

  // 【補足】リソースが 1 つもないプラグインは、インストール時と同じ判定基準
  // （pluginContentValidation.ts）で 'plugin.installability.no_content' として不合格にする。
  it('reports an empty plugin using the installation readiness policy', async () => {
    const dir = await makePlugin({
      name: 'empty-plugin',
      version: '1.0.0',
      description: 'No resources',
    });

    const report = await validatePlugin(dir);

    expect(report.valid).toBe(false);
    expect(
      report.diagnostics.some(
        (diagnostic) => diagnostic.code === 'plugin.installability.no_content',
      ),
    ).toBe(true);
  });
});
