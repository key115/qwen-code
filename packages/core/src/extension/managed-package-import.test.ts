/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import * as tar from 'tar';
import * as archiver from 'archiver';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { parseManagedMcpRecipe } from './managed-mcp-recipe.js';
import {
  prepareManagedPackageImport,
  inspectManagedPackageArchive,
  parseManagedPackageImportMetadata,
} from './managed-package-import.js';

// 【補足】このファイルの役割: managed-package-import.ts（アップロードされた拡張機能アーカイブ・単体 Skill
// アーカイブ・MCP 定義 JSON を検証し、Managed 拡張パッケージへ変換する「インポート」処理）と、
// managed-mcp-recipe.ts の parseManagedMcpRecipe()（MCP サーバー定義「レシピ」の厳格な検証）の単体テスト。
// 本番では packages/cli/src/serve/hosted-package-preparation.ts から呼ばれる。
// アップロードは信頼できない入力なので、テストは主に「拒否すべきもの」（隠れた追加 Skill、空/巨大な本文、
// 平文の認証情報、未宣言のプレースホルダー、シンボリックリンク、ダイジェスト不一致、不明なメタデータ）を確認する。
// tar / archiver（ZIP 作成ライブラリ）で実アーカイブを一時ディレクトリに作って入力にしている。
const target = { platform: 'linux', arch: 'x64' } as const;
let temporary: string;
// 【補足】テストごとに専用の一時ディレクトリを作り、終了後に丸ごと削除する。
beforeEach(async () => {
  temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'managed-import-test-'));
});
afterEach(async () => {
  await fs.rm(temporary, { recursive: true, force: true });
});
// 【補足】入力ファイル（アップロードされた想定のバイト列）を書き出し、それに対応するメタデータを作るヘルパー。
// sourceDigest は実際のバイト列の SHA-256 で、prepareManagedPackageImport() 側で再計算して照合される。
// `1 as const` でリテラル型 1（コンパイラバージョン）に固定している。
async function input(
  bytes: string | Buffer,
  sourceKind: 'skill' | 'extension' | 'mcp',
) {
  const file = path.join(temporary, 'input');
  await fs.writeFile(file, bytes);
  return {
    file,
    metadata: {
      sourceKind,
      target,
      sourceDigest: createHash('sha256').update(bytes).digest('hex'),
      compilerVersion: 1 as const,
    },
  };
}

describe('Managed package import', () => {
  // 【補足】単体 Skill アーカイブには SKILL.md がちょうど 1 つでなければならない。assets/ 配下に別の SKILL.md を
  // 隠して 2 つ目の Skill を紛れ込ませる手口を 'exactly one SKILL.md' で拒否することを確認する。
  it('rejects hidden additional Skills inside an independent Skill archive', async () => {
    const root = path.join(temporary, 'source');
    await fs.mkdir(path.join(root, 'assets/other'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'SKILL.md'),
      '---\nname: first\ndescription: first\n---\nFirst',
    );
    await fs.writeFile(
      path.join(root, 'assets/other/SKILL.md'),
      '---\nname: second\ndescription: second\n---\nSecond',
    );
    const archive = path.join(temporary, 'source.tar.gz');
    await tar.create({ file: archive, cwd: root, gzip: true }, [
      'SKILL.md',
      'assets',
    ]);
    const source = await input(await fs.readFile(archive), 'skill');
    await expect(
      prepareManagedPackageImport(source.file, source.metadata, {
        destination: path.join(temporary, 'output'),
      }),
    ).rejects.toThrow('exactly one SKILL.md');
  });
  // 【補足】ZIP 内で SKILL.md が 1 階層のディレクトリ（download/）に包まれていても受け付け、
  // Skill 名が「拡張名:スキル名」になり、実行権限付きスクリプトが skills/inspect/ 配下に配置されることを確認する。
  // archiver のストリームを pipeline() でファイルに書き出し、finalize() 後に書き込み完了（writing）を待つ。
  // catalogEntryBytes は、本文の ${extensionPath} 等を `extension://ext_<UUID>` に置換した場合のカタログ項目の
  // バイト長。実装は固定のダミー ID（同じ長さの ext_ UUID）で計測するため、ここでは別の UUID でも長さが一致する。
  // 絵文字（🐱）を入れて、文字数ではなく UTF-8 のバイト数で数えていることも確かめている。
  it('accepts a standalone Skill ZIP with a single enclosing directory', async () => {
    const zip = path.join(temporary, 'skill.zip');
    const archive = archiver.create('zip');
    const writing = pipeline(archive, createWriteStream(zip));
    const body = 'Read "🐱"\n${extensionPath} and ${CLAUDE_PLUGIN_ROOT}.';
    archive.append(
      `---\nname: inspect\ndescription: inspect ZIP\nuser-invocable: false\n---\n${body}`,
      { name: 'download/SKILL.md' },
    );
    archive.append('#!/bin/sh\necho inspect', {
      name: 'download/scripts/run.sh',
      mode: 0o755,
    });
    await archive.finalize();
    await writing;
    const source = await input(await fs.readFile(zip), 'skill');
    const result = await prepareManagedPackageImport(
      source.file,
      source.metadata,
      { destination: path.join(temporary, 'output') },
    );
    expect(result.inspection.skills[0].name).toBe('inspect:inspect');
    const root = 'extension://ext_40f1d684-9c5c-4e59-9937-66ea43b649e6';
    expect(result.standaloneSkill).toEqual({
      name: 'inspect:inspect',
      description: 'inspect ZIP',
      userInvocable: false,
      catalogEntryBytes: Buffer.byteLength(
        JSON.stringify({
          name: 'inspect:inspect',
          description: 'inspect ZIP',
          body: `Read "🐱"\n${root} and ${root}.`,
          user_invocable: false,
          model_invocable: true,
          asset_directory: `${root}/skills/inspect/`,
        }),
      ),
    });
    expect(result.inspection.files).toContain('skills/inspect/scripts/run.sh');
  });
  // 【補足】単体 Skill の本文が空・空白のみの場合は 'body is empty'、プレースホルダー置換後に上限を超える場合は
  // 'body exceeds' で拒否されることを確認する（`%#` はテスト名にケース番号を埋め込む vitest の書式）。
  it.each([
    ['', 'body is empty'],
    [' \n\t', 'body is empty'],
    ['${extensionPath}'.repeat(11000), 'body exceeds'],
  ])('refuses an invalid standalone body (case %#)', async (body, error) => {
    const zip = path.join(temporary, 'skill.zip');
    const archive = archiver.create('zip');
    const writing = pipeline(archive, createWriteStream(zip));
    archive.append(
      `---\nname: inspect\ndescription: inspect files\n---\n${body}`,
      { name: 'SKILL.md' },
    );
    await archive.finalize();
    await writing;
    const source = await input(await fs.readFile(zip), 'skill');
    await expect(
      prepareManagedPackageImport(source.file, source.metadata, {
        destination: path.join(temporary, 'output'),
      }),
    ).rejects.toThrow(error);
  });
  // 【補足】MCP 定義 JSON を拡張機能パッケージに包む処理の検証:
  // - 同じ入力から 2 回作ったパッケージのダイジェストが一致する（決定的 deterministic な出力）。
  // - マニフェストの sourceType は 'snapshot'、sourceRevision は入力のダイジェスト。
  // - `${TOKEN}` などのプレースホルダーは解決されずにそのまま残り、検査結果でも伏せ字にならない（redacted: false）。
  // - 生成された qwen-extension.json に実際の秘密値が含まれない。
  it('wraps an MCP document deterministically without resolving its credentials', async () => {
    const source = await input(
      JSON.stringify({
        name: 'example',
        serverName: 'tools',
        recipe: {
          httpUrl: '${MCP_URL}',
          headers: {
            Authorization: 'Bearer ${TOKEN}',
            'X-Auth-Token': '${TOKEN}',
          },
        },
        settings: [
          { name: 'Token', envVar: 'TOKEN', sensitive: true },
          { name: 'URL', envVar: 'MCP_URL' },
        ],
      }),
      'mcp',
    );
    const prepare = (name: string) =>
      prepareManagedPackageImport(source.file, source.metadata, {
        destination: path.join(temporary, name),
      });
    const first = await prepare('one');
    const second = await prepare('two');
    expect(first.packageDigest).toBe(second.packageDigest);
    expect(first.manifest).toMatchObject({
      name: 'example',
      sourceType: 'snapshot',
      sourceRevision: source.metadata.sourceDigest,
    });
    expect(first.inspection.mcpServers).toEqual([
      {
        name: 'tools',
        redacted: false,
        recipe: {
          httpUrl: '${MCP_URL}',
          headers: {
            Authorization: 'Bearer ${TOKEN}',
            'X-Auth-Token': '${TOKEN}',
          },
        },
      },
    ]);
    expect(first.inspection.settings[0]).toEqual({
      name: 'Token',
      envVar: 'TOKEN',
      sensitive: true,
    });
    const expanded = path.join(temporary, 'expanded-mcp');
    await fs.mkdir(expanded);
    await tar.x({ file: first.archivePath, cwd: expanded });
    const authored = await fs.readFile(
      path.join(expanded, 'qwen-extension.json'),
      'utf8',
    );
    expect(authored).toContain('${TOKEN}');
    expect(authored).not.toContain('fixture-private-token');
  });

  // 【補足】settings で宣言済みの変数（TENANT）であれば、URL の途中に埋め込まれたプレースホルダーも許可されること。
  it('accepts declared placeholders embedded in an MCP address', async () => {
    const source = await input(
      JSON.stringify({
        name: 'example',
        serverName: 'tools',
        recipe: { httpUrl: 'https://mcp.example.test/${TENANT}/mcp' },
        settings: [{ name: 'Tenant', envVar: 'TENANT' }],
      }),
      'mcp',
    );
    const result = await prepareManagedPackageImport(
      source.file,
      source.metadata,
      { destination: path.join(temporary, 'output') },
    );
    expect(result.inspection.mcpServers[0]?.recipe.httpUrl).toBe(
      'https://mcp.example.test/${TENANT}/mcp',
    );
  });

  // 【補足】公開前に拒否すべき MCP 認証情報のパターンを列挙したパラメータ化テスト:
  // 1) ヘッダーに平文トークン、2) 設定を宣言していても値は平文のまま、3) env に平文トークン、
  // 4) 未宣言の変数のプレースホルダー、5) URL の userinfo に平文のパスワード、6) URL に未宣言のプレースホルダー。
  // いずれも 'declared settings placeholders' で拒否され、出力先ディレクトリが作られていない（途中生成物を残さない）ことも確認する。
  // テスト名の `$recipe` は各ケースのオブジェクトのプロパティを埋め込む vitest の書式。
  it.each([
    {
      recipe: {
        httpUrl: 'https://mcp.example.test',
        headers: { 'X-Auth-Token': 'fixture-private-token' },
      },
      settings: [],
    },
    {
      recipe: {
        httpUrl: 'https://mcp.example.test',
        headers: { 'X-Auth-Token': 'fixture-private-token' },
      },
      settings: [{ name: 'TOKEN', envVar: 'TOKEN', sensitive: true }],
    },
    {
      recipe: {
        command: 'node',
        env: { CUSTOM_TOKEN: 'fixture-private-token' },
      },
      settings: [],
    },
    {
      recipe: {
        httpUrl: 'https://mcp.example.test',
        headers: { 'X-Auth-Token': '${UNDECLARED}' },
      },
      settings: [],
    },
    {
      recipe: {
        httpUrl: 'https://alice:s3cret@mcp.example.test/${TENANT}',
      },
      settings: [{ name: 'Tenant', envVar: 'TENANT' }],
    },
    {
      recipe: {
        httpUrl: 'https://mcp.example.test/${UNDECLARED}',
      },
      settings: [],
    },
  ])(
    'refuses literal or undeclared MCP credential values before publication: $recipe',
    async ({ recipe, settings }) => {
      const source = await input(
        JSON.stringify({
          name: 'example',
          serverName: 'tools',
          recipe,
          settings,
        }),
        'mcp',
      );
      const destination = path.join(temporary, 'rejected-output');
      await expect(
        prepareManagedPackageImport(source.file, source.metadata, {
          destination,
        }),
      ).rejects.toThrow('declared settings placeholders');
      await expect(fs.stat(destination)).rejects.toThrow();
    },
  );

  // 【補足】単体 Skill を tar.gz で渡したとき、ルート直下に置いた場合（wrapped=false）とディレクトリで包んだ場合
  // （wrapped=true）の両方で、skills/inspect/ 配下に配置され、スクリプトの実行権限 0o755 が保持されることを確認する。
  it.each([false, true])(
    'preserves a standalone Skill directory and its executable assets (wrapped=%s)',
    async (wrapped) => {
      const root = path.join(temporary, 'source');
      const skill = wrapped ? path.join(root, 'download') : root;
      await fs.mkdir(path.join(skill, 'scripts'), { recursive: true });
      await fs.writeFile(
        path.join(skill, 'SKILL.md'),
        '---\nname: inspect\ndescription: inspect files\n---\nRun scripts/check.sh.',
      );
      await fs.writeFile(
        path.join(skill, 'scripts/check.sh'),
        '#!/bin/sh\necho checked\n',
        { mode: 0o755 },
      );
      const archive = path.join(temporary, 'source.tar.gz');
      await tar.create(
        { file: archive, cwd: root, gzip: true },
        wrapped ? ['download'] : ['SKILL.md', 'scripts'],
      );
      const source = await input(await fs.readFile(archive), 'skill');
      const result = await prepareManagedPackageImport(
        source.file,
        source.metadata,
        { destination: path.join(temporary, 'output') },
      );
      expect(result.inspection.skills).toEqual([
        { name: 'inspect:inspect', description: 'inspect files' },
      ]);
      expect(result.inspection.files).toContain(
        'skills/inspect/scripts/check.sh',
      );
      const restored = path.join(temporary, 'restored');
      await fs.mkdir(restored);
      await tar.x({ file: result.archivePath, cwd: restored });
      expect(
        (await fs.stat(path.join(restored, 'skills/inspect/scripts/check.sh')))
          .mode & 0o777,
      ).toBe(0o755);
    },
  );

  // 【補足】SKILL.md の非対応フロントマター（allowed-tools）は 'unsupported' で拒否され、
  // アーカイブ内のシンボリックリンク（/etc/passwd を指す）も拒否されることを確認する。
  it('rejects unsupported Skill frontmatter and links before publication', async () => {
    const root = path.join(temporary, 'source');
    await fs.mkdir(root);
    await fs.writeFile(
      path.join(root, 'SKILL.md'),
      '---\nname: inspect\ndescription: inspect\nallowed-tools: Read\n---\nBody',
    );
    const archive = path.join(temporary, 'source.tar.gz');
    await tar.create({ file: archive, cwd: root, gzip: true }, ['SKILL.md']);
    const source = await input(await fs.readFile(archive), 'skill');
    await expect(
      prepareManagedPackageImport(source.file, source.metadata, {
        destination: path.join(temporary, 'output'),
      }),
    ).rejects.toThrow('unsupported');
    await fs.symlink('/etc/passwd', path.join(root, 'escape'));
    await tar.create({ file: archive, cwd: root, gzip: true }, [
      'SKILL.md',
      'escape',
    ]);
    const linked = await input(await fs.readFile(archive), 'skill');
    await expect(
      prepareManagedPackageImport(linked.file, linked.metadata, {
        destination: path.join(temporary, 'linked'),
      }),
    ).rejects.toThrow();
  });

  // 【補足】メタデータ作成後に入力ファイルが書き換えられた（ダイジェスト不一致）場合は 'digest' で拒否し、
  // メタデータに未知のキー（source）が含まれる場合も 'unknown' で拒否することを確認する
  // （呼び出し側が任意のパスを渡して読ませるのを防ぐ）。
  it('rejects changed source bytes and unknown import metadata', async () => {
    const source = await input('{}', 'mcp');
    await fs.writeFile(source.file, '{"changed":true}');
    await expect(
      prepareManagedPackageImport(source.file, source.metadata, {
        destination: path.join(temporary, 'output'),
      }),
    ).rejects.toThrow('digest');
    expect(() =>
      parseManagedPackageImportMetadata({
        ...source.metadata,
        source: '/etc/passwd',
      }),
    ).toThrow('unknown');
  });
});

// 【補足】parseManagedMcpRecipe() の単体検証。レシピの形が正しく安全であることを確かめる。
describe('Managed MCP recipe validation', () => {
  // 【補足】`${URL}` のようなプレースホルダーは allowPlaceholders: true（実行環境で値を埋める前の段階）でのみ許可され、
  // 既定（値を埋めた後＝hydration 後）では URL として不正なので拒否されることを確認する。
  it('accepts placeholders only before Runtime hydration', () => {
    expect(
      parseManagedMcpRecipe({ url: '${URL}' }, { allowPlaceholders: true }),
    ).toEqual({ url: '${URL}' });
    expect(() => parseManagedMcpRecipe({ url: '${URL}' })).toThrow();
  });

  // 【補足】不正なトランスポート指定の列挙: command と url の併用、args に数値、file:// スキーム、
  // URL に認証情報、type が配列、ヘッダー値に改行（CRLF ヘッダーインジェクション）、
  // timeout が上限（600,000 ms）超過、未知のキー（executor）。すべて 'Invalid Managed MCP recipe' になる。
  it.each([
    { command: 'node', url: 'https://example.test/mcp' },
    { command: 'node', args: [1] },
    { url: 'file:///etc/passwd' },
    { url: 'https://user:password@example.test/mcp' },
    { url: 'https://example.test/mcp', type: ['sse'] },
    {
      url: 'https://example.test/mcp',
      headers: { X: 'value\r\nInjected: true' },
    },
    { command: 'node', timeout: 600_001 },
    { command: 'node', executor: 'shell' },
  ])('rejects invalid transport input %#', (recipe) => {
    expect(() => parseManagedMcpRecipe(recipe)).toThrow(
      'Invalid Managed MCP recipe',
    );
  });
});

// 【補足】既存（旧来）の拡張機能アーカイブをインポート前に検査（inspectManagedPackageArchive）する場合は、
// 平文の認証ヘッダー値を拒否せず '[redacted]' に伏せ字化して返し（redacted: true）、
// 検査結果のどこにも秘密値が含まれないことを確認する（プレビュー表示で秘密が漏れないように）。
it('redacts literal env/header values when inspecting an existing archive', async () => {
  const root = path.join(temporary, 'legacy');
  await fs.mkdir(root);
  await fs.writeFile(
    path.join(root, 'qwen-extension.json'),
    JSON.stringify({
      name: 'legacy',
      version: '1',
      mcpServers: {
        tools: {
          httpUrl: 'https://mcp.example/mcp',
          headers: { 'X-Auth-Token': 'fixture-private-token' },
        },
      },
    }),
  );
  const archive = path.join(temporary, 'legacy.tar.gz');
  await tar.c({ gzip: true, cwd: root, file: archive }, [
    'qwen-extension.json',
  ]);
  const source = await input(await fs.readFile(archive), 'extension');
  const inspection = await inspectManagedPackageArchive(
    source.file,
    source.metadata,
  );
  expect(inspection.mcpServers[0]).toMatchObject({
    redacted: true,
    recipe: { headers: { 'X-Auth-Token': '[redacted]' } },
  });
  expect(JSON.stringify(inspection)).not.toContain('fixture-private-token');
});
