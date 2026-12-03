/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Auto Recall フックの結合テスト。ビルド済みバンドル dist/auto-recall.js を
// 実際に子プロセス（node）として起動し、stdin にフック入力 JSON を流して stdout/stderr/終了コードを検証する。
// ローカルに HTTP サーバー（偽の記憶サービス）や応答しない TCP サーバーを立て、
// 設定ファイル → ダイアレクト → リクエストエンジン → フック出力までを本物の経路で通す。
// 前提: 先にパッケージをビルドして dist/auto-recall.js が存在すること。
// どの失敗ケースでも「終了コード 0・stdout は `{}`・stderr は空」（フェイルオープンかつ静か）であることが要点。

import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import {
  createServer as createTcpServer,
  type AddressInfo,
  type Server,
  type Socket,
} from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

// 【補足】テストごとに作った一時ディレクトリ・サーバー・ソケットを記録し、afterEach で確実に片付ける。
const temporaryDirectories: string[] = [];
const servers: Server[] = [];
const sockets: Socket[] = [];
const hookBundle = new URL('../dist/auto-recall.js', import.meta.url);

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve) => server.close(() => resolve())),
      ),
  );
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('Mem0 Auto Recall local provider', () => {
  // 【補足】壊れた入力（'{'）と、存在しない設定ファイルの 2 パターンで、本物のエントリーポイントが
  // 何も出力せず `{}` を返して正常終了することを確認する。
  it('runs the real entry point and fails open without stderr', async () => {
    await expect(runAutoRecallProcess('{')).resolves.toEqual({
      exitCode: 0,
      signal: null,
      stdout: '{}',
      stderr: '',
    });

    await expect(
      runAutoRecallProcess(
        JSON.stringify({
          hook_event_name: 'UserPromptSubmit',
          submitted_prompt: 'question',
          cwd: process.cwd(),
        }),
        {
          QWEN_EXTERNAL_CONTEXT_MEM0_CONFIG:
            '/missing/administrator/instance.json',
        },
      ),
    ).resolves.toEqual({
      exitCode: 0,
      signal: null,
      stdout: '{}',
      stderr: '',
    });
  }, 20000);

  // 【補足】正常系の端から端まで（end-to-end）の確認。偽 HTTP サーバーが受け取ったリクエストを記録し:
  //   - Authorization ヘッダーがダイアレクト指定（authorization-token）どおり `Token <資格情報>` であること
  //   - パス・本文（クエリ、filters.user_id、limit 5）がダイアレクトどおりであること
  //   - クエリから API_KEY=... が除去され、展開後の prompt が外部に送られていないこと
  //   - stdout が hookSpecificOutput.additionalContext に検索結果を含む JSON であること
  // を検証する。
  it('executes the v3 configuration, dialect, request engine, and Hook envelope', async () => {
    const requests: Array<{
      authorization: string | undefined;
      body: unknown;
      path: string | undefined;
    }> = [];
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      requests.push({
        authorization: request.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown,
        path: request.url,
      });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          results: [
            { id: 'memory-1', memory: 'Use the bounded request engine.' },
          ],
        }),
      );
    });
    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as AddressInfo).port;
    const { directory, env } = await makeRuntime(`http://127.0.0.1:${port}`);

    const result = await runAutoRecallProcess(
      JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        prompt: 'expanded prompt must not leave the process',
        submitted_prompt: 'deployment policy API_KEY=remove-me',
        cwd: directory,
      }),
      env,
    );

    expect(result.exitCode).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.stderr).toBe('');
    expect(requests).toEqual([
      {
        authorization: 'Token runtime-token',
        path: '/v2/memories/search/',
        body: {
          query: 'deployment policy',
          filters: { user_id: 'repository-memory' },
          limit: 5,
        },
      },
    ]);
    expect(JSON.stringify(requests)).not.toContain(
      'expanded prompt must not leave the process',
    );
    expect(JSON.parse(result.stdout)).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: expect.stringContaining(
          'Use the bounded request engine.',
        ),
      },
    });
  }, 10000);

  // 【補足】接続は受け付けるが何も返さない TCP サーバーに https で接続させ、TLS ハンドシェイクが
  // 止まったままでも timeoutMs（1500ms）で打ち切り、5 秒以内に `{}` で正常終了することを確認する。
  it('exits successfully after a provider timeout during a stalled TLS handshake', async () => {
    let connected = false;
    const server = createTcpServer((socket) => {
      connected = true;
      sockets.push(socket);
      socket.on('error', () => undefined);
    });
    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as AddressInfo).port;
    const { directory, env } = await makeRuntime(`https://127.0.0.1:${port}`);

    const startedAt = performance.now();
    const result = await runAutoRecallProcess(
      JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        submitted_prompt: 'deployment policy',
        cwd: directory,
      }),
      env,
    );

    expect(connected).toBe(true);
    expect(result).toEqual({
      exitCode: 0,
      signal: null,
      stdout: '{}',
      stderr: '',
    });
    expect(performance.now() - startedAt).toBeLessThan(5000);
  }, 10000);

  // 【補足】秘密っぽいキーワードを大量に繰り返した入力（正規表現のバックトラックを誘発しやすい「ニアミス」）でも、
  // バンドル版の createAutoRecallQuery が 2 秒以内に終わることを確認する。別プロセスで
  // `node --eval` を実行し、8 秒でタイムアウト（SIGKILL）させるので、無限ループ化してもテストが止まらない。
  it.each(['token', 'api_key', 'password', 'secret'])(
    'bounds repeated %s near misses in the bundle with a process deadline',
    (keyword) => {
      const result = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          `
        import { createAutoRecallQuery } from ${JSON.stringify(hookBundle.href)};
        const startedAt = performance.now();
        const query = createAutoRecallQuery(${JSON.stringify(keyword)}.repeat(Math.floor(4096 / ${keyword.length})), '');
        process.stdout.write(JSON.stringify({ query: query ?? null, elapsedMs: performance.now() - startedAt }));
      `,
        ],
        { encoding: 'utf8', timeout: 8000, killSignal: 'SIGKILL' },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(result.signal).toBeNull();
      const output = JSON.parse(result.stdout) as {
        query: string | null;
        elapsedMs: number;
      };
      expect(output.query).toBeNull();
      expect(output.elapsedMs).toBeLessThan(2000);
      expect(result.stderr).toBe('');
    },
    10000,
  );

  // 【補足】設定ファイル（またはダイアレクト）のパスに FIFO（名前付きパイプ。書き手が現れるまで読み込みが
  // 永久に待たされる特殊ファイル）を置き、読み込みが止まっても時間内に `{}` で正常終了することを確認する。
  // 管理者の設定ミスや悪意あるファイルでフックがハングしないための防御。mkfifo が無い Windows ではスキップ。
  it.skipIf(process.platform === 'win32').each(['instance', 'dialect'])(
    'rejects a stalled %s FIFO and exits successfully',
    async (kind) => {
      const { directory, env } = await makeRuntime(
        'https://memory.example.com',
      );
      const fifo = join(directory, 'blocked.json');
      expect(spawnSync('mkfifo', [fifo]).status).toBe(0);
      if (kind === 'instance') {
        env.QWEN_EXTERNAL_CONTEXT_MEM0_CONFIG = fifo;
      } else {
        const configPath = env.QWEN_EXTERNAL_CONTEXT_MEM0_CONFIG;
        const config = JSON.parse(await readFile(configPath, 'utf8')) as Record<
          string,
          unknown
        >;
        await writeFile(
          configPath,
          JSON.stringify({ ...config, dialectPath: fifo }),
        );
      }

      const startedAt = performance.now();
      const result = await runAutoRecallProcess(
        JSON.stringify({
          hook_event_name: 'UserPromptSubmit',
          submitted_prompt: 'deployment policy',
          cwd: directory,
        }),
        env,
      );

      expect(result).toEqual({
        exitCode: 0,
        signal: null,
        stdout: '{}',
        stderr: '',
      });
      expect(performance.now() - startedAt).toBeLessThan(5000);
    },
    10000,
  );
});

// 【補足】dist/auto-recall.js を子プロセスで起動し、input を stdin に書いて閉じ、終了まで待って
// 終了コード・シグナル・stdout・stderr を返す。親の環境変数から QWEN_EXTERNAL_CONTEXT_MEM0_CONFIG を
// 消してから envOverrides を重ねる（開発者の実設定が混入しないように）。8 秒で強制終了する安全策付き。
async function runAutoRecallProcess(
  input: string,
  envOverrides: NodeJS.ProcessEnv = {},
): Promise<{
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}> {
  const env = { ...process.env };
  delete env['QWEN_EXTERNAL_CONTEXT_MEM0_CONFIG'];
  const child = spawn(process.execPath, [fileURLToPath(hookBundle)], {
    env: { ...env, ...envOverrides, NODE_NO_WARNINGS: '1' },
    killSignal: 'SIGKILL',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 8000,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  child.stdin.end(input);

  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (exitCode, signal) => {
      resolve({ exitCode, signal, stdout, stderr });
    });
  });
}

async function makeTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'qwen-mem0-auto-e2e-'));
  temporaryDirectories.push(directory);
  return directory;
}

// 【補足】一時ディレクトリに合成のダイアレクト（POST /v2/memories/search/、Token 認証）と
// v3 インスタンス設定（repositoryRoot = その一時ディレクトリ）を書き出し、起動用の環境変数を返す。
// origin が http: のときだけ allowInsecureHttp を true にする（ローカル HTTP サーバー用）。
async function makeRuntime(origin: string) {
  const directory = await makeTemporaryDirectory();
  const dialectPath = join(directory, 'dialect.json');
  const configPath = join(directory, 'instance.json');
  await writeFile(
    dialectPath,
    JSON.stringify({
      dialectVersion: 1,
      id: 'synthetic-auto-recall-v1',
      auth: 'authorization-token',
      search: {
        method: 'POST',
        path: '/v2/memories/search/',
        queryLocation: 'json',
        userIdLocation: 'json.filters',
        agentIdLocation: 'omit',
        appIdLocation: 'omit',
        limitField: 'limit',
      },
      response: {
        collection: 'results',
        idField: 'id',
        contentField: 'memory',
        titleField: 'omit',
        uriField: 'omit',
        scoreField: 'omit',
        updatedAtField: 'omit',
      },
    }),
  );
  await writeFile(
    configPath,
    JSON.stringify({
      schemaVersion: 3,
      autoRecall: { repositoryRoot: directory },
      dialectPath,
      endpoint: {
        origin,
        basePath: '',
        allowInsecureHttp: origin.startsWith('http:'),
      },
      credentialEnv: 'SYNTHETIC_MEMORY_TOKEN',
      scope: { userId: 'repository-memory' },
      timeoutMs: 1500,
    }),
  );

  return {
    directory,
    env: {
      QWEN_EXTERNAL_CONTEXT_MEM0_CONFIG: configPath,
      SYNTHETIC_MEMORY_TOKEN: 'runtime-token',
    },
  };
}
