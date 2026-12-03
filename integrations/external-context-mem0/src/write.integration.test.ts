/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Mem0 書き込み用 MCP サーバー（ビルド済みの ../dist/write-main.js）を
// 実際に子プロセスとして起動し、stdio 経由の MCP クライアントからツールを呼んで、ローカルの偽 HTTP サーバーに
// 届いたリクエストまでを端から端まで検証する結合テスト（integration test）。
// 単体テスト（write-request-engine.test.ts など）と違い、設定ファイルの読み込み・環境変数からの資格情報取得・
// MCP の入力スキーマ検証・HTTP 送信が実際につながって動くことを確かめる。
// 事前に `npm run build` で dist/ が生成されている必要がある。
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createServer } from 'node:http';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
// eslint-disable-next-line import/no-internal-modules -- package-owned synthetic protocol fixture
import fixture from '../test/fixtures/synthetic-write-v1.json' with { type: 'json' };

// 【補足】各テストで作った一時ディレクトリ・HTTP サーバー・MCP クライアントの後始末関数を積んでおく配列。
// afterEach で splice(0) により全件取り出して空にし、reverse() で「作った順の逆」（後に作ったものから先）に片付ける。
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

// 【補足】テスト環境一式を組み立てるヘルパー。手順:
//   1. 一時ディレクトリを作る（realpath でシンボリックリンクを解決。macOS の /var → /private/var 対策）
//   2. 偽の Mem0 HTTP サーバーを 127.0.0.1 の空きポート（listen(0)）で起動し、届いたリクエストを requests に記録
//   3. fixture を元にダイアレクト・インスタンス設定ファイルを書き出す（エンドポイントは偽サーバー、HTTP を許可）
//   4. write-main.js を子プロセスとして起動する stdio トランスポートを作る（資格情報は環境変数で渡す）
// mode の意味: stored=正常応答 / drop=リクエスト受信後に接続を切断 / slow-body=本文を途中までしか返さない。
// outside=true なら子プロセスの作業ディレクトリを設定上のリポジトリ外にする（起動拒否の検証用）。
async function start(mode: 'stored' | 'drop' | 'slow-body', outside = false) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'mem0-write-stdio-')),
  );
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const requests: Array<{
    method: string | undefined;
    url: string | undefined;
    authorization: string | undefined;
    body: unknown;
  }> = [];
  const http = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    requests.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization,
      body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown,
    });
    if (mode === 'drop') {
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (mode === 'slow-body') {
      res.write('{"results":');
      return;
    }
    res.end(JSON.stringify({ results: [{ id: 'record-1', event: 'ADD' }] }));
  });
  // 【補足】サーバーの listen 完了を Promise で待つ。Node.js のコールバック API を await できる形に包む定石。
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(0, '127.0.0.1', resolve);
  });
  // 【補足】closeAllConnections() で残っている接続（slow-body で応答途中のもの等）を強制終了してから close する。
  // これがないと close() のコールバックが呼ばれずテストが終わらない。
  cleanups.push(async () => {
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
  const address = http.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing HTTP port');
  const dialectPath = join(root, 'dialect.json');
  const configPath = join(root, 'instance.json');
  await writeFile(dialectPath, JSON.stringify(fixture.dialect));
  await writeFile(
    configPath,
    JSON.stringify({
      ...fixture.instance,
      repositoryRoot: root,
      dialectPath,
      endpoint: {
        origin: `http://127.0.0.1:${address.port}`,
        basePath: '',
        allowInsecureHttp: true,
      },
      // 【補足】タイムアウトを 100ms と短くし、slow-body の場合にすぐ中断させる。
      timeoutMs: 100,
    }),
  );
  const client = new Client({ name: 'stdio-writer-test', version: '1' });
  cleanups.push(() => client.close());
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../dist/write-main.js', import.meta.url))],
    cwd: outside ? tmpdir() : root,
    env: {
      QWEN_EXTERNAL_CONTEXT_MEM0_WRITE_CONFIG: configPath,
      SYNTHETIC_MEMORY_TOKEN: 'synthetic-token',
    },
    stderr: 'pipe',
  });
  // 【補足】子プロセスの標準エラー出力を蓄積し、秘密情報やパスが漏れていないかの検査に使う。
  let stderr = '';
  transport.stderr?.on('data', (data: Buffer) => {
    stderr += data.toString();
  });
  return { client, transport, requests, root, stderr: () => stderr };
}

describe('packaged Mem0 writer stdio to HTTP', () => {
  // 【補足】正常系: ツール一覧が context_remember の 1 つだけであること、空白や改行を含む内容がそのまま 1 回だけ
  // POST されること（認証ヘッダー・user_id 付き）を確認する。続けて、空白だけの内容と、スキーマにない userId で
  // スコープを上書きしようとする呼び出しがエラーになり、HTTP リクエストが増えないことも確認する。
  // （モデルが保存先スコープを勝手に変えられないことの検証）
  it('loads the workspace binding and sends exact content once', async () => {
    const fixture = await start('stored');
    await fixture.client.connect(fixture.transport);
    expect(
      (await fixture.client.listTools()).tools.map((tool) => tool.name),
    ).toEqual(['context_remember']);
    const content = '  literal\n中文 😀 "quote"\t END  ';
    const result = await fixture.client.callTool({
      name: 'context_remember',
      arguments: { content },
    });
    expect(result.structuredContent).toMatchObject({
      status: 'stored',
      memoryId: 'record-1',
    });
    expect(fixture.requests).toEqual([
      {
        method: 'POST',
        url: '/memories',
        authorization: 'Token synthetic-token',
        body: {
          messages: [{ role: 'user', content }],
          infer: false,
          user_id: 'repository-memory',
        },
      },
    ]);
    const rejected = await fixture.client.callTool({
      name: 'context_remember',
      arguments: { content: ' ', userId: 'override' },
    });
    expect(rejected.isError).toBe(true);
    expect(fixture.requests).toHaveLength(1);
    expect(fixture.stderr()).toBe('');
  });

  // 【補足】プロバイダーがリクエストを受け取った後に接続が切れた／本文が途中で止まった場合、保存済みの可能性が
  // あるため結果は unknown（エラー扱い）で、二重保存を避けるため再送しない（リクエスト数が 1 のまま）ことを確認する。
  it.each(['drop', 'slow-body'] as const)(
    'does not retry when the provider has received the write: %s',
    async (mode) => {
      const fixture = await start(mode);
      await fixture.client.connect(fixture.transport);
      const result = await fixture.client.callTool({
        name: 'context_remember',
        arguments: { content: 'may already be stored' },
      });
      expect(result.structuredContent).toMatchObject({ status: 'unknown' });
      expect(result.isError).toBe(true);
      expect(fixture.requests).toHaveLength(1);
    },
  );

  // 【補足】作業ディレクトリが設定されたリポジトリの外なら起動自体を失敗させる。その際のエラーメッセージに
  // 一時ディレクトリのパスや資格情報を含めない（情報漏えい防止）こと、HTTP リクエストを一切送らないことを確認する。
  it('fails startup outside the configured workspace without disclosing paths', async () => {
    const fixture = await start('stored', true);
    await expect(fixture.client.connect(fixture.transport)).rejects.toThrow();
    expect(fixture.stderr()).toContain('writer is outside its repository');
    expect(fixture.stderr()).not.toContain(fixture.root);
    expect(fixture.stderr()).not.toContain('synthetic-token');
    expect(fixture.requests).toHaveLength(0);
  });
});
