/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./workspace-file-write.ts が登録する書き込み系ルート
// （POST /file/write, /file/edit, /file/upload, /workspaces/:workspace/file/delete）の結合テスト。
// createServeApp()（../server.ts）で実アプリを組み立て、supertest（一部は node:http で実ソケット）から
// リクエストを送り、一時ディレクトリ上の実ファイルの結果を確認する。
// 主な検証観点:
//   1. 認可: トークン無しはループバックの信頼済みリスナーだけ許可、未信頼ワークスペースは 403
//   2. 楽観的排他（expectedHash）、create モードの非上書き、シンボリックリンク経由の書き込み防止
//   3. アップロード: Content-Type/サイズ（50MiB）検査、同名時の自動採番 `name (n).ext`、ファイル名の
//      255 バイト上限、ディレクトリ深さ上限、怪しいパターンの拒否、圧縮ボディの拒否
//   4. 同時アップロード数ゲート（MAX_CONCURRENT_UPLOADS = 4）の枠が、切断・パーサー拒否などあらゆる
//      経路で確実に解放されること（リークすると daemon 再起動まで 429 が続くため）
// テスト中の `vi`（vi.waitFor 等）は import していないが、vitest の globals: true 設定
// （packages/cli/vitest.config.ts）によりグローバルとして使える。

import { createHash, randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createServeApp } from '../server.js';
import {
  canonicalizeWorkspace,
  createWorkspaceFileSystemFactory,
  type WorkspaceFileSystemFactory,
} from '../fs/index.js';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import type { ServeOptions } from '../types.js';

const baseOpts: ServeOptions = {
  hostname: '127.0.0.1',
  port: 4180,
  mode: 'http-bridge',
};

interface Harness {
  workspace: string;
  scratch: string;
  events: BridgeEvent[];
  fsFactory: WorkspaceFileSystemFactory;
  app: ReturnType<typeof createServeApp>;
}

// 【補足】テストハーネスの生成: 一時ディレクトリの下にワークスペースを作り、それにバインドした
// WorkspaceFileSystemFactory と createServeApp() のアプリを返す。オプション:
//   - trusted: ワークスペースの信頼状態（既定 true）
//   - token: Bearer トークン（指定すると変更系ルートにトークンが必要になる）
//   - hostname: サーバーのバインド先。ループバック以外にすると「トークン無しの信頼済み
//     ループバック」扱いにならない
//   - generationGuard: ランタイム世代が閉じたことを模擬するガード
//   - workspaceName: ワークスペースのディレクトリ名（特殊な名前のテスト用）
async function makeHarness(opts?: {
  trusted?: boolean;
  token?: string;
  hostname?: string;
  generationGuard?: { assertOpen(): void };
  workspaceName?: string;
}): Promise<Harness> {
  const scratch = await fsp.mkdtemp(
    path.join(
      os.tmpdir(),
      `qwen-write-routes-${randomBytes(4).toString('hex')}-`,
    ),
  );
  const wsDir = path.join(scratch, opts?.workspaceName ?? 'ws');
  await fsp.mkdir(wsDir);
  const workspace = canonicalizeWorkspace(wsDir);
  const events: BridgeEvent[] = [];
  const fsFactory = createWorkspaceFileSystemFactory({
    boundWorkspaces: [workspace],
    trusted: opts?.trusted ?? true,
    emit: (e) => events.push(e),
    ...(opts?.generationGuard ? { generationGuard: opts.generationGuard } : {}),
  });
  const app = createServeApp(
    {
      ...baseOpts,
      workspace,
      token: opts?.token,
      hostname: opts?.hostname ?? baseOpts.hostname,
    },
    undefined,
    { fsFactory, primaryWorkspaceTrusted: opts?.trusted ?? true },
  );
  return { workspace, scratch, events, app, fsFactory };
}

async function teardown(h: Harness): Promise<void> {
  await fsp.rm(h.scratch, { recursive: true, force: true });
}

function loopbackHost(): string {
  return `127.0.0.1:${baseOpts.port}`;
}

function rawHash(data: string | Buffer): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(data).digest('hex')}`;
}

/**
 * Upload `totalBytes` with chunked transfer encoding, i.e. without a
 * Content-Length header. The admission pre-check cannot see the size, so the
 * request reaches the concurrency gate and the raw parser — pinning their
 * order and the pre-handler slot release on parser rejection.
 *
 * 日本語
 * `totalBytes` バイトをチャンク転送エンコーディング（chunked transfer encoding）、つまり
 * Content-Length ヘッダー無しでアップロードする。受付時の事前チェック（admission pre-check）は
 * サイズを知ることができないので、リクエストは同時実行ゲートと raw パーサーまで到達する —
 * これにより両者の順序と、パーサーが拒否したときのハンドラー前（pre-handler）での枠解放を固定する。
 * 【補足】supertest ではチャンク送信を制御しにくいため、アプリを実ポートで listen させ、node:http で
 * 4MiB ずつ書き込む。書き込みバッファが一杯（write() が false）なら 'drain' を待つ（背圧制御）。
 * 戻り値は HTTP ステータスと応答ボディ文字列。
 */
async function sendChunkedUpload(
  app: ReturnType<typeof createServeApp>,
  targetPath: string,
  totalBytes: number,
): Promise<{ status: number; body: string }> {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    return await new Promise<{ status: number; body: string }>(
      (resolvePromise) => {
        let settled = false;
        const settle = (status: number, body: string) => {
          if (!settled) {
            settled = true;
            resolvePromise({ status, body });
          }
        };
        const req = http.request(
          {
            host: '127.0.0.1',
            port,
            method: 'POST',
            path: `/file/upload?path=${encodeURIComponent(targetPath)}`,
            headers: {
              Host: loopbackHost(),
              Authorization: 'Bearer secret',
              'Content-Type': 'application/octet-stream',
              'Transfer-Encoding': 'chunked',
            },
          },
          (res) => {
            let body = '';
            res.on('data', (chunk) => (body += String(chunk)));
            res.on('end', () => settle(res.statusCode ?? 0, body));
            // The server rejects before draining the body; the socket can
            // be cut before the response stream reports `end`.
            // （サーバーはボディを読み切る前に拒否するので、応答ストリームが `end` を報告する前に
            // ソケットが切られることがある。そのため 'close' でも決着させる。）
            res.on('close', () => settle(res.statusCode ?? 0, body));
          },
        );
        // The server may destroy the connection mid-body once it rejects.
        // Settle even when the socket dies before any response: otherwise
        // the promise never resolves and the test hangs into the suite
        // timeout instead of failing fast on the status assertion.
        // （サーバーは拒否した後、ボディ送信の途中で接続を破棄することがある。応答が来る前にソケットが
        // 死んだ場合でも決着させる: そうしないと Promise が永遠に解決せず、ステータスのアサーションで
        // 即座に失敗する代わりに、スイートのタイムアウトまでテストがハングしてしまう。）
        req.on('error', () => settle(0, ''));
        const chunk = Buffer.alloc(4 * 1024 * 1024, 1);
        let remaining = totalBytes;
        const writeNext = (): void => {
          while (remaining > 0) {
            const size = Math.min(chunk.length, remaining);
            remaining -= size;
            const ok = req.write(
              size === chunk.length ? chunk : chunk.subarray(0, size),
            );
            if (!ok) {
              req.once('drain', writeNext);
              return;
            }
          }
          req.end();
        };
        writeNext();
      },
    );
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// 【補足】POST /file/write（テキストファイルの新規作成 create / 置換 replace）の検証。
// 既定のハーネスはトークン 'secret' 付き。
describe('POST /file/write', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness({ token: 'secret' });
  });
  afterEach(async () => teardown(h));

  // 【補足】トークン未設定でループバック（127.0.0.1）にバインドした信頼済みプライマリリスナーなら、
  // トークン無しでも書き込める（ローカル開発用の利便性）。
  it('writes through the trusted-loopback primary listener without a token', async () => {
    await teardown(h);
    h = await makeHarness();
    const res = await request(h.app)
      .post('/file/write')
      .set('Host', loopbackHost())
      .send({ path: 'a.txt', content: 'x', mode: 'create' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      kind: 'file_write',
      path: 'a.txt',
      created: true,
      hash: rawHash('x'),
    });
    expect(await fsp.readFile(path.join(h.workspace, 'a.txt'), 'utf8')).toBe(
      'x',
    );
  });

  // 【補足】ループバック以外（192.0.2.1 はドキュメント用 IP）にバインドしてトークンも無い構成では、
  // 書き込み前に 401 token_required で拒否し、ファイルが作られないこと。
  it('denies a non-trusted tokenless embed before writing', async () => {
    await teardown(h);
    h = await makeHarness({ hostname: '192.0.2.1' });
    const res = await request(h.app)
      .post('/file/write')
      .send({ path: 'denied.txt', content: 'x', mode: 'create' });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('token_required');
    await expect(
      fsp.stat(path.join(h.workspace, 'denied.txt')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('creates a text file with no-store headers', async () => {
    const res = await request(h.app)
      .post('/file/write')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({ path: 'a.txt', content: 'hello\n', mode: 'create' });
    expect(res.status).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.body).toMatchObject({
      kind: 'file_write',
      path: 'a.txt',
      mode: 'create',
      created: true,
      sizeBytes: 6,
      hash: rawHash('hello\n'),
      matchedIgnore: null,
    });
    expect(await fsp.readFile(path.join(h.workspace, 'a.txt'), 'utf-8')).toBe(
      'hello\n',
    );
  });

  // 【補足】書き込み境界でランタイム世代が閉じていた（workspace_generation_closed）場合、
  // 再試行可能な 503 + Retry-After: 1（workspace_runtime_unavailable）に変換されること。
  it('maps a generation closed at the write boundary to retryable unavailable', async () => {
    await teardown(h);
    h = await makeHarness({
      token: 'secret',
      generationGuard: {
        assertOpen() {
          throw Object.assign(new Error('closed'), {
            code: 'workspace_generation_closed',
          });
        },
      },
    });

    const res = await request(h.app)
      .post('/file/write')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({ path: 'a.txt', content: 'hello', mode: 'create' });

    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('1');
    expect(res.body.code).toBe('workspace_runtime_unavailable');
  });

  it('does not overwrite existing files in create mode', async () => {
    await fsp.writeFile(path.join(h.workspace, 'a.txt'), 'old');
    const res = await request(h.app)
      .post('/file/write')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({ path: 'a.txt', content: 'new', mode: 'create' });
    expect(res.status).toBe(409);
    expect(res.body.errorKind).toBe('file_already_exists');
    expect(await fsp.readFile(path.join(h.workspace, 'a.txt'), 'utf-8')).toBe(
      'old',
    );
  });

  // 【補足】replace モードは楽観的排他制御: クライアントが読んだときのハッシュ（expectedHash）と
  // 現在の内容のハッシュが一致するときだけ置換し、不一致なら 409 hash_mismatch（他者の変更を潰さない）。
  it('replaces only when expectedHash matches', async () => {
    const target = path.join(h.workspace, 'r.txt');
    await fsp.writeFile(target, 'old');
    const stale = await request(h.app)
      .post('/file/write')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({
        path: 'r.txt',
        content: 'new',
        mode: 'replace',
        expectedHash: rawHash('stale'),
      });
    expect(stale.status).toBe(409);
    expect(stale.body.errorKind).toBe('hash_mismatch');

    const ok = await request(h.app)
      .post('/file/write')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({
        path: 'r.txt',
        content: 'new',
        mode: 'replace',
        expectedHash: rawHash('old'),
      });
    expect(ok.status).toBe(200);
    expect(ok.body.hash).toBe(rawHash('new'));
    expect(await fsp.readFile(target, 'utf-8')).toBe('new');
  });

  // 【補足】create モードでは、パスがシンボリックリンクなら（リンク先の有無にかかわらず）
  // symlink_escape で拒否し、リンク自体もリンク先も変更しないこと。
  it.each([false, true])(
    'refuses create through a symlink when its target exists=%s',
    async (targetExists) => {
      const target = path.join(h.workspace, 'fresh.txt');
      const alias = path.join(h.workspace, 'alias.txt');
      if (targetExists) await fsp.writeFile(target, 'keep');
      await fsp.symlink('fresh.txt', alias, 'file');
      const result = await request(h.app)
        .post('/file/write')
        .set('Host', loopbackHost())
        .set('Authorization', 'Bearer secret')
        .send({ path: 'alias.txt', content: '', mode: 'create' });
      expect(result.status).toBe(400);
      expect(result.body.errorKind).toBe('symlink_escape');
      expect((await fsp.lstat(alias)).isSymbolicLink()).toBe(true);
      expect(await fsp.readlink(alias)).toBe('fresh.txt');
      if (targetExists) expect(await fsp.readFile(target, 'utf8')).toBe('keep');
      else
        await expect(fsp.stat(target)).rejects.toMatchObject({
          code: 'ENOENT',
        });
    },
  );

  // 【補足】一方 replace モードでは、ワークスペース内を指す既存のシンボリックリンクを解決して
  // リンク先（original.txt）を更新し、レスポンスの path も解決後のパスになる。リンクは残る。
  it('retains replace-mode resolution through an existing in-workspace symlink', async () => {
    const target = path.join(h.workspace, 'original.txt');
    const alias = path.join(h.workspace, 'alias.txt');
    await fsp.writeFile(target, 'old');
    await fsp.symlink('original.txt', alias, 'file');
    const result = await request(h.app)
      .post('/file/write')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({
        path: 'alias.txt',
        content: 'new',
        mode: 'replace',
        expectedHash: rawHash('old'),
      });
    expect(result.status).toBe(200);
    expect(result.body.path).toBe('original.txt');
    expect(await fsp.readFile(target, 'utf8')).toBe('new');
    expect((await fsp.lstat(alias)).isSymbolicLink()).toBe(true);
  });

  // 【補足】ファイル名として不正な生のパス（ルート自身・末尾スラッシュ・NUL 文字・怪しいドット列）を
  // 400 で拒否し、ディレクトリなども作らないこと。%j は値を JSON 形式でテスト名に埋め込む書式。
  it.each(['.', 'folder/', 'name\0', 'bad.../file.txt'])(
    'rejects raw invalid create path %j',
    async (input) => {
      const result = await request(h.app)
        .post('/file/write')
        .set('Host', loopbackHost())
        .set('Authorization', 'Bearer secret')
        .send({ path: input, content: '', mode: 'create' });
      expect(result.status).toBe(400);
      await expect(
        fsp.stat(path.join(h.workspace, 'folder')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  // 【補足】replace モードなのに expectedHash が無いボディは不正として 400 parse_error。
  it('returns parse_error for malformed bodies', async () => {
    const res = await request(h.app)
      .post('/file/write')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({ path: 'a.txt', content: 'x', mode: 'replace' });
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('parse_error');
  });

  // 【補足】X-Qwen-Client-Id ヘッダーで未登録のクライアント ID を名乗った場合は 400 invalid_client_id
  // （監査イベントの発信元を偽れないようにするため【推測】）。
  it('rejects unknown supplied client ids', async () => {
    const res = await request(h.app)
      .post('/file/write')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .set('X-Qwen-Client-Id', 'unknown-client')
      .send({ path: 'a.txt', content: 'x', mode: 'create' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_client_id');
  });

  it('rejects untrusted workspace writes', async () => {
    await teardown(h);
    h = await makeHarness({ trusted: false, token: 'secret' });
    const res = await request(h.app)
      .post('/file/write')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({ path: 'a.txt', content: 'x', mode: 'create' });
    expect(res.status).toBe(403);
    expect(res.body.errorKind).toBe('untrusted_workspace');
  });
});

// 【補足】POST /file/edit（oldText を newText に 1 箇所置換する編集）の検証。expectedHash 必須。
// oldText が見つからない／複数一致する場合は 422 の型付きエラー、ワークスペース外を指す
// シンボリックリンクは解決後に symlink_escape で拒否し、外部ファイルを変更しない。
describe('POST /file/edit', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness({ token: 'secret' });
  });
  afterEach(async () => teardown(h));

  it('applies one edit and returns a new hash', async () => {
    const target = path.join(h.workspace, 'config.txt');
    await fsp.writeFile(target, 'foo=1\nbar=2\n');
    const res = await request(h.app)
      .post('/file/edit')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({
        path: 'config.txt',
        oldText: 'foo=1',
        newText: 'foo=42',
        expectedHash: rawHash('foo=1\nbar=2\n'),
      });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      kind: 'file_edit',
      path: 'config.txt',
      replacements: 1,
      hash: rawHash('foo=42\nbar=2\n'),
    });
    expect(await fsp.readFile(target, 'utf-8')).toBe('foo=42\nbar=2\n');
  });

  it('returns typed errors for absent and ambiguous oldText', async () => {
    await fsp.writeFile(path.join(h.workspace, 'x.txt'), 'x\nx\n');
    const missing = await request(h.app)
      .post('/file/edit')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({
        path: 'x.txt',
        oldText: 'y',
        newText: 'z',
        expectedHash: rawHash('x\nx\n'),
      });
    expect(missing.status).toBe(422);
    expect(missing.body.errorKind).toBe('text_not_found');

    const ambiguous = await request(h.app)
      .post('/file/edit')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({
        path: 'x.txt',
        oldText: 'x',
        newText: 'z',
        expectedHash: rawHash('x\nx\n'),
      });
    expect(ambiguous.status).toBe(422);
    expect(ambiguous.body.errorKind).toBe('ambiguous_text_match');
  });

  it('rejects symlink targets after resolve', async () => {
    const outside = path.join(h.scratch, 'outside.txt');
    await fsp.writeFile(outside, 'foo=1\n');
    await fsp.symlink(outside, path.join(h.workspace, 'link.txt'), 'file');
    const res = await request(h.app)
      .post('/file/edit')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({
        path: 'link.txt',
        oldText: 'foo=1',
        newText: 'foo=2',
        expectedHash: rawHash('foo=1\n'),
      });
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('symlink_escape');
    expect(await fsp.readFile(outside, 'utf-8')).toBe('foo=1\n');
  });
});

// 【補足】POST /file/upload（バイナリアップロード、本文は application/octet-stream、パスはクエリ）の検証。
// 同名ファイルがあれば上書きせずに `name (n).ext` へ自動採番する点、サイズ・名前・パスの各種上限、
// 受付（admission）→ 同時実行ゲート → ボディのバッファリング、という処理順序を確認する。
describe('POST /file/upload', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness({ token: 'secret' });
  });
  afterEach(async () => teardown(h));

  // 【補足】認証・Content-Type 設定済みのアップロード要求を作るヘルパー（.send() で本文を付けて送る）。
  const upload = (pathParam: string) =>
    request(h.app)
      .post('/file/upload')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'application/octet-stream')
      .query({ path: pathParam });

  it('writes bytes atomically and returns the confirmed path, size, hash', async () => {
    const data = randomBytes(256);
    const res = await upload('blob.bin').send(data);
    expect(res.status).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.body).toMatchObject({
      kind: 'file_upload',
      path: 'blob.bin',
      sizeBytes: data.length,
      hash: rawHash(data),
    });
    expect(res.body).not.toHaveProperty('renamed');
    expect(await fsp.readFile(path.join(h.workspace, 'blob.bin'))).toEqual(
      data,
    );
  });

  it('accepts a zero-byte octet-stream upload', async () => {
    const res = await upload('empty.bin').send(Buffer.alloc(0));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      kind: 'file_upload',
      path: 'empty.bin',
      sizeBytes: 0,
      hash: rawHash(Buffer.alloc(0)),
    });
    // The empty file must actually materialize on disk.
    // （空ファイルが実際にディスク上に作られていなければならない。）
    await expect(
      fsp.readFile(path.join(h.workspace, 'empty.bin')),
    ).resolves.toEqual(Buffer.alloc(0));
  });

  it('rejects a wrong Content-Type with 415 before buffering', async () => {
    const res = await request(h.app)
      .post('/file/upload')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'text/plain')
      .query({ path: 'a.txt' })
      .send('not binary');
    expect(res.status).toBe(415);
    expect(res.body).toMatchObject({
      errorKind: 'unsupported_media_type',
      status: 415,
    });
  });

  it('rejects a missing Content-Type with the same 415 envelope', async () => {
    const res = await request(h.app)
      .post('/file/upload')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .query({ path: 'a.txt' })
      .send(Buffer.from('not binary'));
    expect(res.status).toBe(415);
    expect(res.body).toMatchObject({
      errorKind: 'unsupported_media_type',
      status: 415,
    });
  });

  it('rejects a missing path with parse_error', async () => {
    const res = await request(h.app)
      .post('/file/upload')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('x'));
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('parse_error');
  });

  it('rejects an oversized declared Content-Length with the upload 413 envelope', async () => {
    // Declare a Content-Length above the cap while sending a tiny body. The
    // admission gate rejects on the header alone, before buffering, so no
    // 50 MiB transfer (and no client EPIPE) is needed to exercise the path.
    // （上限を超える Content-Length を宣言しつつ、本文はごく小さく送る。受付ゲートはバッファリング前に
    // ヘッダーだけで拒否するので、この経路を通すのに 50 MiB の転送（やクライアント側の EPIPE）は不要。）
    const res = await request(h.app)
      .post('/file/upload')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'application/octet-stream')
      .set('Content-Length', String(50 * 1024 * 1024 + 1))
      .query({ path: 'big.bin' })
      .send(Buffer.from('x'));
    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({
      errorKind: 'file_too_large',
      status: 413,
      maxBytes: 50 * 1024 * 1024,
    });
    // 【補足】エラーメッセージに別の上限値（'10 MB'）が混入していないこと【推測: 旧上限の文言の名残の検出】。
    expect(res.body.error).not.toContain('10 MB');
    await expect(
      fsp.stat(path.join(h.workspace, 'big.bin')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】ドットファイルは名前全体を語幹として扱い、`.env` → `.env (1)` と採番する
  // （`(1).env` のように拡張子扱いしない）。元ファイルは変更されない。
  it('numbers dotfiles as whole names (.env -> .env (1))', async () => {
    await fsp.writeFile(path.join(h.workspace, '.env'), 'orig');
    const res = await upload('.env').send(Buffer.from('new'));
    expect(res.status).toBe(201);
    expect(res.body.path).toBe('.env (1)');
    expect(await fsp.readFile(path.join(h.workspace, '.env'), 'utf-8')).toBe(
      'orig',
    );
  });

  it('auto-numbers when the requested name is occupied by a file', async () => {
    await fsp.writeFile(path.join(h.workspace, 'report.pdf'), 'orig');
    const res = await upload('report.pdf').send(Buffer.from('new'));
    expect(res.status).toBe(201);
    expect(res.body.path).toBe('report (1).pdf');
    expect(
      await fsp.readFile(path.join(h.workspace, 'report.pdf'), 'utf-8'),
    ).toBe('orig');
    expect(
      await fsp.readFile(path.join(h.workspace, 'report (1).pdf'), 'utf-8'),
    ).toBe('new');
  });

  it('auto-numbers past several taken candidates', async () => {
    await fsp.writeFile(path.join(h.workspace, 'a.txt'), '0');
    await fsp.writeFile(path.join(h.workspace, 'a (1).txt'), '1');
    const res = await upload('a.txt').send(Buffer.from('2'));
    expect(res.status).toBe(201);
    expect(res.body.path).toBe('a (2).txt');
  });

  it('lands concurrent same-name uploads on distinct candidates', async () => {
    const [first, second] = await Promise.all([
      upload('race.bin').send(Buffer.from('one')),
      upload('race.bin').send(Buffer.from('two')),
    ]);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    // The no-clobber create guarantees the two uploads never share a path.
    // （既存を上書きしない（no-clobber）作成により、2 つのアップロードが同じパスになることは無い。）
    expect(first.body.path).not.toBe(second.body.path);
    expect(new Set([first.body.path, second.body.path])).toEqual(
      new Set(['race.bin', 'race (1).bin']),
    );
    // Each response path holds exactly one of the two bodies — a
    // misrouted write (same bytes twice, or an empty file) fails here.
    // （各レスポンスのパスには 2 つの本文のどちらか一方がちょうど入っている — 書き込み先の取り違え
    // （同じ内容が 2 回、または空ファイル）があればここで失敗する。）
    const contents = new Set(
      await Promise.all(
        [first.body.path, second.body.path].map((p) =>
          fsp.readFile(path.join(h.workspace, p), 'utf-8'),
        ),
      ),
    );
    expect(contents).toEqual(new Set(['one', 'two']));
  });

  it('numbers a name occupied by a directory', async () => {
    await fsp.mkdir(path.join(h.workspace, 'data'));
    const res = await upload('data').send(Buffer.from('x'));
    expect(res.status).toBe(201);
    expect(res.body.path).toBe('data (1)');
  });

  // 【補足】要求名がシンボリックリンク（ワークスペース内を指すもの・リンク先が無いもの）でも、
  // リンク経由で書き込まず「使用中の名前」として採番して別名で作成する。
  it('numbers instead of writing through an in-workspace symlink', async () => {
    await fsp.writeFile(path.join(h.workspace, 'real.bin'), 'orig');
    await fsp.symlink(
      path.join(h.workspace, 'real.bin'),
      path.join(h.workspace, 'link.bin'),
    );
    const res = await upload('link.bin').send(Buffer.from('new'));
    expect(res.status).toBe(201);
    expect(res.body.path).toBe('link (1).bin');
    // The symlink target is untouched and no file was written through it.
    // （リンク先は変更されておらず、リンク経由で書き込まれたファイルも無い。）
    expect(
      await fsp.readFile(path.join(h.workspace, 'real.bin'), 'utf-8'),
    ).toBe('orig');
  });

  it('numbers instead of materializing a symlink whose target is absent', async () => {
    await fsp.symlink(
      path.join(h.workspace, 'fresh.bin'),
      path.join(h.workspace, 'link.bin'),
    );
    const res = await upload('link.bin').send(Buffer.from('new'));
    expect(res.status).toBe(201);
    expect(res.body.path).toBe('link (1).bin');
    // The dangling symlink is untouched and its target was not created.
    // （リンク切れのシンボリックリンクはそのままで、そのリンク先も作成されていない。）
    expect(await fsp.readlink(path.join(h.workspace, 'link.bin'))).toBe(
      path.join(h.workspace, 'fresh.bin'),
    );
    await expect(
      fsp.stat(path.join(h.workspace, 'fresh.bin')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】ただしワークスペース「外」を指すシンボリックリンクは採番で回避せず、境界違反として拒否する。
  it('rejects an escaping symlink at the boundary', async () => {
    const outside = path.join(h.scratch, 'outside.bin');
    await fsp.writeFile(outside, 'external');
    await fsp.symlink(outside, path.join(h.workspace, 'evil.bin'));
    const res = await upload('evil.bin').send(Buffer.from('x'));
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('symlink_escape');
    expect(await fsp.readFile(outside, 'utf-8')).toBe('external');
  });

  it('creates a missing parent directory and uploads into it', async () => {
    const res = await upload('no/such/dir/a.txt').send(Buffer.from('x'));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      kind: 'file_upload',
      path: 'no/such/dir/a.txt',
    });
    expect(
      await fsp.readFile(path.join(h.workspace, 'no/such/dir/a.txt'), 'utf8'),
    ).toBe('x');
  });

  it('rejects a directory path deeper than the creation cap', async () => {
    // 65 components exceeds MAX_UPLOAD_DIR_DEPTH; the request must fail
    // before any directory tree is materialized.
    // （65 階層は MAX_UPLOAD_DIR_DEPTH（64）を超える。リクエストはディレクトリツリーを 1 つも作る前に
    // 失敗しなければならない。）
    const deep = `${Array.from({ length: 65 }, (_, i) => `d${i}`).join('/')}/f.txt`;
    const res = await upload(deep).send(Buffer.from('x'));
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('parse_error');
    expect(res.body.error).toContain('64 components');
    await expect(fsp.stat(path.join(h.workspace, 'd0'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('rejects a non-directory parent before buffering', async () => {
    await fsp.writeFile(path.join(h.workspace, 'file.txt'), 'x');
    const res = await upload('file.txt/a.txt').send(Buffer.from('y'));
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('parse_error');
    expect(
      await fsp.readFile(path.join(h.workspace, 'file.txt'), 'utf-8'),
    ).toBe('x');
  });

  it('rejects a ../ boundary escape before buffering', async () => {
    const res = await upload('../escape.txt').send(Buffer.from('x'));
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('path_outside_workspace');
    await expect(
      fsp.stat(path.join(h.scratch, 'escape.txt')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['report.', 'report ', 'CON.txt'])(
    'rejects the suspicious basename %s before buffering',
    async (name) => {
      // `docs/` does not exist: rejection must come from the basename
      // pre-check, before parent resolution, gate slots, and body buffering.
      // Both branches answer with the same parse_error envelope, so only the
      // admission-specific message pins which check rejected.
      // （`docs/` は存在しない: 拒否は、親ディレクトリの解決・ゲート枠・本文バッファリングより前の、
      // ベース名（basename）の事前チェックから来なければならない。どちらの分岐も同じ parse_error の
      // 封筒で応答するので、どのチェックが拒否したかは受付専用のメッセージ（suspicious pattern）で固定する。）
      // 【補足】'report.'（末尾ドット）・'report '（末尾空白）・'CON.txt'（Windows の予約デバイス名）は
      // OS によって意図と異なるファイルを指しうる「怪しい」名前。
      const res = await upload(`docs/${name}`).send(Buffer.from('x'));
      expect(res.status).toBe(400);
      expect(res.body.errorKind).toBe('parse_error');
      expect(res.body.error).toContain('suspicious pattern');
      await expect(
        fsp.stat(path.join(h.workspace, name)),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  it('rejects a symlinked parent that escapes the workspace', async () => {
    const outsideDir = path.join(h.scratch, 'outside-dir');
    await fsp.mkdir(outsideDir);
    await fsp.symlink(outsideDir, path.join(h.workspace, 'escape-dir'), 'dir');
    const res = await upload('escape-dir/a.txt').send(Buffer.from('x'));
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('symlink_escape');
    await expect(
      fsp.stat(path.join(outsideDir, 'a.txt')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('preserves a generation-closed error from the parent stat', async () => {
    // Throw from an instrumented stat (same Proxy technique as the
    // disconnect test) so the pin is stage-aware: it fails if the error no
    // longer originates at the admission parent stat.
    // （計装した stat から例外を投げる（切断テストと同じ Proxy の手法）ことで、段階を意識した固定にする:
    // エラーが受付時の親ディレクトリ stat から発生しなくなったら、このテストは失敗する。）
    // 【補足】本物のファクトリが返すファイルシステムを Proxy で包み、stat だけを差し替え、他の
    // メソッドは本物に bind して委譲している。期待は 503 + Retry-After: 1。
    const realFactory = createWorkspaceFileSystemFactory({
      boundWorkspaces: [h.workspace],
      trusted: true,
      emit: () => {},
    });
    const statFactory = {
      assertCanWrite: () => {},
      forRequest: (ctx: { originatorClientId?: string; route: string }) => {
        const realFs = realFactory.forRequest(ctx);
        return new Proxy(realFs, {
          get(target, prop, receiver) {
            if (prop === 'stat') {
              return (_resolved: Parameters<typeof realFs.stat>[0]) => {
                throw Object.assign(new Error('closed'), {
                  code: 'workspace_generation_closed',
                });
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      },
    };
    const app = createServeApp(
      { ...baseOpts, workspace: h.workspace, token: 'secret' },
      undefined,
      { fsFactory: statFactory as never },
    );
    const res = await request(app)
      .post('/file/upload')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'application/octet-stream')
      .query({ path: 'a.txt' })
      .send(Buffer.from('x'));
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('1');
    expect(res.body.code).toBe('workspace_runtime_unavailable');
  });

  it('uploads into an existing subdirectory', async () => {
    await fsp.mkdir(path.join(h.workspace, 'sub'));
    // A literal forward-slash path: browsers always send POSIX separators;
    // path.join would emit a backslash on the Windows gate.
    // （スラッシュ区切りのリテラルパスを使う: ブラウザは常に POSIX 区切りで送る。path.join だと
    // Windows の CI ゲートではバックスラッシュになってしまう。）
    const res = await upload('sub/file.txt').send(Buffer.from('hi'));
    expect(res.status).toBe(201);
    expect(res.body.path).toBe('sub/file.txt');
    expect(
      await fsp.readFile(path.join(h.workspace, 'sub', 'file.txt'), 'utf-8'),
    ).toBe('hi');
  });

  it('uploads into a workspace whose root path trips the suspicious-pattern check', async () => {
    // A canonical workspace root containing a trailing-dot segment is legal
    // on POSIX but matches hasSuspiciousPathPattern. Candidates must be
    // re-resolved from the workspace-relative admission dir, not from the
    // absolute root, or every upload fails with 'suspicious pattern' while
    // /file/write on the same workspace works normally.
    // （末尾ドットのセグメントを含む正規化済みワークスペースルートは POSIX では正当だが、
    // hasSuspiciousPathPattern に一致してしまう。候補パスは絶対パスのルートからではなく、ワークスペース
    // 相対の受付ディレクトリから解決し直す必要がある。さもないと、同じワークスペースで /file/write は
    // 普通に動くのに、すべてのアップロードが 'suspicious pattern' で失敗する。）
    await teardown(h);
    h = await makeHarness({ token: 'secret', workspaceName: 'my proj.' });
    const first = await upload('report.txt').send(Buffer.from('hi'));
    expect(first.status).toBe(201);
    expect(first.body.path).toBe('report.txt');
    expect(
      await fsp.readFile(path.join(h.workspace, 'report.txt'), 'utf-8'),
    ).toBe('hi');
    // Numbered candidates take the same re-resolution path.
    // （採番された候補も同じ再解決の経路を通る。）
    const second = await upload('report.txt').send(Buffer.from('v2'));
    expect(second.status).toBe(201);
    expect(second.body.path).toBe('report (1).txt');
  });

  it('handles filenames with spaces, non-ASCII, and literal % and #', async () => {
    // `#` travels as %23 and must survive exactly one server-side decode;
    // a double decode or raw-query parse would corrupt the name.
    // （`#` は %23 として送られ、サーバー側でちょうど 1 回だけデコードされなければならない。
    // 二重デコードや生のクエリ文字列のパースでは名前が壊れる。）
    const name = 'my 数据 %b #1.txt';
    const res = await upload(name).send(Buffer.from('v'));
    expect(res.status).toBe(201);
    expect(res.body.path).toBe(name);
    expect(await fsp.readFile(path.join(h.workspace, name), 'utf-8')).toBe('v');
  });

  it('rejects a requested basename over 255 UTF-8 bytes', async () => {
    // 【補足】多くのファイルシステムはファイル名をバイト数（255 バイト）で制限するため、文字数ではなく
    // UTF-8 のバイト数で判定する。'あ' は UTF-8 で 3 バイト。
    const longName = 'あ'.repeat(100) + '.txt'; // 100*3 + 4 = 304 bytes （100×3 + 4 = 304 バイト）
    const res = await upload(longName).send(Buffer.from('x'));
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('parse_error');
  });

  it('accepts a 255-byte basename and rejects a 256-byte one', async () => {
    const atCap = 'a'.repeat(251) + '.txt'; // exactly 255 bytes （ちょうど 255 バイト）
    expect(Buffer.byteLength(atCap, 'utf-8')).toBe(255);
    const ok = await upload(atCap).send(Buffer.from('x'));
    expect(ok.status).toBe(201);
    expect(ok.body.path).toBe(atCap);

    const overCap = 'a'.repeat(252) + '.txt'; // 256 bytes （256 バイト）
    const bad = await upload(overCap).send(Buffer.from('x'));
    expect(bad.status).toBe(400);
    expect(bad.body.errorKind).toBe('parse_error');
  });

  it('returns parse_error when numbering cannot fit the 255-byte cap', async () => {
    // A 1-byte stem plus a 254-byte extension fills the whole cap, so no
    // ' (n)' suffix fits and fitFilenameToByteCap's null branch must 400.
    // （1 バイトの語幹 + 254 バイトの拡張子で上限を使い切るので、' (n)' の接尾辞が入る余地が無く、
    // fitFilenameToByteCap が null を返す分岐で 400 にならなければならない。）
    const name = `a.${'x'.repeat(253)}`;
    expect(Buffer.byteLength(name, 'utf-8')).toBe(255);
    await fsp.writeFile(path.join(h.workspace, name), 'orig');
    const res = await upload(name).send(Buffer.from('new'));
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('parse_error');
  });

  it('rejects an unknown client id before buffering', async () => {
    const res = await request(h.app)
      .post('/file/upload')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'application/octet-stream')
      .set('X-Qwen-Client-Id', 'not-a-real-client')
      .query({ path: 'a.bin' })
      .send(Buffer.from('x'));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_client_id');
  });

  it('returns 403 untrusted_workspace on an untrusted workspace', async () => {
    await teardown(h);
    h = await makeHarness({ trusted: false, token: 'secret' });
    const res = await upload('a.bin').send(Buffer.from('x'));
    expect(res.status).toBe(403);
    expect(res.body.errorKind).toBe('untrusted_workspace');
  });

  it('uploads through trusted loopback without a token', async () => {
    await teardown(h);
    h = await makeHarness();
    const res = await request(h.app)
      .post('/file/upload')
      .set('Host', loopbackHost())
      .set('Content-Type', 'application/octet-stream')
      .query({ path: 'a.bin' })
      .send(Buffer.from('x'));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      kind: 'file_upload',
      path: 'a.bin',
    });
    expect(await fsp.readFile(path.join(h.workspace, 'a.bin'), 'utf8')).toBe(
      'x',
    );
  });

  it('denies a non-trusted tokenless embed before uploading', async () => {
    await teardown(h);
    h = await makeHarness({ hostname: '192.0.2.1' });
    const res = await request(h.app)
      .post('/file/upload')
      .set('Content-Type', 'application/octet-stream')
      .query({ path: 'denied.bin' })
      .send(Buffer.from('x'));
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('token_required');
    await expect(
      fsp.stat(path.join(h.workspace, 'denied.bin')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects "." and ".." basenames with parse_error', async () => {
    const dot = await upload('.').send(Buffer.from('x'));
    expect(dot.status).toBe(400);
    expect(dot.body.errorKind).toBe('parse_error');
    const dotdot = await upload('sub/..').send(Buffer.from('x'));
    expect(dotdot.status).toBe(400);
    expect(dotdot.body.errorKind).toBe('parse_error');
  });

  it.each(['assets/', 'sub/dir/'])(
    'rejects the directory-shaped trailing-slash path %s before buffering',
    async (pathParam) => {
      const res = await upload(pathParam).send(Buffer.from('x'));
      expect(res.status).toBe(400);
      expect(res.body.errorKind).toBe('parse_error');
    },
  );

  it('rejects a trailing-slash path even when a same-named directory exists', async () => {
    await fsp.mkdir(path.join(h.workspace, 'assets'));
    const res = await upload('assets/').send(Buffer.from('x'));
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('parse_error');
    // No auto-numbered FILE may appear beside the directory.
    // （ディレクトリの隣に、自動採番された「ファイル」が現れてはならない。）
    await expect(
      fsp.stat(path.join(h.workspace, 'assets (1)')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】NUL 文字を含むパスは入力不正（parse_error）として扱い、セキュリティ上の拒否を表す
  // 監査イベント fs.denied は発行しない（件数が増えないこと）で検証する。
  it.each(['notes\u0000.txt', 'foo\u0000/x.txt'])(
    'rejects the NUL-bearing path with parse_error and no denied event',
    async (pathParam) => {
      const deniedBefore = h.events.filter(
        (e) => e.type === 'fs.denied',
      ).length;
      const res = await upload(pathParam).send(Buffer.from('x'));
      expect(res.status).toBe(400);
      expect(res.body.errorKind).toBe('parse_error');
      expect(h.events.filter((e) => e.type === 'fs.denied')).toHaveLength(
        deniedBefore,
      );
    },
  );

  // 【補足】Content-Encoding: gzip のボディを黙って展開して保存せず、415 で拒否すること
  // （展開後サイズが上限検査をすり抜ける圧縮爆弾を防ぐ意図もある【推測】）。
  it('rejects an encoded request body instead of silently decoding it', async () => {
    const res = await request(h.app)
      .post('/file/upload')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'application/octet-stream')
      .set('Content-Encoding', 'gzip')
      .query({ path: 'gz.bin' })
      .send(gzipSync(Buffer.from('decoded payload')));
    expect(res.status).toBe(415);
    expect(res.body.errorKind).toBe('unsupported_media_type');
    await expect(
      fsp.stat(path.join(h.workspace, 'gz.bin')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】自分自身を指す（1 段）／互いを指す（2 段）循環シンボリックリンクが要求名を占有していても、
  // 解決で無限ループやエラーにならず、使用中として採番すること。
  it('numbers past a symlink cycle occupying the requested name', async () => {
    await fsp.symlink(
      path.join(h.workspace, 'loop.txt'),
      path.join(h.workspace, 'loop.txt'),
    );
    const res = await upload('loop.txt').send(Buffer.from('x'));
    expect(res.status).toBe(201);
    expect(res.body.path).toBe('loop (1).txt');
    expect(
      await fsp.readFile(path.join(h.workspace, 'loop (1).txt'), 'utf-8'),
    ).toBe('x');
  });

  it('numbers past a two-hop symlink cycle occupying the requested name', async () => {
    await fsp.symlink(
      path.join(h.workspace, 'b.txt'),
      path.join(h.workspace, 'a.txt'),
    );
    await fsp.symlink(
      path.join(h.workspace, 'a.txt'),
      path.join(h.workspace, 'b.txt'),
    );
    const res = await upload('a.txt').send(Buffer.from('x'));
    expect(res.status).toBe(201);
    expect(res.body.path).toBe('a (1).txt');
  });

  it('uploads through a symlinked directory whose target trips the pattern check', async () => {
    // `aux` matches the DOS-device pattern; `docs -> aux` is a legal POSIX
    // pair. Candidates re-resolve from the literal request dir, so the
    // canonical `aux` segment never enters the pattern check.
    // （`aux` は DOS デバイス名のパターンに一致するが、`docs -> aux` は POSIX では正当な組み合わせ。
    // 候補はリクエストに書かれたディレクトリから解決し直すので、正規化後の `aux` セグメントが
    // パターン検査に入ることは無い。）
    await fsp.mkdir(path.join(h.workspace, 'aux'));
    await fsp.symlink(
      path.join(h.workspace, 'aux'),
      path.join(h.workspace, 'docs'),
      'dir',
    );
    const res = await upload('docs/report.txt').send(Buffer.from('hi'));
    expect(res.status).toBe(201);
    expect(
      await fsp.readFile(path.join(h.workspace, 'aux', 'report.txt'), 'utf-8'),
    ).toBe('hi');
  });

  // 【補足】採番の過程で「使用中」の候補に当たることは拒否ではないので、成功したアップロードでは
  // fs.denied 監査イベントが発行されないこと（監査ログの誤検知防止）。
  it('emits no fs.denied events for a successful auto-numbered upload', async () => {
    await fsp.writeFile(path.join(h.workspace, 'shot.png'), '0');
    await fsp.writeFile(path.join(h.workspace, 'shot (1).png'), '1');
    await fsp.writeFile(path.join(h.workspace, 'shot (2).png'), '2');
    const deniedBefore = h.events.filter((e) => e.type === 'fs.denied').length;
    const res = await upload('shot.png').send(Buffer.from('3'));
    expect(res.status).toBe(201);
    expect(res.body.path).toBe('shot (3).png');
    expect(h.events.filter((e) => e.type === 'fs.denied')).toHaveLength(
      deniedBefore,
    );
  });

  it('accepts an upload above the 5 MiB text cap (binary policy at HTTP)', async () => {
    // 6 MiB > MAX_WRITE_BYTES (5 MiB) but <= MAX_UPLOAD_BYTES: proves the
    // route applies the binary-ingress cap, not the text-write default.
    // （6 MiB は MAX_WRITE_BYTES（5 MiB）より大きく MAX_UPLOAD_BYTES 以下: ルートがテキスト書き込みの
    // 既定上限ではなく、バイナリ受け入れ用の上限を適用していることを証明する。）
    const data = Buffer.alloc(6 * 1024 * 1024, 7);
    const res = await upload('big.bin').send(data);
    expect(res.status).toBe(201);
    expect(res.body.sizeBytes).toBe(data.length);
    expect((await fsp.stat(path.join(h.workspace, 'big.bin'))).size).toBe(
      data.length,
    );
  });

  it('accepts an upload of exactly MAX_UPLOAD_BYTES', async () => {
    // The inclusive acceptance boundary across all three size checks:
    // admission Content-Length pre-check, express.raw limit, and the fs
    // layer's enforceWriteSize all use strict `>`.
    // （3 つのサイズ検査すべてにわたる、上限を含む受け入れ境界: 受付時の Content-Length 事前チェック、
    // express.raw の limit、fs 層の enforceWriteSize は、いずれも厳密な `>` を使う（＝ちょうど上限は許可）。）
    const data = Buffer.alloc(50 * 1024 * 1024, 3);
    const res = await upload('exact.bin').send(data);
    expect(res.status).toBe(201);
    expect(res.body.sizeBytes).toBe(data.length);
    expect((await fsp.stat(path.join(h.workspace, 'exact.bin'))).size).toBe(
      data.length,
    );
  }, 30_000);

  it('trims a long stem on numbering to stay within the 255-byte cap', async () => {
    // 249-byte stem + '.txt' = 253-byte basename (passes the admission cap).
    // （249 バイトの語幹 + '.txt' = 253 バイトのベース名（受付時の上限は通る）。）
    const stem = 'a'.repeat(249);
    const name = `${stem}.txt`;
    await fsp.writeFile(path.join(h.workspace, name), 'orig');
    const res = await upload(name).send(Buffer.from('new'));
    expect(res.status).toBe(201);
    const base = path.posix.basename(res.body.path);
    // Numbering adds ' (1)' (4 bytes) -> 257, so the stem is trimmed by
    // exactly two bytes (the minimal trim for 1-byte code points).
    // （採番で ' (1)'（4 バイト）が加わり 257 になるので、語幹はちょうど 2 バイト削られる
    // （1 バイト文字に対する最小の削り量）。）
    expect(Buffer.byteLength(base, 'utf-8')).toBe(255);
    expect(base.endsWith(' (1).txt')).toBe(true);
    expect(base).toBe(`${'a'.repeat(247)} (1).txt`);
    // The trimmed name is the real on-disk name with the new content.
    // （削った名前が実際のディスク上の名前で、新しい内容が入っている。）
    expect(await fsp.readFile(path.join(h.workspace, base), 'utf-8')).toBe(
      'new',
    );
    // The original is untouched.
    // （元のファイルは変更されていない。）
    expect(await fsp.readFile(path.join(h.workspace, name), 'utf-8')).toBe(
      'orig',
    );
  });

  it('trims a multi-byte stem on a code-point boundary when numbering', async () => {
    // 83 * 3 = 249-byte stem + '.txt' = 253 bytes (passes admission).
    // （83 × 3 = 249 バイトの語幹 + '.txt' = 253 バイト（受付は通る）。）
    const stem = '数'.repeat(83);
    const name = `${stem}.txt`;
    await fsp.writeFile(path.join(h.workspace, name), 'orig');
    const res = await upload(name).send(Buffer.from('new'));
    expect(res.status).toBe(201);
    const base = path.posix.basename(res.body.path);
    // 249 + 4 (' (1)') + 4 ('.txt') = 257 > 255, so one 3-byte code point
    // is dropped: exactly 82 chars + suffix = 254 bytes, whole code points.
    // （249 + 4（' (1)'）+ 4（'.txt'）= 257 > 255 なので、3 バイトの文字が 1 つ落とされる: ちょうど
    // 82 文字 + 接尾辞 = 254 バイトで、文字（コードポイント）の途中で切られることは無い。）
    expect(base).toBe(`${'数'.repeat(82)} (1).txt`);
    expect(Buffer.byteLength(base, 'utf-8')).toBe(254);
    // The API response path is the exact on-disk name.
    // （API レスポンスのパスは、ディスク上の名前そのものである。）
    expect(await fsp.readFile(path.join(h.workspace, base), 'utf-8')).toBe(
      'new',
    );
  });

  it('lands on the 1000th candidate, then 409s when all are occupied', async () => {
    // Occupy a.txt, a (1).txt ... a (998).txt: candidate 999 (the 1000th
    // attempt) must still land — pinning the cap against shrinkage.
    // （a.txt, a (1).txt … a (998).txt を埋めておく: 候補 999（1000 回目の試行）はまだ作成できなければ
    // ならない — 上限（NUMBERED_CANDIDATE_CAP = 1000）が縮められないよう固定する。）
    await Promise.all(
      Array.from({ length: 999 }, (_, i) =>
        fsp.writeFile(
          path.join(h.workspace, i === 0 ? 'a.txt' : `a (${i}).txt`),
          'x',
        ),
      ),
    );
    const lands = await upload('a.txt').send(Buffer.from('y'));
    expect(lands.status).toBe(201);
    expect(lands.body.path).toBe('a (999).txt');

    // With all 1000 candidates now occupied the route gives up with 409.
    // （1000 個の候補がすべて埋まったので、ルートは 409 で諦める。）
    const res = await upload('a.txt').send(Buffer.from('z'));
    expect(res.status).toBe(409);
    expect(res.body.errorKind).toBe('file_already_exists');
  }, 30_000);

  it('publishes no file when the client disconnects during admission', async () => {
    // Hold the admission parent-stat so the client can disconnect after its
    // full body was sent: the body parser then skips parsing and continues
    // with `req.body === undefined`. The handler must not coerce that to an
    // empty Buffer and publish a phantom 0-byte file nobody requested.
    //
    // 日本語
    // 受付時の親ディレクトリ stat を保留させ、クライアントが本文をすべて送った後に切断できるようにする:
    // するとボディパーサーはパースを飛ばし、`req.body === undefined` のまま次へ進む。ハンドラーは
    // それを空の Buffer に読み替えて、誰も要求していない 0 バイトの幻のファイルを公開してはならない。
    // 【補足】手順: (1) 1 回目の stat を statHold で止める、(2) stat 到達を確認して接続を破棄、
    // (3) stat を再開、(4) 後続の 4 件のアップロードが成功し writeBytesAtomic が 4 回だけ呼ばれ、
    // photo.jpg が存在しないことを確認する（枠の解放と幻の書き込みの不在を同時に検証）。
    const realFactory = createWorkspaceFileSystemFactory({
      boundWorkspaces: [h.workspace],
      trusted: true,
      emit: () => {},
    });
    let statCalls = 0;
    let writeCalls = 0;
    let releaseStat: () => void = () => {};
    const statHold = new Promise<void>((resolve) => {
      releaseStat = resolve;
    });
    const hangingFactory = {
      assertCanWrite: () => {},
      forRequest: (ctx: { originatorClientId?: string; route: string }) => {
        const realFs = realFactory.forRequest(ctx);
        return new Proxy(realFs, {
          get(target, prop, receiver) {
            if (prop === 'stat') {
              return (p: Parameters<typeof realFs.stat>[0]) => {
                statCalls += 1;
                return statCalls === 1
                  ? statHold.then(() => target.stat(p))
                  : target.stat(p);
              };
            }
            if (prop === 'writeBytesAtomic') {
              return (
                p: Parameters<typeof realFs.writeBytesAtomic>[0],
                data: Buffer,
              ) => {
                writeCalls += 1;
                return target.writeBytesAtomic(p, data);
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      },
    };
    const app = createServeApp(
      { ...baseOpts, workspace: h.workspace, token: 'secret' },
      undefined,
      { fsFactory: hangingFactory as never },
    );
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      let resolveDisconnect!: () => void;
      const disconnected = new Promise<void>((resolve) => {
        resolveDisconnect = resolve;
      });
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/file/upload?path=photo.jpg',
          headers: {
            Host: loopbackHost(),
            Authorization: 'Bearer secret',
            'Content-Type': 'application/octet-stream',
            'Content-Length': '5',
          },
        },
        (res) => {
          res.resume();
          res.on('end', resolveDisconnect);
          res.on('close', resolveDisconnect);
        },
      );
      req.on('error', () => {});
      req.on('close', resolveDisconnect);
      req.write('hello');
      req.end();
      // Cut the connection while admission is suspended on the held stat.
      // Awaited so a timeout fails THIS test instead of escaping as an
      // unhandled rejection attributed to whatever test runs next.
      // （受付が保留中の stat で止まっている間に接続を切る。await しておくことで、タイムアウトは
      // 「このテスト」の失敗になり、次に走るテストのせいにされる未処理の reject として漏れ出さない。）
      await vi.waitFor(
        () => {
          expect(statCalls).toBe(1);
        },
        { timeout: 5000 },
      );
      req.destroy();
      // Give the server time to process the disconnect (req becomes
      // aborted / res closed) before admission resumes.
      // （受付が再開する前に、サーバーが切断を処理する（req が aborted に、res が closed になる）時間を与える。）
      await new Promise((r) => setTimeout(r, 100));
      releaseStat();
      await disconnected;
      // Let the resumed pipeline reach the aborted-request guard and release
      // its gate slot before the follow-ups probe the gate.
      // （再開した処理が中断済みリクエストのガードに到達してゲート枠を解放するまで待ってから、
      // 後続のリクエストでゲートを調べる。）
      await new Promise((r) => setTimeout(r, 150));

      // Four follow-up uploads through the same app: they succeed only if the
      // aborted request released its gate slot, and they pin the write count
      // (a phantom write for photo.jpg would make it five).
      // （同じアプリへの後続アップロード 4 件: 中断したリクエストがゲート枠を解放していなければ成功しない。
      // また書き込み回数も固定する（photo.jpg への幻の書き込みがあれば 5 回になる）。）
      const followUp = (name: string) =>
        request(app)
          .post('/file/upload')
          .set('Host', loopbackHost())
          .set('Authorization', 'Bearer secret')
          .set('Content-Type', 'application/octet-stream')
          .query({ path: name })
          .send(Buffer.from('x'));
      const after = await Promise.all([
        followUp('f.bin'),
        followUp('g.bin'),
        followUp('h.bin'),
        followUp('i.bin'),
      ]);
      for (const res of after) {
        expect(res.status).toBe(201);
      }
      expect(writeCalls).toBe(4);
      await expect(
        fsp.stat(path.join(h.workspace, 'photo.jpg')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('frees gate slots when clients disconnect mid body-buffering', async () => {
    // A slow chunked body passes admission and holds its gate slot while the
    // raw parser buffers. Destroying the socket before any response must
    // free the slot via the gate's pre-handler `close` listener — without it
    // four such disconnects saturate the process-global gate until restart.
    //
    // 日本語
    // 遅いチャンク送信の本文は受付を通過し、raw パーサーがバッファリングしている間ゲート枠を保持する。
    // 応答前にソケットを破棄したら、ゲートがハンドラー前に登録した `close` リスナーで枠が解放され
    // なければならない — それが無いと、こうした切断が 4 回起きるだけでプロセス全体のゲートが
    // 再起動まで飽和してしまう。
    const server = h.app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const port = (server.address() as AddressInfo).port;
    const openSlowUpload = (name: string) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: `/file/upload?path=${encodeURIComponent(name)}`,
        headers: {
          Host: loopbackHost(),
          Authorization: 'Bearer secret',
          'Content-Type': 'application/octet-stream',
          'Transfer-Encoding': 'chunked',
        },
      });
      req.on('error', () => {});
      // A single chunk with no end: the parser keeps buffering forever.
      // （チャンクを 1 つだけ送って end しない: パーサーはずっとバッファリングし続ける。）
      req.write(Buffer.from('x'));
      return req;
    };
    try {
      // Five slow uploads for a four-slot gate: four hold slots while the
      // fifth is rejected busy (no slot consumed). The spare keeps the
      // saturation probe from squeezing a slow request out of a slot.
      // （4 枠のゲートに対して遅いアップロードを 5 件: 4 件が枠を保持し、5 件目は busy で拒否される
      // （枠は消費しない）。予備の 1 件があることで、飽和確認用のプローブが遅いリクエストを枠から
      // 押し出すことを防ぐ。）
      const slow = [
        openSlowUpload('slow-a.bin'),
        openSlowUpload('slow-b.bin'),
        openSlowUpload('slow-c.bin'),
        openSlowUpload('slow-d.bin'),
        openSlowUpload('slow-e.bin'),
      ];

      // Let every slow request finish admission and reach the gate before
      // probing: an early probe would itself occupy the fourth slot and
      // push a still-admitting slow request out of the gate. Probe until
      // the next upload is busy.
      // （プローブする前に、すべての遅いリクエストが受付を終えてゲートに到達するのを待つ: 早すぎる
      // プローブはそれ自身が 4 つ目の枠を占有し、まだ受付中の遅いリクエストをゲートから押し出して
      // しまう。次のアップロードが busy（429）になるまでプローブを繰り返す。）
      await new Promise((r) => setTimeout(r, 500));
      await vi.waitFor(
        async () => {
          const res = await upload('probe.bin').send(Buffer.from('x'));
          expect(res.status).toBe(429);
        },
        { timeout: 10_000 },
      );

      for (const req of slow) req.destroy();

      // All four slots must come back from the pre-handler `close` release:
      // a leaked slot would surface as a 429 in every retry of this burst.
      // （4 枠すべてが、ハンドラー前の `close` による解放で戻ってこなければならない: 枠がリークしていれば、
      // この一斉送信の再試行のたびに 429 として現れる。）
      await vi.waitFor(
        async () => {
          const after = await Promise.all([
            upload('f.bin').send(Buffer.from('x')),
            upload('g.bin').send(Buffer.from('x')),
            upload('h.bin').send(Buffer.from('x')),
            upload('i.bin').send(Buffer.from('x')),
          ]);
          for (const res of after) {
            expect(res.status).toBe(201);
          }
        },
        { timeout: 10_000 },
      );
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 30_000);

  it('frees gate slots when oversized chunked bodies are rejected after admission', async () => {
    // A chunked body carries no Content-Length, so it passes the admission
    // pre-check, acquires a gate slot, and is rejected by the raw parser.
    // Five sequential rejections would exhaust the four-slot gate if the
    // pre-handler finish/close release leaked on the parser-413 path.
    // （チャンク送信の本文には Content-Length が無いので、受付の事前チェックを通過してゲート枠を取得し、
    // raw パーサーに拒否される。パーサーが 413 を返す経路で、ハンドラー前の finish/close による解放が
    // リークしていれば、5 回連続の拒否で 4 枠のゲートを使い果たしてしまう。）
    for (let i = 0; i < 5; i++) {
      const res = await sendChunkedUpload(
        h.app,
        `big-${i}.bin`,
        50 * 1024 * 1024 + 1,
      );
      expect(res.status).toBe(413);
      expect(JSON.parse(res.body)).toMatchObject({
        errorKind: 'file_too_large',
        status: 413,
      });
    }
    const ok = await upload('small.bin').send(Buffer.from('x'));
    expect(ok.status).toBe(201);
  }, 60_000);
});

// 【補足】createUploadConcurrencyGate(max) 単体のテスト。tryAcquire() は空き枠があれば確保して true、
// 無ければ false（待たない）。release() は枠を返す。dynamic import（await import()）で読み込んでいる。
describe('upload concurrency gate', () => {
  it('admits up to the cap and rejects the next until a slot frees', async () => {
    const { createUploadConcurrencyGate } = await import(
      './workspace-file-write.js'
    );
    const gate = createUploadConcurrencyGate(2);
    expect(gate.tryAcquire()).toBe(true);
    expect(gate.tryAcquire()).toBe(true);
    expect(gate.tryAcquire()).toBe(false);
    gate.release();
    expect(gate.tryAcquire()).toBe(true);
    // Release is idempotent and never goes negative: after over-releasing
    // from empty, probing to the cap admits exactly `max` more acquires
    // (an underflowed counter would admit more).
    // （release は冪等で、カウンターが負にならない: 空の状態から余分に解放した後でも、上限まで
    // 確保を試すとちょうど `max` 回だけ許可される（カウンターが負に潜っていれば、それ以上許可してしまう）。）
    gate.release();
    gate.release();
    gate.release();
    expect(gate.tryAcquire()).toBe(true);
    expect(gate.tryAcquire()).toBe(true);
    expect(gate.tryAcquire()).toBe(false);
  });
});

// 【補足】HTTP 経由でのゲートの end-to-end テスト。4 件のアップロードを書き込み直前で止めて枠を
// 埋め、(1) 1 件のクライアントが切断しても書き込みが終わるまで枠は保持される、(2) 5 件目は
// 429 upload_busy + Retry-After、(3) Content-Length 無しの巨大チャンク送信もパーサーより先にゲートで
// 429 になる（ミドルウェアの順序）、(4) 解放後は切断分も含めて書き込みが完了し、4 枠すべてが戻る、
// ことを順に検証する。
describe('POST /file/upload HTTP concurrency gate (end-to-end)', () => {
  it('holds a slot through a disconnected write, then frees it on completion', async () => {
    const scratch = await fsp.mkdtemp(
      path.join(
        os.tmpdir(),
        `qwen-upload-gate-${randomBytes(4).toString('hex')}-`,
      ),
    );
    const wsDir = path.join(scratch, 'ws');
    await fsp.mkdir(wsDir);
    const workspace = canonicalizeWorkspace(wsDir);
    const realFactory = createWorkspaceFileSystemFactory({
      boundWorkspaces: [workspace],
      trusted: true,
      emit: () => {},
    });
    // Hold every writeBytesAtomic until released, counting how many uploads
    // have reached the write step (= have already acquired a gate slot).
    // （解放されるまですべての writeBytesAtomic を保留し、書き込み段階に到達した（＝既にゲート枠を
    // 取得した）アップロードの数を数える。）
    let started = 0;
    let release: () => void = () => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const writePromises: Array<Promise<unknown>> = [];
    const hangingFactory = {
      assertCanWrite: () => {},
      forRequest: (ctx: { originatorClientId?: string; route: string }) => {
        const realFs = realFactory.forRequest(ctx);
        // A Proxy (not a spread) so prototype methods like resolve/stat are
        // preserved; only writeBytesAtomic is intercepted to hold the slot.
        // （スプレッド構文ではなく Proxy を使うので、resolve/stat のようなプロトタイプ上のメソッドも
        // 保たれる。枠を保持させるために横取りするのは writeBytesAtomic だけ。）
        // 【補足】`{ ...obj }` は自身の列挙可能プロパティしかコピーしないため、クラスのメソッド
        // （プロトタイプ上にある）が失われる。Java のようにメソッドが常にインスタンスから見えるわけではない。
        return new Proxy(realFs, {
          get(target, prop, receiver) {
            if (prop === 'writeBytesAtomic') {
              return (
                p: Parameters<typeof realFs.writeBytesAtomic>[0],
                data: Buffer,
              ) => {
                started += 1;
                const write = hold.then(() => target.writeBytesAtomic(p, data));
                writePromises.push(write);
                return write;
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      },
    };
    const app = createServeApp(
      { ...baseOpts, workspace, token: 'secret' },
      undefined,
      { fsFactory: hangingFactory as never },
    );
    const upload = (name: string) =>
      request(app)
        .post('/file/upload')
        .set('Host', loopbackHost())
        .set('Authorization', 'Bearer secret')
        .set('Content-Type', 'application/octet-stream')
        .query({ path: name })
        .send(Buffer.from('x'));

    try {
      const inFlight = [
        upload('a.bin'),
        upload('b.bin'),
        upload('c.bin'),
        upload('d.bin'),
      ];
      // Supertest Tests are lazy thenables — attach a catch to actually send
      // each request without awaiting it (they hang until `release()`).
      // （supertest の Test は遅延評価の thenable — catch を付けることで、await せずに各リクエストを
      // 実際に送信させる（これらは `release()` まで止まったままになる）。）
      inFlight.forEach((p) => void p.catch(() => {}));
      // Wait until all four have acquired a gate slot (reached the write step).
      // （4 件すべてがゲート枠を取得する（書き込み段階に到達する）まで待つ。）
      await vi.waitFor(() => {
        expect(started).toBe(4);
      });

      // Disconnect one client after its full body has reached the held write.
      // The server still owns that Buffer and write task, so the slot must not
      // be released until writeBytesAtomic settles.
      // （本文全体が保留中の書き込みに届いた後で、クライアントを 1 件切断する。サーバーはまだその Buffer と
      // 書き込みタスクを持っているので、writeBytesAtomic が決着するまで枠を解放してはならない。）
      const firstSettled = inFlight[0].then(
        () => undefined,
        () => undefined,
      );
      inFlight[0].abort();
      await firstSettled;

      const fifth = await upload('e.bin').timeout({
        response: 500,
        deadline: 1_000,
      });
      expect(fifth.status).toBe(429);
      expect(fifth.body).toMatchObject({
        errorKind: 'upload_busy',
        status: 429,
        retryAfterSeconds: 1,
      });
      expect(fifth.headers['retry-after']).toBe('1');

      // Order probe: a chunked over-limit body carries no Content-Length,
      // so admission cannot pre-check it. The saturated gate must reject it
      // (429) before the parser buffers it; a parser-first middleware order
      // would answer the upload-specific 413 instead.
      // （順序の確認: 上限超えのチャンク送信本文は Content-Length を持たないので、受付では事前チェック
      // できない。飽和したゲートは、パーサーがそれをバッファリングする前に（429 で）拒否しなければならない。
      // パーサーが先に来るミドルウェア順序だと、代わりにアップロード専用の 413 が返ってしまう。）
      const chunked = await sendChunkedUpload(
        app,
        'chunked.bin',
        50 * 1024 * 1024 + 1,
      );
      expect(chunked.status).toBe(429);
      expect(JSON.parse(chunked.body)).toMatchObject({
        errorKind: 'upload_busy',
        status: 429,
      });

      release();
      const results = await Promise.all(inFlight.slice(1));
      for (const res of results) {
        expect(res.status).toBe(201);
      }

      // The disconnected a.bin write still completed server-side. Await the
      // intercepted write itself: the aborted client has no response to
      // synchronize on, and nothing else orders its rename before this stat.
      // （切断された a.bin の書き込みもサーバー側では完了している。横取りした書き込みそのものを await する:
      // 中断したクライアントには同期に使える応答が無く、他にこの stat より前にその rename
      // （アトミック書き込みの最終段階）を順序付けるものも無いため。）
      await Promise.all(writePromises);
      expect((await fsp.stat(path.join(wsDir, 'a.bin'))).size).toBe(1);

      // All four slots must be free again: four concurrent uploads all
      // succeed — exactly one leaked slot would surface as one 429 here.
      // （4 枠すべてが再び空いていなければならない: 同時に 4 件のアップロードがすべて成功する —
      // 枠が 1 つでもリークしていれば、ここで 429 が 1 件現れる。）
      const after = await Promise.all([
        upload('f.bin'),
        upload('g.bin'),
        upload('h.bin'),
        upload('i.bin'),
      ]);
      for (const res of after) {
        expect(res.status).toBe(201);
      }
    } finally {
      release();
      await fsp.rm(scratch, { recursive: true, force: true });
    }
  });
});

// 【補足】fileUploadBodyParser()（express.raw を包んだアップロード用ボディパーサー）単体のテスト。
// 最小の Express アプリに載せて、413 の変換と、それ以外のエラーの素通しを検証する。
describe('fileUploadBodyParser 413 (oversized buffered body)', () => {
  it('maps a body-parser 413 to the upload-specific envelope', async () => {
    // Exercises the raw-parser branch (not the admission Content-Length
    // pre-check): a body that is actually larger than MAX_UPLOAD_BYTES is
    // buffered and rejected by express.raw, and the wrapper converts that 413
    // into the upload-specific `file_too_large` envelope with `maxBytes`.
    // （受付時の Content-Length 事前チェックではなく、raw パーサー側の分岐を通す: 実際に MAX_UPLOAD_BYTES
    // より大きい本文がバッファリングされて express.raw に拒否され、ラッパーがその 413 を
    // `maxBytes` 付きのアップロード専用 `file_too_large` 封筒に変換する。）
    const { fileUploadBodyParser } = await import('./workspace-file-write.js');
    const app = express();
    app.post('/upload', fileUploadBodyParser(), (req, res) => {
      res.status(200).json({ ok: true, size: (req.body as Buffer).length });
    });
    const oversized = Buffer.alloc(50 * 1024 * 1024 + 1);
    const res = await request(app)
      .post('/upload')
      .set('Content-Type', 'application/octet-stream')
      .send(oversized);
    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({
      errorKind: 'file_too_large',
      status: 413,
      maxBytes: 50 * 1024 * 1024,
    });
  });

  it('passes non-413 body-parser errors through next(err)', async () => {
    // An unsupported Content-Encoding makes body-parser throw a 415
    // `encoding.unsupported` — the wrapper must forward it via `next(err)`
    // instead of misreporting an oversized body.
    // （未対応の Content-Encoding では body-parser が 415 `encoding.unsupported` を投げる — ラッパーは
    // それを本文サイズ超過と誤報せず、`next(err)` で後続のエラーハンドラーに渡さなければならない。）
    const { fileUploadBodyParser } = await import('./workspace-file-write.js');
    const app = express();
    app.post('/upload', fileUploadBodyParser(), (req, res) => {
      res.status(200).json({ ok: true });
    });
    const res = await request(app)
      .post('/upload')
      .set('Content-Type', 'application/octet-stream')
      .set('Content-Encoding', 'zstd')
      .send(Buffer.from('x'));
    expect(res.status).toBe(415);
    expect(res.text).not.toContain('file_too_large');
  });
});

// 【補足】ワークスペース修飾付きのファイル削除ルートの検証。:workspace にはワークスペースの絶対パスを
// URL エンコードして渡す。通常ファイルのみ削除でき、認可無し（401）や未知のワークスペース（400）、
// 削除機能を持たないファイルシステム（422）、ディレクトリ・シンボリックリンク・不正パスでは
// 何も削除しないことを確認する。
describe('POST /workspaces/:workspace/file/delete', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness({ token: 'secret' });
  });
  afterEach(async () => teardown(h));
  const endpoint = (workspace: string) =>
    `/workspaces/${encodeURIComponent(workspace)}/file/delete`;

  it('deletes a regular file through the qualified runtime', async () => {
    await fsp.writeFile(path.join(h.workspace, 'file.txt'), 'delete me');
    const res = await request(h.app)
      .post(endpoint(h.workspace))
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({ path: 'file.txt' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ kind: 'file_delete', path: 'file.txt' });
    expect(
      await fsp.stat(path.join(h.workspace, 'file.txt')).catch(() => null),
    ).toBeNull();
  });

  it('requires mutation auth and never deletes on an unknown workspace', async () => {
    const target = path.join(h.workspace, 'keep.txt');
    await fsp.writeFile(target, 'keep');
    const denied = await request(h.app)
      .post(endpoint(h.workspace))
      .set('Host', loopbackHost())
      .send({ path: 'keep.txt' });
    expect(denied.status).toBe(401);
    const unknown = await request(h.app)
      .post(endpoint('unknown'))
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({ path: 'keep.txt' });
    expect(unknown.status).toBe(400);
    expect(await fsp.readFile(target, 'utf8')).toBe('keep');
  });

  // 【補足】deleteFile はオプショナルなメソッド。それを undefined にしたファイルシステムを返すよう
  // forRequest を差し替え、未対応なら 422 で何も消さないことを確認する。
  it('returns 422 without deleting when the runtime factory lacks delete support', async () => {
    const target = path.join(h.workspace, 'keep.txt');
    await fsp.writeFile(target, 'keep');
    const fs = h.fsFactory.forRequest({ route: 'TEST /unsupported' });
    fs.deleteFile = undefined;
    h.fsFactory.forRequest = () => fs;
    const res = await request(h.app)
      .post(endpoint(h.workspace))
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({ path: 'keep.txt' });
    expect(res.status).toBe(422);
    expect(res.body.errorKind).toBe('parse_error');
    expect(await fsp.readFile(target, 'utf8')).toBe('keep');
  });

  // 【補足】[path, 期待ステータス, 期待 errorKind] の表で各ケースを順に検証し、最後に keep.txt と
  // シンボリックリンク link が残っていることを確認する。
  it('rejects invalid bodies, directories and symlinks', async () => {
    await fsp.mkdir(path.join(h.workspace, 'folder'));
    await fsp.writeFile(path.join(h.workspace, 'keep.txt'), 'keep');
    await fsp.symlink(
      path.join(h.workspace, 'keep.txt'),
      path.join(h.workspace, 'link'),
    );
    for (const [filePath, status, errorKind] of [
      [null, 400, 'parse_error'],
      ['', 400, 'parse_error'],
      ['.', 400, 'parse_error'],
      ['folder', 400, 'parse_error'],
      ['link', 400, 'symlink_escape'],
      ['a\0b.txt', 400, 'parse_error'],
      ['file.', 400, 'parse_error'],
      ['missing.txt', 404, 'path_not_found'],
    ]) {
      const res = await request(h.app)
        .post(endpoint(h.workspace))
        .set('Host', loopbackHost())
        .set('Authorization', 'Bearer secret')
        .send({ path: filePath });
      expect(res.status).toBe(status);
      expect(res.body.errorKind).toBe(errorKind);
    }
    expect(await fsp.readFile(path.join(h.workspace, 'keep.txt'), 'utf8')).toBe(
      'keep',
    );
    expect(
      (await fsp.lstat(path.join(h.workspace, 'link'))).isSymbolicLink(),
    ).toBe(true);
  });
});
