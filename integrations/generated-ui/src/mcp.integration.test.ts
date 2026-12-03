/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: ビルド済みの Generated UI MCP サーバー（dist/main.js・dist/bundled-main.js）を
// 実際に子プロセスとして起動し、MCP クライアントから stdio 経由で呼び出す結合テスト（integration test）。
// 単体テスト（contracts.test.ts / check.test.ts）では確かめられない次の点を検証する:
//   - ツール一覧・入力スキーマ・App リソース（HTML）が正しく公開されるか
//   - サーバー側事前チェック（VIEW_ERROR）や入力検証エラー（INVALID_DOCUMENT）が短く安全なメッセージで返るか
//   - ビルド成果物を別ディレクトリへ移したり npm pack したりしても node_modules なしで動くか
// 実行前に `npm run build` で dist/ を作っておく必要がある。モックは使わず、本物のプロセスと通信する。
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  APP_URI,
  BUNDLED_APP_URI,
  CARD_ID,
  MAX_RESULT_BYTES,
  MAX_RESULT_CHARS,
  META_KEY,
  parseToolResult,
  type ShowInput,
} from './contracts.js';

// 【補足】packageRoot はパッケージのルート（src/ の 1 つ上）。fileURLToPath(new URL(...)) は
// ESM で「このファイルからの相対パス」を OS のファイルパスに変換する定石。
// directories / clients は各テストで作った一時ディレクトリと MCP クライアントを記録し、afterEach で後片付けする。
const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const bundle = join(packageRoot, 'dist/main.js');
const directories: string[] = [];
const clients: Client[] = [];
// 【補足】正常に表示できる入力例（作業者数 × 25 を容量として表示する）。多くのテストで共通に使う。
const input: ShowInput = {
  title: 'Capacity estimate',
  summary: 'An illustrative local calculation; adjust inputs to compare.',
  html: '<label>Workers <input id="workers" type="number" value="4"></label><output id="capacity"></output>',
  css: 'label { display: block; }',
  javascript:
    'function update(){ui.text("capacity", String(Number(ui.input("workers").value)*25));} ui.on("workers","input",update); update();',
};

// 【補足】OS の一時ディレクトリ内に作業用ディレクトリを作るヘルパー。サーバーの cwd（作業ディレクトリ）に使い、
// サーバーがワークスペースにファイルを書かないことの確認にも使う。
async function temporary(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'qwen-generated-ui-'));
  directories.push(directory);
  return directory;
}

// 【補足】サーバー（既定は dist/main.js）を Node の子プロセスとして起動し、stdio で接続した MCP クライアントを返す。
// env: {} で環境変数を空にし、資格情報や設定用の環境変数なしで動くことを確かめている。
// process.execPath は現在実行中の node バイナリのパス。
async function connect(cwd: string, path = bundle): Promise<Client> {
  const client = new Client({ name: 'generated-ui-test', version: '1.0.0' });
  clients.push(client);
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path],
      cwd,
      env: {},
      stderr: 'pipe',
    }),
  );
  return client;
}

// 【補足】generated_ui_show ツールを呼ぶヘルパー。どの結果（エラー結果を含む）も、
// サイズ予算（24,000 文字かつ 24,000 UTF-8 バイト）以内であることを毎回確認する。
async function show(client: Client, args: unknown): Promise<CallToolResult> {
  const result = (await client.callTool({
    name: 'generated_ui_show',
    arguments: args as Record<string, unknown>,
  })) as CallToolResult;
  expect(JSON.stringify(result).length).toBeLessThanOrEqual(MAX_RESULT_CHARS);
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(
    MAX_RESULT_BYTES,
  );
  return result;
}

// 【補足】各テスト後に、開いたクライアント（＝子プロセス）をすべて閉じ、一時ディレクトリを削除する。
// splice(0) は配列を空にしつつ中身を取り出す書き方。
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('built generated UI MCP artifact', () => {
  // 【補足】2 種類のエントリーポイントを同じ観点で検証するパラメータ化テスト（$entry はタイトル内の置換）:
  //   - main.js: 手動インストール版拡張（従来の APP_URI。カード状態・copy/download・revises 非対応の説明）
  //   - bundled-main.js: Qwen Code 同梱版（BUNDLED_APP_URI。状態保存・copy/download・revises 対応の説明）
  // ツールの説明文、入力スキーマ（各フィールドの上限）、読み取り専用のアノテーション、
  // App リソース（MIME タイプ、外部接続をすべて禁止する CSP、1 MiB 以内）を確認し、
  // 最後に、もう一方の URI のリソースは読めない（エントリーごとに 1 つだけ公開する）ことを確かめる。
  it.each([
    { entry: 'main.js', appUri: APP_URI },
    { entry: 'bundled-main.js', appUri: BUNDLED_APP_URI },
  ])(
    'advertises the fixed local App resource for $entry',
    async ({ entry, appUri }) => {
      const client = await connect(
        await temporary(),
        join(packageRoot, 'dist', entry),
      );
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(1);
      expect(tools[0]?.description).toContain(
        appUri === APP_URI
          ? 'only for the current activation'
          : 'With a state-capable host and daemon',
      );
      expect(tools[0]?.description).toContain(
        appUri === APP_URI
          ? 'Web Shell performs neither ui.copy nor ui.download'
          : 'In a click handler, ui.copy(text) and ui.download',
      );
      expect(tools[0]?.description).toContain(
        appUri === APP_URI
          ? 'Web Shell ignores revises'
          : 'pass the cardId from its result as revises',
      );
      expect(tools[0]).toMatchObject({
        name: 'generated_ui_show',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            title: { type: 'string', minLength: 1, maxLength: 120 },
            summary: { type: 'string', minLength: 1, maxLength: 2000 },
            html: { type: 'string', minLength: 1, maxLength: 12_000 },
            css: { type: 'string', maxLength: 6000 },
            javascript: { type: 'string', maxLength: 12_000 },
            revises: { type: 'string', pattern: CARD_ID.source },
          },
          required: ['title', 'summary', 'html', 'css', 'javascript'],
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          openWorldHint: false,
        },
        _meta: { ui: { resourceUri: appUri, visibility: ['model'] } },
      });
      const { resources } = await client.listResources();
      expect(resources).toHaveLength(1);
      expect(resources[0]).toMatchObject({
        uri: appUri,
        mimeType: 'text/html;profile=mcp-app',
      });
      const resource = (await client.readResource({ uri: appUri })).contents[0];
      expect(resource).toMatchObject({
        uri: appUri,
        mimeType: 'text/html;profile=mcp-app',
        _meta: {
          ui: {
            csp: {
              connectDomains: [],
              resourceDomains: [],
              frameDomains: [],
              baseUriDomains: [],
            },
          },
        },
      });
      if (!('text' in resource)) throw new Error('Expected an HTML resource.');
      expect(typeof resource.text).toBe('string');
      expect(Buffer.byteLength(resource.text)).toBeLessThanOrEqual(1024 * 1024);
      expect(parseToolResult(await show(client, input))).toMatchObject(input);
      await expect(
        client.readResource({
          uri: appUri === APP_URI ? BUNDLED_APP_URI : APP_URI,
        }),
      ).rejects.toThrow();
    },
  );

  // 【補足】同梱版の配置（bundled-main.js を main.js として、app.html・skills・ライセンス表記と一緒にコピー）を、
  // 空白や中国語を含むパスへ移しても node_modules なしで動くことを確認する。
  // Qwen Code の製品パッケージに組み込まれたときの配置を再現している。
  // THIRD_PARTY_NOTICES.txt に同梱ライブラリのライセンスが含まれていることも検証する。
  it('runs the built-in assets from a relocated directory without node_modules', async () => {
    const output = join(
      await temporary(),
      '安装目录 with spaces',
      'generated-ui',
    );
    await mkdir(output, { recursive: true });
    for (const [source, destination] of [
      ['bundled-main.js', 'main.js'],
      ['app.html', 'app.html'],
      ['skills', 'skills'],
      ['THIRD_PARTY_NOTICES.txt', 'THIRD_PARTY_NOTICES.txt'],
    ]) {
      await cp(join(packageRoot, 'dist', source), join(output, destination), {
        recursive: true,
      });
    }
    const client = await connect(await temporary(), join(output, 'main.js'));
    expect(parseToolResult(await show(client, input))).toMatchObject(input);
    expect(
      (await client.readResource({ uri: BUNDLED_APP_URI })).contents[0],
    ).toHaveProperty('text');
    expect(
      await readFile(join(output, 'skills/generated-ui/SKILL.md'), 'utf8'),
    ).toBe(
      await readFile(join(packageRoot, 'skills/generated-ui/SKILL.md'), 'utf8'),
    );
    const notices = await readFile(
      join(output, 'THIRD_PARTY_NOTICES.txt'),
      'utf8',
    );
    expect(notices).toContain('@modelcontextprotocol/sdk@');
    expect(notices).toContain('quickjs-emscripten-core@');
    expect(notices).toContain('dompurify@3.4.17');
    expect(await readFile(join(output, 'app.html'), 'utf8')).toContain(
      'DOMPurify 3.4.17',
    );
    expect(await readdir(output)).not.toContain('node_modules');
  });

  // 【補足】初期計算が失敗するビュー（未定義の変数 workers）は、表示されずに isError: true で拒否され、
  // エラー内容・位置と「5 フィールドすべてを付けて再度呼ぶように」という指示がモデルに返されることを確認する。
  it('rejects a view whose initial calculation fails and names the error', async () => {
    const client = await connect(await temporary());
    const result = await show(client, {
      ...input,
      javascript: 'ui.text("capacity", String(workers * 25));',
    });
    expect(result).toEqual({
      isError: true,
      content: [
        {
          type: 'text',
          text: "VIEW_ERROR: Script error: ReferenceError: 'workers' is not defined (line 1, column 28). Nothing was displayed. Correct the document and call generated_ui_show again with all five required fields.",
        },
      ],
    });
  });

  // 【補足】カードの改訂（revises）が事前チェックで失敗した場合、エラーメッセージで
  // 「revises は元のカード ID のままにする」ようモデルに指示し、修正後の再呼び出しで改訂が成功することを確認する。
  // モデルが再試行時に revises を落とすと、元カードの置き換えにならず別カードになってしまうため。
  it('names the original card when a revision needs to be retried', async () => {
    const client = await connect(
      await temporary(),
      join(packageRoot, 'dist', 'bundled-main.js'),
    );
    const { cardId } = parseToolResult(await show(client, input));
    expect(cardId).toMatch(CARD_ID);

    const rejected = await show(client, {
      ...input,
      javascript: 'throw new Error("Invalid revision");',
      revises: cardId,
    });
    expect(rejected).toMatchObject({
      isError: true,
      content: [
        {
          type: 'text',
          text: expect.stringContaining(`Keep revises set to "${cardId}".`),
        },
      ],
    });

    const corrected = await show(client, { ...input, revises: cardId });
    expect(parseToolResult(corrected)).toMatchObject({ revises: cardId });
  });

  // 【補足】並行して作った 2 枚のカードが互いに影響しないこと、App リソースやワークスペースを変更しないことを確認する:
  //   1. 2 枚を Promise.all で同時に作り、それぞれの内容・documentId が別であること
  //   2. App リソース（HTML）は呼び出し前と同一で、カード内容を含まないこと（カードごとの差分は結果側にだけ載る）
  //   3. 同じ内容をもう一度作ると documentId は同じ、cardId は別
  //   4. cwd（root）にファイルが作られていないこと
  //   5. ホストへ渡す表示データ（HTML + 結果 + 引数）が 2 MiB 未満に収まること
  //   6. サーバーを再起動しても同じ内容から同じ documentId が作られる（状態を持たない決定的なハッシュ）
  it('keeps concurrent cards independent without mutating the resource or workspace', async () => {
    const root = await temporary();
    const client = await connect(root);
    const before = await client.readResource({ uri: APP_URI });
    const secondInput = {
      ...input,
      title: 'Second independent card',
      html: '<p id="marker">SECOND_DOCUMENT_MARKER</p>',
      javascript: 'ui.text("marker", "second");',
    };
    const [first, second] = await Promise.all([
      show(client, input),
      show(client, secondInput),
    ]);
    expect(first.isError).not.toBe(true);
    expect(second.isError).not.toBe(true);
    expect(parseToolResult(first)).toMatchObject(input);
    expect(parseToolResult(second)).toMatchObject(secondInput);
    expect(parseToolResult(first).documentId).not.toBe(
      parseToolResult(second).documentId,
    );
    expect(await client.readResource({ uri: APP_URI })).toEqual(before);
    const again = parseToolResult(await show(client, input));
    expect(again.documentId).toBe(parseToolResult(first).documentId);
    expect(again.cardId).not.toBe(parseToolResult(first).cardId);
    expect(JSON.stringify(before)).not.toContain('SECOND_DOCUMENT_MARKER');
    expect(await readdir(root)).toEqual([]);
    const resource = before.contents[0];
    if (!('text' in resource)) throw new Error('Expected an HTML resource.');
    const display = {
      type: 'mcp_app',
      html: resource.text,
      toolResult: first,
      toolArguments: input,
      fallbackText: `${input.title}\n${input.summary}`,
    };
    expect(Buffer.byteLength(JSON.stringify(display))).toBeLessThan(
      2 * 1024 * 1024,
    );
    await client.close();
    const restarted = await connect(root);
    expect(parseToolResult(await show(restarted, input)).documentId).toBe(
      parseToolResult(first).documentId,
    );
  });

  // 【補足】生成ソース（HTML/JS）が公開部分（content と structuredContent）に漏れず、_meta にだけ入ること、
  // 中国語や絵文字が往復で壊れないことを確認する。
  it('keeps generated source out of the public summary and round-trips Unicode', async () => {
    const client = await connect(await temporary());
    const candidate = {
      ...input,
      title: '容量模拟 😀',
      summary: '修改输入参数，查看本地估计。',
      html: '<p>PRIVATE_HTML_MARKER 中文 😀</p>',
      javascript: 'const PRIVATE_JAVASCRIPT_MARKER = "中文 😀";',
    };
    const result = await show(client, candidate);
    expect(parseToolResult(result)).toMatchObject(candidate);
    const publicOutput = JSON.stringify({
      content: result.content,
      structuredContent: result.structuredContent,
    });
    expect(publicOutput).toContain(candidate.summary);
    expect(publicOutput).not.toContain('PRIVATE_HTML_MARKER');
    expect(publicOutput).not.toContain('PRIVATE_JAVASCRIPT_MARKER');
    expect(result._meta).toHaveProperty(META_KEY);
  });

  // 【補足】不正・過大な入力（空オブジェクト、空タイトル、型違い、上限超え、バイト数超過、エスケープで膨らむ文字、
  // 巨大な未知キー）は、短い（512 文字未満）エラーで拒否し、部分的なスナップショット（_meta / structuredContent）を返さない。
  // エラーメッセージに攻撃者由来の値（UNTRUSTED_ キー）を反射しないことも確認する。最後に、拒否後も正常に動くことを確かめる。
  it('rejects invalid or oversized candidates with short errors and no partial snapshot', async () => {
    const client = await connect(await temporary());
    const candidates = [
      {},
      { ...input, title: '' },
      { ...input, html: 42 },
      { ...input, css: 'x'.repeat(6001) },
      { ...input, javascript: 'x'.repeat(12_001) },
      { ...input, html: '界'.repeat(8000) },
      { ...input, html: '\u0001'.repeat(8000) },
      { ...input, html: 'h'.repeat(12_000), javascript: 'j'.repeat(12_000) },
      { ...input, ['UNTRUSTED_' + 'x'.repeat(40_000)]: true },
      {
        title: [],
        summary: [],
        html: [],
        css: [],
        javascript: [],
        ['UNTRUSTED_' + 'x'.repeat(40_000)]: true,
      },
    ];
    for (const candidate of candidates) {
      const result = await show(client, candidate);
      expect(result.isError).toBe(true);
      expect(result._meta).toBeUndefined();
      expect(result.structuredContent).toBeUndefined();
      expect(JSON.stringify(result).length).toBeLessThan(512);
      expect(JSON.stringify(result)).toMatch(
        /INVALID_DOCUMENT|Input validation error/,
      );
      expect(JSON.stringify(result)).not.toContain('UNTRUSTED_');
    }
    expect(parseToolResult(await show(client, input))).toMatchObject(input);
  });

  // 【補足】npm pack で実際に配布パッケージを作り、ソースツリーの外で展開して動かす。手順:
  //   1. npm の CLI を探す（npm 経由で実行中なら npm_execpath、Windows では node 同梱の npm-cli.js、それ以外は PATH の npm）
  //   2. npm pack --json でパッケージを作り、含まれるファイル一覧を確認（dist/・マニフェスト・スキルを含み、src/ と node_modules/ を含まない）
  //   3. tar で展開し、展開先の dist/main.js を起動してツール呼び出しとリソース読み取りができることを確認
  //   4. qwen-extension.json が generated_ui_show だけを公開する設定になっていること
  // 第 3 引数 45_000 はこのテストのタイムアウト（ミリ秒）。pack と展開に時間がかかるため延長している。
  it('runs the packed extension outside the source tree without node_modules', async () => {
    const output = await temporary();
    const packageManagerCli = process.env['npm_execpath'];
    const npmCli =
      packageManagerCli && basename(packageManagerCli) === 'npm-cli.js'
        ? packageManagerCli
        : process.platform === 'win32'
          ? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
          : undefined;
    const packed = JSON.parse(
      execFileSync(
        npmCli ? process.execPath : 'npm',
        [
          ...(npmCli ? [npmCli] : []),
          'pack',
          '--ignore-scripts',
          '--pack-destination',
          output,
          '--json',
        ],
        { cwd: packageRoot, encoding: 'utf8', timeout: 30_000 },
      ),
    ) as Array<{ filename: string; files: Array<{ path: string }> }>;
    const files = packed[0].files.map((file) => file.path);
    expect(files).toEqual(
      expect.arrayContaining([
        'dist/main.js',
        'dist/app.html',
        'dist/THIRD_PARTY_NOTICES.txt',
        'qwen-extension.json',
        'skills/generated-ui/SKILL.md',
        'README.md',
      ]),
    );
    expect(
      files.some(
        (file) => file.startsWith('src/') || file.startsWith('node_modules/'),
      ),
    ).toBe(false);
    execFileSync(
      'tar',
      ['-xzf', join(output, packed[0].filename), '-C', output],
      { timeout: 10_000 },
    );
    const root = await temporary();
    const client = await connect(root, join(output, 'package/dist/main.js'));
    expect(parseToolResult(await show(client, input))).toMatchObject(input);
    expect(
      (await client.readResource({ uri: APP_URI })).contents[0],
    ).toHaveProperty('text');
    const manifest = JSON.parse(
      await readFile(join(output, 'package/qwen-extension.json'), 'utf8'),
    );
    expect(manifest.mcpServers['generated-ui'].includeTools).toEqual([
      'generated_ui_show',
    ]);
    expect(await readdir(root)).toEqual([]);
  }, 45_000);
});
