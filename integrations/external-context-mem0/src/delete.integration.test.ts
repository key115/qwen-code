/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 削除用 MCP サーバーの結合テスト。ビルド済みの dist/delete-main.js を
// MCP SDK の StdioClientTransport で子プロセスとして起動し（Qwen Code が拡張を起動するのと同じ方式）、
// ローカルの偽 HTTP 記憶サービス（メモリ上の Map でレコードを保持）に対して実際に GET/DELETE させる。
// 確認すること:
//   - 正常な 2 段階削除（context_get → context_forget）で対象 1 件だけが消える
//   - 内容が変わった/他人のレコードは消さない・見せない
//   - 接続切断や応答の遅延があっても、全体の時間予算内に終わり、DELETE を再送しない
//   - リポジトリ外で起動したら、パスや資格情報を漏らさずに起動失敗する
// 前提: 先にパッケージをビルドして dist/delete-main.js が存在すること。

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createServer } from 'node:http';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
// eslint-disable-next-line import/no-internal-modules -- package-owned synthetic protocol fixture
import fixture from '../test/fixtures/synthetic-delete-v1.json' with { type: 'json' };

// 【補足】後片付けは登録の逆順（後に作ったものから）に実行する（クライアント → HTTP サーバー → ディレクトリ）。
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
// 【補足】偽 HTTP サーバーの異常系の動作モード:
//   drop: DELETE を処理した直後に接続を切る / slow-*-body: 応答本文を途中までしか送らない
//   （事前 GET・DELETE・事後 GET のどこで止まるか）/ cumulative-deadline: 各応答を遅延させ、
//   「リクエストごと」ではなく「操作全体」で時間予算が効いているかを確かめる
type Mode =
  | 'normal'
  | 'drop'
  | 'slow-preflight-body'
  | 'slow-delete-body'
  | 'slow-verification-body'
  | 'cumulative-deadline';

const budgetMs = 900;
const preflightMs = 300;
const verificationMs = 450; // 300 < verificationMs < 600 （事前 GET と DELETE の遅延の合計 600ms より短く、1 回分 300ms より長い）

// 【補足】テスト環境一式を用意する: 一時ディレクトリ、偽 HTTP 記憶サービス（4 件のレコード）、
// 設定ファイル、delete-main.js を起動する stdio トランスポート（まだ接続はしない）。
// outside=true なら作業ディレクトリをリポジトリ外（OS の一時ディレクトリ）にして起動させる。
// 偽サーバーは /memories/<id> 以外のパス（一覧取得など）には 500 を返す「罠」を仕込んである。
async function start(mode: Mode = 'normal', outside = false) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'mem0-delete-stdio-')),
  );
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const memories = new Map([
    [
      'record-1',
      {
        id: 'record-1',
        memory: '  exact\n中文 😀 \u202e END  ',
        user_id: 'repository-memory',
      },
    ],
    ['empty', { id: 'empty', memory: '', user_id: 'repository-memory' }],
    [
      'control',
      { id: 'control', memory: 'keep me', user_id: 'repository-memory' },
    ],
    [
      'foreign',
      { id: 'foreign', memory: 'private foreign text', user_id: 'other' },
    ],
  ]);
  const requests: Array<{
    method?: string;
    url?: string;
    authorization?: string;
    body: string;
  }> = [];
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  let deleted = false;
  const http = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    requests.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization,
      body: Buffer.concat(chunks).toString(),
    });
    const match = req.url?.match(/^\/memories\/([^/]+)$/u);
    if (!match) {
      res.writeHead(500);
      res.end('collection trap');
      return;
    }
    const id = decodeURIComponent(match[1]!);
    const respond = () => {
      if (req.method === 'DELETE') {
        memories.delete(id);
        deleted = true;
        if (mode === 'drop') {
          req.socket.destroy();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        if (mode === 'slow-delete-body') {
          res.write('{"message":');
          return;
        }
        res.end(JSON.stringify({ message: 'Memory deleted successfully!' }));
        return;
      }
      if (
        (mode === 'slow-preflight-body' && !deleted) ||
        (mode === 'slow-verification-body' && deleted)
      ) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{');
        return;
      }
      const target = memories.get(id);
      res.writeHead(target ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(target ?? { detail: 'not found' }));
    };
    // Inside the 900 ms budget: the preflight responses leave the verification
    // GET enough time to reach the server, and its 450 ms response lands after
    // the deadline but before any deadline that starts after the preflight
    // read, so a late-starting deadline fails the assertions below. The 450 ms
    // delay must also stay below the 900 ms budget: at or above it, a fresh
    // per-request timeout would abort the verification read too, and the case
    // could no longer tell a cumulative budget from a per-request one.
    //
    // 日本語
    // 900ms の予算の内訳: 事前 GET と DELETE の応答（各 300ms）の後でも事後確認の GET がサーバーに届く時間が残る。
    // その GET の応答（450ms 遅延）は、操作開始から数えた締め切り（900ms）より後、かつ
    // 「事前 GET を読み終えてから数え始めた締め切り」よりは前に届く。そのため締め切りの起点が遅い実装だと
    // 下のアサーションが失敗する。また 450ms は 900ms 未満でなければならない。900ms 以上だと
    // リクエストごとに新しく始まるタイムアウトでも事後 GET が中断されてしまい、このケースで
    // 「操作全体の予算」と「リクエストごとのタイムアウト」を見分けられなくなる。
    if (mode === 'cumulative-deadline')
      timers.push(setTimeout(respond, deleted ? verificationMs : preflightMs));
    else respond();
  });
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(0, '127.0.0.1', resolve);
  });
  cleanups.push(async () => {
    timers.forEach(clearTimeout);
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
  const address = http.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing provider port');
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
      timeoutMs: mode === 'cumulative-deadline' ? budgetMs : 200,
    }),
  );
  const client = new Client({ name: 'stdio-delete-test', version: '1' });
  cleanups.push(() => client.close());
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../dist/delete-main.js', import.meta.url))],
    cwd: outside ? tmpdir() : root,
    env: {
      QWEN_EXTERNAL_CONTEXT_MEM0_DELETE_CONFIG: configPath,
      SYNTHETIC_MEMORY_TOKEN: 'synthetic-token',
    },
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (data: Buffer) => {
    stderr += data.toString();
  });
  const expectedContent = memories.get('record-1')!.memory;
  return {
    client,
    transport,
    requests,
    memories,
    expectedContent,
    stderr: () => stderr,
    root,
  };
}

describe('packaged deletion MCP through real HTTP', () => {
  // 【補足】正常系の一連の流れ:
  //   1. ツール一覧が context_get / context_forget の 2 つ
  //   2. context_get で本文全体を取得
  //   3. 期待本文が違う（'summary'）forget は target_changed で拒否
  //   4. 他ユーザーのレコードは unavailable で本文を返さない
  //   5. 正しい期待本文の forget で deleted
  // HTTP は GET 4 回（get・拒否時の確認・foreign・forget の事前確認）→ DELETE → 事後 GET の順で、
  // 全リクエストが Token 認証かつ本文なし、record-1 だけが消えていることを確認する。
  it('reads full text, refuses changed/foreign targets and deletes exactly one record', async () => {
    const test = await start();
    await test.client.connect(test.transport);
    expect(
      (await test.client.listTools()).tools.map((tool) => tool.name),
    ).toEqual(['context_get', 'context_forget']);
    const read = await test.client.callTool({
      name: 'context_get',
      arguments: { memoryId: 'record-1' },
    });
    expect(read.structuredContent).toMatchObject({
      status: 'found',
      untrusted_deletion_target: { content: test.expectedContent },
    });
    expect(
      (
        await test.client.callTool({
          name: 'context_forget',
          arguments: { memoryId: 'record-1', expectedContent: 'summary' },
        })
      ).structuredContent,
    ).toMatchObject({ status: 'not_deleted', reason: 'target_changed' });
    const foreign = await test.client.callTool({
      name: 'context_get',
      arguments: { memoryId: 'foreign' },
    });
    expect(foreign.structuredContent).toMatchObject({ status: 'unavailable' });
    expect(JSON.stringify(foreign)).not.toContain('private foreign');
    const result = await test.client.callTool({
      name: 'context_forget',
      arguments: {
        memoryId: 'record-1',
        expectedContent: test.expectedContent,
      },
    });
    expect(result.structuredContent).toMatchObject({
      status: 'deleted',
      memoryId: 'record-1',
    });
    expect(test.requests.map((req) => req.method)).toEqual([
      'GET',
      'GET',
      'GET',
      'GET',
      'DELETE',
      'GET',
    ]);
    expect(
      test.requests.every(
        (req) =>
          req.authorization === 'Token synthetic-token' && req.body === '',
      ),
    ).toBe(true);
    expect([...test.memories.keys()]).toEqual(['empty', 'control', 'foreign']);
    expect(test.stderr()).toBe('');
  });

  // 【補足】'.' や '..'、エンコードされた '..'、'/' を含む ID は HTTP を送らずに拒否する。
  // 本文が空のレコードは、事前に context_get しなくても expectedContent '' で削除できる。
  it('deletes an empty record without a preceding get and rejects dot IDs before HTTP', async () => {
    const test = await start();
    await test.client.connect(test.transport);
    for (const memoryId of ['.', '..', '%2e%2e', 'a/b']) {
      expect(
        (
          await test.client.callTool({
            name: 'context_forget',
            arguments: { memoryId, expectedContent: '' },
          })
        ).isError,
      ).toBe(true);
    }
    expect(test.requests).toHaveLength(0);
    expect(
      (
        await test.client.callTool({
          name: 'context_forget',
          arguments: { memoryId: 'empty', expectedContent: '' },
        })
      ).structuredContent,
    ).toMatchObject({ status: 'deleted' });
    expect(test.requests.map((req) => [req.method, req.url])).toEqual(
      ['GET', 'DELETE', 'GET'].map((method) => [method, '/memories/empty']),
    );
  });

  // 【補足】各異常モードで、操作全体が 1.8 秒未満で終わり、DELETE が高々 1 回（再送しない）であることを確認する。
  // 事前 GET で止まった場合だけは DELETE 前なので not_deleted、それ以外は DELETE 送信後なので unknown。
  // cumulative-deadline では、前提となる時間設定の不等式（リクエストごとなら間に合うが、合計では超える）も検証し、
  // 実際に予算付近（850ms 以上）まで待ってから打ち切ったことを確認する。
  it.each([
    'drop',
    'slow-preflight-body',
    'slow-delete-body',
    'slow-verification-body',
    'cumulative-deadline',
  ] as const)(
    'bounds the entire operation without replay: %s',
    async (mode) => {
      const test = await start(mode);
      await test.client.connect(test.transport);
      const startTime = Date.now();
      const result = await test.client.callTool({
        name: 'context_forget',
        arguments: {
          memoryId: 'record-1',
          expectedContent: test.expectedContent,
        },
      });
      expect(Date.now() - startTime).toBeLessThan(1800);
      expect(result.structuredContent).toMatchObject({
        status: mode === 'slow-preflight-body' ? 'not_deleted' : 'unknown',
      });
      expect(
        test.requests.filter((req) => req.method === 'DELETE'),
      ).toHaveLength(mode === 'slow-preflight-body' ? 0 : 1);
      if (mode === 'cumulative-deadline') {
        expect(2 * preflightMs + verificationMs).toBeGreaterThan(budgetMs);
        expect(preflightMs + verificationMs).toBeLessThan(budgetMs);
        expect(Date.now() - startTime).toBeGreaterThanOrEqual(850);
        expect(test.requests.map((req) => req.method)).toEqual([
          'GET',
          'DELETE',
          'GET',
        ]);
      }
      expect(test.stderr()).toBe('');
    },
  );

  // 【補足】リポジトリ外で起動すると MCP 接続が失敗し、stderr には定型メッセージだけが出て
  // ローカルパスやトークンが含まれず、HTTP リクエストも一切送られないことを確認する。
  it('fails startup outside its workspace without leaking local paths or credentials', async () => {
    const test = await start('normal', true);
    await expect(test.client.connect(test.transport)).rejects.toThrow();
    expect(test.stderr()).toContain(
      'deletion server is outside its repository',
    );
    expect(test.stderr()).not.toContain(test.root);
    expect(test.stderr()).not.toContain('synthetic-token');
    expect(test.requests).toHaveLength(0);
  });
});
