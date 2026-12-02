/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { convertCompatibleExtension } from './extension-converter.js';
import {
  convertQoderPlugin,
  QODER_PLUGIN_MANIFEST,
} from './qoder-converter.js';

// 【補足】このファイルの役割: qoder-converter.ts の convertQoderPlugin()（`.qoder-plugin/plugin.json` を持つ
// Qoder プラグインを Qwen Code の拡張機能形式 qwen-extension.json に変換する関数）の単体テスト。
// 一部は extension-converter.ts の convertCompatibleExtension()（インストール時にマニフェスト種別を判定して
// 各変換器へ振り分ける入口）経由で、originSource が 'Qoder' になることや判定の優先順位も検証する。
// モックは使わず、os.tmpdir() に実ファイル・実シンボリックリンクを作って変換結果を確認する。
// 重点は (1) メタデータ・コンテキストファイル・MCP 設定の変換規則、(2) プラグイン外を指すシンボリックリンクを
// 辿らない（ファイル漏洩防止）こと、(3) エラーメッセージから端末制御シーケンスを除去することの 3 点。

// 【補足】以下はテスト共通のヘルパー。mcpJson は `{ mcpServers: ... }` 形式の .mcp.json 本文を作り、
// readConfig は変換後ディレクトリの qwen-extension.json を読み込む。
const NAME = 'sample-qoder-plugin';
const mcpJson = (mcpServers: unknown) => JSON.stringify({ mcpServers });
const SAMPLE_MCP_JSON = mcpJson({
  sample: { type: 'http', url: 'https://example.com/mcp' },
});

const readConfig = (dir: string) =>
  JSON.parse(
    fs.readFileSync(path.join(dir, 'qwen-extension.json'), 'utf-8'),
  ) as Record<string, unknown>;

describe('convertQoderPlugin', () => {
  let root: string;
  // Directories removed after each case: root, converted output, externals.
  // 各ケースの後に削除するディレクトリ: プラグインのルート、変換結果、外部ディレクトリ。
  let cleanup: string[];

  // 【補足】毎回新しい一時ディレクトリ（mkdtempSync は一意な名前で作成）をプラグインルートにし、
  // `.qoder-plugin/` を用意する。テスト間でファイルが干渉しないようにするため。
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-plugin-'));
    fs.mkdirSync(path.join(root, '.qoder-plugin'), { recursive: true });
    cleanup = [root];
  });

  afterEach(() => {
    for (const dir of cleanup) fs.rmSync(dir, { recursive: true, force: true });
  });

  function writeManifest(config: Record<string, unknown>): void {
    write(QODER_PLUGIN_MANIFEST, JSON.stringify(config));
  }

  /** Writes `content` at `relPath` under the plugin root, creating parents. （プラグインルート配下の `relPath` に `content` を書き込む。親ディレクトリも作成する） */
  function write(relPath: string, content: string): void {
    const file = path.join(root, relPath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf-8');
  }

  // 【補足】プラグインの「外側」にある一時ディレクトリを作る。シンボリックリンクでプラグイン外を指す攻撃を再現するのに使う。
  function makeExternalDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-external-'));
    cleanup.push(dir);
    return dir;
  }

  // 【補足】変換を実行し、生成された変換先ディレクトリも後片付け対象に加える。
  async function convert() {
    const result = await convertQoderPlugin(root);
    cleanup.push(result.convertedDir);
    return result;
  }

  // 【補足】変換が Error で失敗し、そのメッセージに ESC（\u001b、ANSI エスケープの先頭文字）が含まれず、
  // 期待するパターンに一致することを確認する。ファイル名や内容に仕込まれた制御シーケンスが
  // 端末に出力されて表示を乗っ取る（ターミナルインジェクション）のを防ぐための検証。
  // `.catch((caught) => caught)` で reject を値に変換し、例外オブジェクト自体を検査している。
  async function expectSanitizedError(pattern: RegExp): Promise<void> {
    const error = await convertQoderPlugin(root).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain('\u001b');
    expect((error as Error).message).toMatch(pattern);
  }

  const exists = (dir: string, ...parts: string[]) =>
    fs.existsSync(path.join(dir, ...parts));

  // 【補足】総合ケース: マニフェストのメタデータ、ルートの QWEN.md と system-prompt.md（contextFileName）、
  // .mcp.json（Claude 形式の type:'http' + url → Qwen 形式の httpUrl へ正規化）、skills/commands/agents、
  // その他リソース（NOTICE.txt）がコピーされ、.git はコピーされないことを確認する。
  it('converts metadata, resources, MCP, and root context files', async () => {
    writeManifest({
      name: NAME,
      version: '2.0.0',
      displayName: 'Sample plugin',
      description: 'A synthetic Qoder plugin',
    });
    write('QWEN.md', '# Qwen context');
    write('system-prompt.md', '# System context');
    write('.mcp.json', SAMPLE_MCP_JSON);
    write(
      'skills/sample-skill/SKILL.md',
      '---\nname: sample-skill\ndescription: Synthetic skill\n---\n',
    );
    write('commands/sample.md', '# Sample command');
    write(
      'agents/sample.md',
      '---\nname: sample\ndescription: Synthetic agent\n---\nPrompt',
    );
    write('NOTICE.txt', 'Synthetic resource');
    fs.mkdirSync(path.join(root, '.git'), { recursive: true });

    const result = await convert();
    const out = result.convertedDir;

    expect(result.config).toMatchObject({
      name: NAME,
      version: '2.0.0',
      displayName: 'Sample plugin',
      description: 'A synthetic Qoder plugin',
      contextFileName: ['QWEN.md', 'system-prompt.md'],
    });
    expect(result.config.mcpServers?.['sample']).toMatchObject({
      httpUrl: 'https://example.com/mcp',
    });
    expect(exists(out, 'skills', 'sample-skill', 'SKILL.md')).toBe(true);
    expect(exists(out, 'commands', 'sample.md')).toBe(true);
    expect(exists(out, 'agents', 'sample.md')).toBe(true);
    expect(exists(out, 'NOTICE.txt')).toBe(true);
    expect(exists(out, '.git')).toBe(false);
  });

  // 【補足】Qoder は version 省略可なので既定値 '1.0.0' が補われること、また convertCompatibleExtension() の
  // 判定で originSource が 'Qoder' になることを確認する。
  it('defaults the version and reports Qoder as the origin', async () => {
    writeManifest({ name: NAME });
    write('system-prompt.md', '# System context');

    const result = await convertCompatibleExtension(root);
    cleanup.push(result.extensionDir);

    expect(result.originSource).toBe('Qoder');
    const converted = readConfig(result.extensionDir);
    expect(converted['version']).toBe('1.0.0');
    expect(converted['contextFileName']).toEqual(['system-prompt.md']);
  });

  // 【補足】リポジトリにルートの Qoder マニフェストと Claude のマーケットプレイス（marketplace.json）が同居する場合、
  // プラグイン名を明示して選んだときはマーケットプレイス側（'Claude'）が優先され、
  // 名前を指定しないときはルートの Qoder マニフェストが使われることを確認する（選択と違う内容を入れない）。
  it('honors an explicit marketplace selection over a root Qoder manifest', async () => {
    writeManifest({ name: NAME, version: '9.9.9' });
    write(
      '.claude-plugin/marketplace.json',
      JSON.stringify({
        name: 'sample-marketplace',
        owner: { name: 'Test Owner', email: 'owner@example.com' },
        plugins: [
          {
            name: 'requested-plugin',
            version: '2.0.0',
            source: './plugin-src',
          },
        ],
      }),
    );
    write(
      'plugin-src/.claude-plugin/plugin.json',
      JSON.stringify({ name: 'requested-plugin', version: '2.0.0' }),
    );

    const selected = await convertCompatibleExtension(root, 'requested-plugin');
    expect(selected.originSource).toBe('Claude');
    const selectedConfig = readConfig(selected.extensionDir);
    expect(selectedConfig['name']).toBe('requested-plugin');
    expect(selectedConfig['version']).toBe('2.0.0');
    fs.rmSync(selected.extensionDir, { recursive: true, force: true });

    const unselected = await convertCompatibleExtension(root);
    cleanup.push(unselected.extensionDir);
    expect(unselected.originSource).toBe('Qoder');
    const unselectedConfig = readConfig(unselected.extensionDir);
    expect(unselectedConfig['name']).toBe(NAME);
    expect(unselectedConfig['version']).toBe('9.9.9');
  });

  // 【補足】displayName / description が null の場合、生成される JSON にキー自体が出力されないこと。
  it('omits null optional metadata from the generated config', async () => {
    writeManifest({ name: NAME, displayName: null, description: null });

    const result = await convert();
    const generated = readConfig(result.convertedDir);

    expect(result.config.displayName).toBeUndefined();
    expect(result.config.description).toBeUndefined();
    expect(generated).not.toHaveProperty('displayName');
    expect(generated).not.toHaveProperty('description');
  });

  // 【補足】明示された contextFileName と既定のコンテキストファイルを統合する規則: 文字列以外（42）は捨て、
  // 重複（custom.md 2 回、./system-prompt.md と system-prompt.md）は 1 つにまとめ、QWEN.md を先頭に置く。
  it('merges explicit context with system-prompt.md without duplicates', async () => {
    writeManifest({
      name: NAME,
      contextFileName: ['custom.md', 42, 'custom.md', './system-prompt.md'],
    });
    write('QWEN.md', '# Qwen context');
    write('custom.md', '# Custom');
    write('system-prompt.md', '# System context');

    const result = await convert();

    expect(result.config.contextFileName).toEqual([
      'QWEN.md',
      'custom.md',
      'system-prompt.md',
    ]);
  });

  // 【補足】マニフェストの mcpServers が文字列（ファイルパス）の場合、そのファイルを `{ mcpServers: {...} }` 形式として読み込むこと。
  it('loads path-valued MCP config from the standard wrapper', async () => {
    writeManifest({ name: NAME, mcpServers: '.mcp.json' });
    write('.mcp.json', SAMPLE_MCP_JSON);

    const result = await convert();

    expect(Object.keys(result.config.mcpServers ?? {})).toEqual(['sample']);
    expect(result.config.mcpServers?.['sample']).toMatchObject({
      httpUrl: 'https://example.com/mcp',
    });
  });

  // 【補足】マニフェスト内にインラインで MCP 定義がある場合はそちらを使い、ルートの .mcp.json は読まない（マージしない）こと。
  it('prefers inline MCP config over the root MCP file', async () => {
    writeManifest({
      name: NAME,
      mcpServers: {
        inline: { type: 'http', url: 'https://example.com/inline' },
      },
    });
    write(
      '.mcp.json',
      mcpJson({ root: { type: 'http', url: 'https://example.com/root' } }),
    );

    const result = await convert();

    expect(Object.keys(result.config.mcpServers ?? {})).toEqual(['inline']);
  });

  // 【補足】mcpServers: null は「未指定」と同じ扱いになり、ルートの .mcp.json にフォールバックすること。
  it('treats null mcpServers as absent and falls back to the root MCP file', async () => {
    writeManifest({ name: NAME, mcpServers: null });
    write('.mcp.json', SAMPLE_MCP_JSON);

    const result = await convert();

    expect(Object.keys(result.config.mcpServers ?? {})).toEqual(['sample']);
  });

  // 【補足】null かつルートの .mcp.json も無ければ、MCP 設定は生成されない（エラーにもならない）こと。
  it('treats null mcpServers without a root MCP file as absent', async () => {
    writeManifest({ name: NAME, mcpServers: null });

    const result = await convert();

    expect(result.config.mcpServers).toBeUndefined();
  });

  // 【補足】壊れた .mcp.json（制御シーケンス付き）はエラーになり、そのメッセージは無害化されていること。
  it('rejects malformed root MCP config', async () => {
    writeManifest({ name: NAME });
    write('.mcp.json', '\u001b[31m{');

    await expectSanitizedError(/Invalid Qoder MCP configuration/);
  });

  // 【補足】MCP 設定の各種不正（JSON が null、ラッパーの mcpServers が null、サーバーエントリが null）について、
  // ファイル名に含めた制御シーケンスがエラーメッセージから除去されることをパラメータ化して確認する。
  // Windows はファイル名に ESC 文字を使えないため skipIf でスキップしている。
  it.skipIf(process.platform === 'win32').each([
    ['JSON value', 'null', /expected a JSON object/],
    ['wrapper', mcpJson(null), /expected an "mcpServers" object/],
    [
      'server entry',
      mcpJson({ invalid: null }),
      /server entries must be JSON objects/,
    ],
  ])(
    'sanitizes control sequences in MCP %s errors',
    async (_case, body, errorPattern) => {
      const mcpFile = 'mcp\u001b[31m.json';
      writeManifest({ name: NAME, mcpServers: mcpFile });
      write(mcpFile, body);

      await expectSanitizedError(errorPattern);
    },
  );

  // 【補足】パス指定で読み込んだファイルに mcpServers オブジェクトが無ければ拒否されること。
  it('rejects an invalid MCP wrapper from a configured path', async () => {
    writeManifest({ name: NAME, mcpServers: '.mcp.json' });
    write('.mcp.json', mcpJson(null));

    await expect(convertQoderPlugin(root)).rejects.toThrow(
      /expected an "mcpServers" object/,
    );
  });

  // 【補足】インライン定義・ルート .mcp.json のどちらでも、サーバーエントリがオブジェクトでなければ拒否されること。
  // `as const` で配列要素をリテラル型 'inline' | 'root' に固定している。
  it.each(['inline', 'root'] as const)(
    'rejects non-object MCP server entries from %s config',
    async (source) => {
      writeManifest({
        name: NAME,
        ...(source === 'inline'
          ? { mcpServers: { invalid: null } }
          : undefined),
      });
      if (source === 'root') write('.mcp.json', mcpJson({ invalid: null }));

      await expect(convertQoderPlugin(root)).rejects.toThrow(
        /server entries must be JSON objects/,
      );
    },
  );

  // 【補足】ルートの .mcp.json がプラグイン外を指すシンボリックリンクなら読み込まず、変換先にもコピーしないこと
  // （悪意あるプラグインが利用者のファイルを取り込むのを防ぐ）。
  it('does not load an escaping root MCP symlink', async () => {
    const externalMcp = path.join(makeExternalDir(), '.mcp.json');
    fs.writeFileSync(externalMcp, SAMPLE_MCP_JSON, 'utf-8');
    writeManifest({ name: NAME });
    fs.symlinkSync(externalMcp, path.join(root, '.mcp.json'));

    const result = await convert();

    expect(result.config.mcpServers).toBeUndefined();
    expect(exists(result.convertedDir, '.mcp.json')).toBe(false);
  });

  // 【補足】contextFileName が空配列なら「未設定」とみなし、既定の QWEN.md と system-prompt.md を読み込むこと。
  it('loads QWEN.md with system-prompt.md when context is not configured', async () => {
    writeManifest({ name: NAME, contextFileName: [] });
    write('QWEN.md', '# Qwen context');
    write('system-prompt.md', '# System context');

    const result = await convert();

    expect(result.config.contextFileName).toEqual([
      'QWEN.md',
      'system-prompt.md',
    ]);
  });

  // 【補足】マニフェスト自体の検証: JSON オブジェクトでない・name が無い/文字列でない場合は拒否、
  // マニフェストがプラグイン外へのシンボリックリンクなら拒否されることを順に確認する。
  it('rejects invalid manifests and escaping manifest symlinks', async () => {
    write(QODER_PLUGIN_MANIFEST, 'null');
    await expect(convertQoderPlugin(root)).rejects.toThrow(
      /expected a JSON object/,
    );

    writeManifest({});
    await expect(convertQoderPlugin(root)).rejects.toThrow(
      /must have name field/,
    );

    writeManifest({ name: 123 });
    await expect(convertQoderPlugin(root)).rejects.toThrow(
      /must have name field/,
    );

    const externalManifest = path.join(makeExternalDir(), 'plugin.json');
    fs.writeFileSync(
      externalManifest,
      JSON.stringify({ name: 'external-plugin' }),
      'utf-8',
    );
    fs.rmSync(path.join(root, QODER_PLUGIN_MANIFEST));
    fs.symlinkSync(externalManifest, path.join(root, QODER_PLUGIN_MANIFEST));

    await expect(convertQoderPlugin(root)).rejects.toThrow(
      /resolves through a symlink outside/,
    );
  });

  // 【補足】マニフェストの JSON パースエラーでも、メッセージから制御シーケンスが除去されること。
  it('sanitizes control sequences from manifest parse errors', async () => {
    write(QODER_PLUGIN_MANIFEST, '\u001b[31minvalid');

    await expectSanitizedError(/Invalid Qoder plugin configuration/);
  });

  // 【補足】プラグイン外を指すシンボリックリンクはコンテキストファイルとして読み込まず、
  // skills 配下にあってもコピーしないこと（変換で外部ファイルの中身が拡張機能に混入しない）。
  it('does not copy escaping symlinks or load unsafe context paths', async () => {
    const externalFile = path.join(makeExternalDir(), 'private.txt');
    fs.writeFileSync(externalFile, 'private', 'utf-8');
    writeManifest({ name: NAME, contextFileName: 'leak.md' });
    fs.symlinkSync(externalFile, path.join(root, 'leak.md'));
    fs.mkdirSync(path.join(root, 'skills'), { recursive: true });
    fs.symlinkSync(externalFile, path.join(root, 'skills', 'leak.txt'));

    const result = await convert();

    expect(result.config.contextFileName).toBeUndefined();
    expect(exists(result.convertedDir, 'skills', 'leak.txt')).toBe(false);
  });

  // 【補足】既定のコンテキストファイル（QWEN.md / system-prompt.md）がプラグイン外へのシンボリックリンクの場合も読み込まないこと。
  it.each(['QWEN.md', 'system-prompt.md'])(
    'does not load an escaping default %s symlink',
    async (contextFile) => {
      const externalFile = path.join(makeExternalDir(), contextFile);
      fs.writeFileSync(externalFile, 'External context', 'utf-8');
      writeManifest({ name: NAME });
      fs.symlinkSync(externalFile, path.join(root, contextFile));

      const result = await convert();

      expect(result.config.contextFileName).toBeUndefined();
      expect(exists(result.convertedDir, contextFile)).toBe(false);
    },
  );

  // 【補足】commands を特定ファイルに絞って収集した結果、コピーされなかったファイルを contextFileName が
  // 指していた場合、その参照も取り除かれること（存在しないファイルを参照する設定を作らない）。
  it('drops context files removed during selective resource collection', async () => {
    writeManifest({
      name: NAME,
      commands: 'commands/kept.md',
      contextFileName: 'commands/removed.md',
    });
    write('commands/kept.md', '# Kept');
    write('commands/removed.md', '# Removed');

    const result = await convert();

    expect(result.config.contextFileName).toBeUndefined();
    expect(exists(result.convertedDir, 'commands', 'kept.md')).toBe(true);
    expect(exists(result.convertedDir, 'commands', 'removed.md')).toBe(false);
  });

  // 【補足】contextFileName がディレクトリを指す場合は無視されること。
  it('ignores context paths that resolve to directories', async () => {
    writeManifest({ name: NAME, contextFileName: 'docs' });
    fs.mkdirSync(path.join(root, 'docs'));

    const result = await convert();

    expect(result.config.contextFileName).toBeUndefined();
  });
});
