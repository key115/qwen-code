/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: mcp-server.ts の createNodeReplMcpServer()（`js` / `js_reset` の 2 ツールを
// 公開する MCP サーバー）を、本物の MCP クライアント（@modelcontextprotocol/sdk の Client）から呼び出して
// 検証する結合テスト。ネットワークや標準入出力の代わりに InMemoryTransport（同一プロセス内でつながった
// 送受信ペア）を使うので、MCP のプロトコル層まで含めて実際の利用に近い形で確認できる。
// 内部では実際にカーネル子プロセスが起動される。主な検証点:
// - 公開ツールと入力スキーマ（JSON Schema）、サーバー指示文（instructions）、バージョン
// - 初回呼び出しで Computer Use 用グローバル `cua` を事前ロードし、ドキュメントを 1 度だけ出すこと
// - タイムアウト後の回復、固まったカーネルの置き換え、事前ロード中のタイムアウト
// - ホストが設定したモジュールルートがリセット後も保持されること
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  createNodeReplMcpServer,
  NODE_REPL_INSTRUCTIONS,
  resolveContextFromEnv,
} from './mcp-server.js';

// 【補足】一時ディレクトリを cwd にした MCP サーバーを作り、クライアントと接続して返すヘルパー。
// client.connect と server.connect は互いの応答を待つので、Promise.all で同時に進める
// （片方ずつ await するとハンドシェイクが終わらない）。close() でクライアント切断・サーバー破棄
// （カーネル終了）・一時ディレクトリ削除をまとめて行う。
async function connected(moduleRoots: string[] = []) {
  const tmpRootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-js-mcp-'));
  const { server, dispose } = createNodeReplMcpServer({
    cwd: tmpRootDir,
    homeDir: os.homedir(),
    tmpRootDir,
    readableRoots: [tmpRootDir],
    moduleRoots,
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([
    client.connect(clientTransport),
    server.connect(serverTransport),
  ]);
  return {
    client,
    async close() {
      await client.close();
      dispose();
      fs.rmSync(tmpRootDir, { recursive: true, force: true });
    },
  };
}
function textOf(result: unknown): string {
  const content = (
    result as { content?: Array<{ type: string; text?: string }> }
  ).content;
  return (content ?? [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('');
}

describe('JavaScript MCP server', () => {
  // 【補足】ツール一覧・入力スキーマ（code 必須、timeout_ms の既定値 30000）・アノテーション
  // （destructiveHint: 外部に副作用を起こしうる、openWorldHint: 外部世界とやり取りする）を確認する。
  // MCP クライアント（Qwen Code 等）はこれらを見て承認 UI の要否などを判断するため、契約として固定する。
  // サーバーのバージョンが package.json と一致することも確認する。
  it('exposes only js and js_reset with compact entry instructions', async () => {
    const { client, close } = await connected();
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual(['js', 'js_reset']);
      const js = tools.find((tool) => tool.name === 'js')!;
      expect(Object.keys(js.inputSchema.properties ?? {}).sort()).toEqual([
        'code',
        'timeout_ms',
        'title',
      ]);
      expect(js.inputSchema.required).toEqual(['code']);
      expect(
        (js.inputSchema.properties?.['timeout_ms'] as { default?: number })
          ?.default,
      ).toBe(30000);
      expect(js.description).toContain('global cua');
      expect(js.annotations).toMatchObject({
        destructiveHint: true,
        openWorldHint: true,
      });
      expect(client.getInstructions()).toBe(NODE_REPL_INSTRUCTIONS);
      expect(client.getServerVersion()?.version).toBe(
        JSON.parse(
          fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
        ).version,
      );
    } finally {
      await close();
    }
  });

  // 【補足】手順:
  // 1. 初回の js 呼び出し: cua が事前ロード済みで（typeof cua.getApp が function）、
  //    ランタイムのドキュメント（'Computer Use JavaScript runtime'）が出力に含まれる。
  // 2. 2 回目: 変数 count が引き継がれ（41 → 42）、ドキュメントは繰り返し出さない（コンテキスト節約）。
  // 3. cua.rewriteDocumentation() を呼ぶとドキュメントを再出力する（コンテキスト圧縮後の再提示用）。
  // 4. js_reset 後: 変数は消え（typeof count が undefined）、ドキュメントが再び出る。
  it('preloads cua from an unrelated cwd, emits documentation once, and repeats after reset', async () => {
    const { client, close } = await connected();
    try {
      const first = await client.callTool({
        name: 'js',
        arguments: {
          code: 'var count = 41; nodeRepl.write(typeof cua.getApp);',
        },
      });
      expect(first.isError).not.toBe(true);
      expect(textOf(first)).toContain('Computer Use JavaScript runtime');
      expect(textOf(first)).toContain('function');
      const next = await client.callTool({
        name: 'js',
        arguments: { code: 'nodeRepl.write(++count);' },
      });
      expect(textOf(next)).toContain('42');
      expect(textOf(next)).not.toContain('Computer Use JavaScript runtime');
      const rewritten = await client.callTool({
        name: 'js',
        arguments: { code: 'cua.rewriteDocumentation();' },
      });
      expect(textOf(rewritten)).toContain('Computer Use JavaScript runtime');
      await client.callTool({ name: 'js_reset', arguments: {} });
      const reset = await client.callTool({
        name: 'js',
        arguments: { code: 'nodeRepl.write(typeof count);' },
      });
      expect(textOf(reset)).toContain('Computer Use JavaScript runtime');
      expect(textOf(reset)).toContain('undefined');
    } finally {
      await close();
    }
  });

  // 【補足】永遠に終わらない Promise を await するセルを 100ms でタイムアウトさせる。
  // - 1 回の呼び出しで最終結果（timeout エラー）が返り、「まだ実行中」のような途中状態にならない。
  // - タイムアウトしたセルの続き（count++）が後から実行されない（replay しない）ので count は 0 のまま。
  it('returns a terminal result in one call and recovers from timeout without replay', async () => {
    const { client, close } = await connected();
    try {
      await client.callTool({
        name: 'js',
        arguments: { code: 'var count = 0;' },
      });
      const timeout = await client.callTool({
        name: 'js',
        arguments: {
          code: 'await new Promise(() => {}); count++;',
          timeout_ms: 100,
        },
      });
      expect(timeout.isError).toBe(true);
      expect(textOf(timeout)).toContain('timeout');
      const next = await client.callTool({
        name: 'js',
        arguments: {
          code: 'await new Promise(r => setTimeout(r, 50)); nodeRepl.write(count);',
        },
      });
      expect(next.isError).not.toBe(true);
      expect(textOf(next)).toContain('0');
      expect(textOf(next)).not.toContain('still running');
    } finally {
      await close();
    }
  });

  // 【補足】nodeRepl.signal.waitUntil() で中断シグナルを無視して待ち続ける「固まった」セルの場合、
  // キャンセルしても終わらないのでホストがカーネルごと置き換える。次の呼び出しは新しいカーネルで動き、
  // 新カーネルの初回なのでドキュメントが再度出ることを確認する。
  // カーネル置き換えの猶予時間を含むため、テストのタイムアウトを 15 秒に延ばしている。
  it('replaces a stuck kernel and allows a new call', async () => {
    const { client, close } = await connected();
    try {
      const result = await client.callTool({
        name: 'js',
        arguments: {
          code: 'await nodeRepl.signal.waitUntil(new Promise(() => {}));',
          timeout_ms: 100,
        },
      });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('timeout');
      const next = await client.callTool({
        name: 'js',
        arguments: { code: 'nodeRepl.write("fresh");' },
      });
      expect(next.isError).not.toBe(true);
      expect(textOf(next)).toContain('fresh');
      expect(textOf(next)).toContain('Computer Use JavaScript runtime');
    } finally {
      await close();
    }
  }, 15000);

  // 【補足】初回の cua 事前ロード中にタイムアウトした場合、事前ロードが後から終わっても
  // ユーザーのコード（preloadEffect = true）が遅れて実行されないことを確認する。
  // 手順:
  // 1. 偽の '@qwen-code/cua-sdk/runtime'（runtime.mjs）を作る。読み込まれると entered ファイルを作り、
  //    release ファイルができるまでトップレベル await で待ち続ける。
  // 2. Node のモジュールフック（loader.mjs の resolve）で本物の SDK の代わりに偽物を解決させ、
  //    register.mjs でそのフックを登録する。
  // 3. NODE_OPTIONS に --import=register.mjs を足す。カーネル子プロセスは process.env を引き継いで
  //    起動されるので、子プロセス側でフックが有効になる（カーネルは最初の callTool 時に起動される）。
  // 4. 100ms タイムアウトで js を呼び、entered ができる（事前ロードに入った）のを確認してから結果を待つ。
  // 5. release を作って事前ロードを完了させ、次の呼び出しで preloadEffect が未定義であることを確認する。
  // finally で NODE_OPTIONS を元に戻し、他のテストに影響しないようにする。
  it('does not run user code after a timeout during first-call preloading', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-js-preload-'));
    const entered = path.join(dir, 'entered');
    const release = path.join(dir, 'release');
    const runtime = path.join(dir, 'runtime.mjs');
    const loader = path.join(dir, 'loader.mjs');
    const register = path.join(dir, 'register.mjs');
    fs.writeFileSync(
      runtime,
      `import fs from 'node:fs';
       fs.writeFileSync(${JSON.stringify(entered)}, 'entered');
       while (!fs.existsSync(${JSON.stringify(release)})) {
         await new Promise(resolve => setTimeout(resolve, 5));
       }
       export function createCua() { return { rewriteDocumentation() {} }; }`,
    );
    fs.writeFileSync(
      loader,
      `export function resolve(specifier, context, nextResolve) {
         if (specifier === '@qwen-code/cua-sdk/runtime') {
           return { url: ${JSON.stringify(pathToFileURL(runtime).href)}, shortCircuit: true };
         }
         return nextResolve(specifier, context);
       }`,
    );
    fs.writeFileSync(
      register,
      `import { register } from 'node:module';
       register(${JSON.stringify(pathToFileURL(loader).href)}, import.meta.url);`,
    );
    const { client, close } = await connected();
    const previousOptions = process.env['NODE_OPTIONS'];
    process.env['NODE_OPTIONS'] = [
      previousOptions,
      `--import=${pathToFileURL(register).href}`,
    ]
      .filter(Boolean)
      .join(' ');
    try {
      const pending = client.callTool({
        name: 'js',
        arguments: {
          code: 'globalThis.preloadEffect = true;',
          timeout_ms: 100,
        },
      });
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(entered) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(fs.existsSync(entered)).toBe(true);
      const result = await pending;
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('timeout');
      fs.writeFileSync(release, 'release');
      const next = await client.callTool({
        name: 'js',
        arguments: {
          code: 'nodeRepl.write(typeof globalThis.preloadEffect);',
        },
      });
      expect(next.isError).not.toBe(true);
      expect(textOf(next)).toContain('undefined');
    } finally {
      fs.writeFileSync(release, 'release');
      if (previousOptions === undefined) delete process.env['NODE_OPTIONS'];
      else process.env['NODE_OPTIONS'] = previousOptions;
      await close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】ホスト（サーバー起動時の設定）が指定した node_modules は、js_reset でカーネルを
  // 作り直しても引き続き bare import（`import("host-fixture")`）で解決できることを 2 回繰り返して確認する。
  it('retains host-configured module roots across reset', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-js-module-'));
    const root = path.join(dir, 'node_modules');
    const pkg = path.join(root, 'host-fixture');
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(
      path.join(pkg, 'package.json'),
      JSON.stringify({
        name: 'host-fixture',
        type: 'module',
        exports: './index.js',
      }),
    );
    fs.writeFileSync(path.join(pkg, 'index.js'), 'export const value = 73;');
    const { client, close } = await connected([root]);
    try {
      for (let i = 0; i < 2; i++) {
        const result = await client.callTool({
          name: 'js',
          arguments: {
            code: 'nodeRepl.write((await import("host-fixture")).value);',
          },
        });
        expect(result.isError).not.toBe(true);
        expect(textOf(result)).toContain('73');
        await client.callTool({ name: 'js_reset', arguments: {} });
      }
    } finally {
      await close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】実行時エラーは isError: true とメッセージで返す。timeout_ms が上限（MAX_TIMEOUT_MS）を超えると
  // zod の入力検証で拒否され、これも isError: true になる。
  it('reports runtime errors and rejects invalid timeouts', async () => {
    const { client, close } = await connected();
    try {
      const error = await client.callTool({
        name: 'js',
        arguments: { code: 'throw new Error("fixture failure");' },
      });
      expect(error.isError).toBe(true);
      expect(textOf(error)).toContain('fixture failure');
      const invalid = await client.callTool({
        name: 'js',
        arguments: { code: 'nodeRepl.write(1)', timeout_ms: 600001 },
      });
      expect(invalid.isError).toBe(true);
    } finally {
      await close();
    }
  });
});

describe('resolveContextFromEnv', () => {
  // 【補足】読み取り可能ルートは常に cwd を含み、環境変数 QWEN_NODE_REPL_ROOTS（OS のパス区切り文字
  // path.delimiter: POSIX は ':'、Windows は ';' で連結）の内容が後ろに追加される。
  // 環境変数はプロセス全体で共有されるので、finally で必ず元の値に戻す。
  it('defaults readableRoots to cwd and honours QWEN_NODE_REPL_ROOTS', () => {
    const previous = process.env['QWEN_NODE_REPL_ROOTS'];
    try {
      delete process.env['QWEN_NODE_REPL_ROOTS'];
      expect(resolveContextFromEnv().readableRoots).toEqual([process.cwd()]);

      process.env['QWEN_NODE_REPL_ROOTS'] = ['/a', '/b'].join(path.delimiter);
      expect(resolveContextFromEnv().readableRoots).toEqual([
        process.cwd(),
        '/a',
        '/b',
      ]);
    } finally {
      if (previous === undefined) delete process.env['QWEN_NODE_REPL_ROOTS'];
      else process.env['QWEN_NODE_REPL_ROOTS'] = previous;
    }
  });
});
