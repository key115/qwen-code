/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./workspace-file-read.ts が登録する読み取り専用ルート
// （GET /file, /file/bytes, /stat, /list, /glob）と、/capabilities での機能広告、および
// workspaceRelative() ヘルパーの結合テスト。
// createServeApp()（../server.ts）で実際の Express アプリを組み立て、supertest で HTTP リクエストを
// 送って検証する。ファイルシステムは一時ディレクトリ上の実ファイルを使う。
// 後半は「アーティファクトの workspacePath 契約」: core の write_file / record_artifact ツールが
// 出力する workspacePath を、このルートがそのまま解決できること（特に worktree セッション）を、
// 生産側と消費側を実際に往復させて固定している。

import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import {
  buildRecordArtifactReminder,
  buildWorkspaceArtifactMetadata,
  Ignore,
  makeFakeConfig,
  RecordArtifactTool,
  type Config,
} from '@qwen-code/qwen-code-core';
import { createServeApp } from '../server.js';
import { workspaceRelative } from './workspace-file-read.js';
import {
  canonicalizeWorkspace,
  createWorkspaceFileSystemFactory,
} from '../fs/index.js';
import type { Request } from 'express';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import type { ServeOptions } from '../types.js';
import type { WorkspaceFileSystemFactory } from '../fs/workspace-file-system.js';

// 【補足】テスト用の共通サーバー設定。実際に listen はしない（supertest がアプリを直接呼ぶ）。
const baseOpts: ServeOptions = {
  hostname: '127.0.0.1',
  port: 4180,
  mode: 'http-bridge',
};

interface Harness {
  workspace: string;
  scratch: string;
  events: BridgeEvent[];
  app: ReturnType<typeof createServeApp>;
}

// 【補足】テストハーネスの生成: 一時ディレクトリ（scratch）の下に ws/ を作ってワークスペースとし、
// canonicalizeWorkspace で正規化（シンボリックリンク解決など）したパスにバインドした
// WorkspaceFileSystemFactory を作る。emit で発行される監査イベント（fs.access 等）は events 配列に
// 溜めて後で検証できるようにする。trusted（信頼状態）と ignore（無視ルール）は差し替え可能。
// scratch はワークスペースの「外」の領域として、シンボリックリンク脱出テストにも使う。
async function makeHarness(opts?: {
  trusted?: boolean;
  ignore?: Ignore;
}): Promise<Harness> {
  const scratch = await fsp.mkdtemp(
    path.join(os.tmpdir(), `qwen-routes-${randomBytes(4).toString('hex')}-`),
  );
  const wsDir = path.join(scratch, 'ws');
  await fsp.mkdir(wsDir);
  const workspace = canonicalizeWorkspace(wsDir);
  const events: BridgeEvent[] = [];
  const fsFactory = createWorkspaceFileSystemFactory({
    boundWorkspaces: [workspace],
    trusted: opts?.trusted ?? true,
    emit: (e) => events.push(e),
    ignore: opts?.ignore,
  });
  const app = createServeApp({ ...baseOpts, workspace }, undefined, {
    fsFactory,
  });
  return { workspace, scratch, events, app };
}

async function teardown(h: Harness): Promise<void> {
  await fsp.rm(h.scratch, { recursive: true, force: true });
}

// 【補足】リクエストの Host ヘッダー値。サーバーはホスト許可リスト（host-allowlist）ミドルウェアで
// DNS リバインディング対策をしているため、ループバックのホスト名:ポートを明示して通過させる。
function loopbackHost(): string {
  return `127.0.0.1:${baseOpts.port}`;
}

// 【補足】レスポンスの hash と比較するための期待値（`sha256:<hex>` 形式）。
// 戻り値の型はテンプレートリテラル型で、"sha256:" で始まる文字列だけを表す（Java には無い型表現）。
function rawHash(data: string | Buffer): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(data).digest('hex')}`;
}

// 【補足】workspaceRelative(req, absPath) は絶対パスをワークスペース相対に変換するヘルパー。
// 正規化後もワークスペース外にあるパスは path_outside_workspace エラーで拒否されることを検証する。
describe('workspaceRelative', () => {
  let scratch: string;

  beforeEach(async () => {
    scratch = await fsp.mkdtemp(
      path.join(
        os.tmpdir(),
        `qwen-route-rel-${randomBytes(4).toString('hex')}-`,
      ),
    );
  });

  afterEach(async () => {
    await fsp.rm(scratch, { recursive: true, force: true });
  });

  it('rejects paths that remain outside the workspace after canonicalization', async () => {
    const workspace = path.join(scratch, 'ws');
    await fsp.mkdir(workspace);
    const req = {
      app: { locals: { boundWorkspace: workspace } },
    } as unknown as Request;

    expect(() =>
      workspaceRelative(req, path.join(scratch, 'outside.txt')),
    ).toThrow(expect.objectContaining({ kind: 'path_outside_workspace' }));
  });
});

// 【補足】GET /file（テキスト読み取り）の検証。正常系のメタ情報（改行種別・サイズ・ハッシュ）、
// 行ウィンドウ（line/limit）、カーソルによるページング、サイズ上限（MAX_READ_BYTES = 256KiB）、
// セキュリティヘッダー、各種エラー（パス脱出・不存在・バイナリ・不正パラメータ）、監査イベントを確認する。
describe('GET /file', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => teardown(h));

  // 【補足】ファイル全体を読んだ場合は truncated=false で、hash（全体の SHA-256）も返る。
  it('returns content + meta for a UTF-8 text file', async () => {
    await fsp.writeFile(path.join(h.workspace, 'a.txt'), 'hello\nworld\n');
    const res = await request(h.app)
      .get('/file?path=a.txt')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      kind: 'file',
      path: 'a.txt',
      content: 'hello\nworld\n',
      lineEnding: 'lf',
      truncated: false,
      matchedIgnore: null,
    });
    expect(res.body.sizeBytes).toBe(12);
    expect(res.body.returnedBytes).toBe(12);
    expect(res.body.hash).toBe(rawHash('hello\nworld\n'));
  });

  // 【補足】line=2&limit=1 で 2 行目だけを返す。末尾改行の後の空行も数えるので originalLineCount は 4。
  // 一部だけ返したので truncated=true。
  it('returns the requested line window', async () => {
    await fsp.writeFile(
      path.join(h.workspace, 'multiline.txt'),
      'one\ntwo\nthree\n',
    );
    const res = await request(h.app)
      .get('/file?path=multiline.txt&line=2&limit=1')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      kind: 'file',
      path: 'multiline.txt',
      content: 'two',
      originalLineCount: 4,
      truncated: true,
    });
  });

  // 【補足】4,000 行のファイルを limit=500 ずつ nextCursor で辿って全ページを取得し、連結すると元の
  // 内容に一致すること。guard は無限ループ防止の安全弁。
  it('pages a large file over HTTP with nextCursor', async () => {
    const lines = Array.from(
      { length: 4_000 },
      (_, index) => `line-${index + 1} ${'x'.repeat(80)}`,
    );
    const body = lines.join('\n');
    await fsp.writeFile(path.join(h.workspace, 'paged.log'), body);

    const first = await request(h.app)
      .get('/file?path=paged.log&limit=500')
      .set('Host', loopbackHost());
    expect(first.status).toBe(200);
    expect(first.body.hasMore).toBe(true);
    expect(typeof first.body.nextCursor).toBe('string');

    const pages: string[] = [first.body.content];
    let cursor: string | null = first.body.nextCursor;
    let guard = 0;
    while (cursor) {
      if (guard++ > 50) throw new Error('paging did not terminate');
      const next = await request(h.app)
        .get(
          `/file?path=paged.log&limit=500&cursor=${encodeURIComponent(cursor)}`,
        )
        .set('Host', loopbackHost());
      expect(next.status).toBe(200);
      pages.push(next.body.content);
      cursor = next.body.nextCursor;
    }
    expect(pages.join('\n')).toBe(body);
  });

  it('rejects a malformed cursor with 400', async () => {
    await fsp.writeFile(path.join(h.workspace, 'c.txt'), 'a\nb\n');
    const res = await request(h.app)
      .get('/file?path=c.txt&cursor=not-a-cursor')
      .set('Host', loopbackHost());
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('parse_error');
  });

  // 【補足】cursor（続きの位置）と line（開始行）は意味が衝突するので、同時指定は 400 で拒否する。
  it('rejects cursor combined with line', async () => {
    await fsp.writeFile(path.join(h.workspace, 'cl.txt'), 'a\nb\nc\n');
    const first = await request(h.app)
      .get('/file?path=cl.txt&limit=1')
      .set('Host', loopbackHost());
    const res = await request(h.app)
      .get(
        `/file?path=cl.txt&line=2&cursor=${encodeURIComponent(first.body.nextCursor)}`,
      )
      .set('Host', loopbackHost());
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('parse_error');
  });

  // 【補足】MAX_READ_BYTES を超える大きなファイルでも、行ウィンドウを指定すればその範囲だけ返せる。
  // ただし全体を読んでいないので originalLineCount は null、hash は付かない。
  it('returns a bounded line window for text above MAX_READ_BYTES', async () => {
    const { MAX_READ_BYTES } = await import('../fs/policy.js');
    const lines = Array.from(
      { length: 4_000 },
      (_, index) => `line-${index + 1} ${'x'.repeat(80)}`,
    );
    const content = lines.join('\n');
    expect(Buffer.byteLength(content)).toBeGreaterThan(MAX_READ_BYTES);
    await fsp.writeFile(path.join(h.workspace, 'large.txt'), content);

    const res = await request(h.app)
      .get('/file?path=large.txt&line=3&limit=20')
      .set('Host', loopbackHost());

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      kind: 'file',
      path: 'large.txt',
      content: lines.slice(2, 22).join('\n'),
      sizeBytes: Buffer.byteLength(content),
      truncated: true,
      originalLineCount: null,
    });
    expect(res.body.hash).toBeUndefined();
  });

  // 【補足】ウィンドウ指定なしで上限超えのファイルを丸ごと読もうとすると 413 file_too_large。
  it('keeps an oversized read without a window behind the snapshot cap', async () => {
    const { MAX_READ_BYTES } = await import('../fs/policy.js');
    await fsp.writeFile(
      path.join(h.workspace, 'large-no-window.txt'),
      'x'.repeat(MAX_READ_BYTES + 1),
    );

    const res = await request(h.app)
      .get('/file?path=large-no-window.txt')
      .set('Host', loopbackHost());

    expect(res.status).toBe(413);
    expect(res.body.errorKind).toBe('file_too_large');
  });

  // 【補足】ファイル内容をブラウザ等にキャッシュさせない（no-store）、Content-Type の推測による
  // スクリプト実行を防ぐ（nosniff）ためのセキュリティヘッダーが付くこと。
  it('attaches Cache-Control: no-store and X-Content-Type-Options: nosniff', async () => {
    await fsp.writeFile(path.join(h.workspace, 'a.txt'), 'x');
    const res = await request(h.app)
      .get('/file?path=a.txt')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('returns 400 path_outside_workspace for ".." escapes', async () => {
    const res = await request(h.app)
      .get('/file?path=../escape')
      .set('Host', loopbackHost());
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      errorKind: 'path_outside_workspace',
      status: 400,
    });
  });

  it('returns 404 path_not_found for missing files', async () => {
    const res = await request(h.app)
      .get('/file?path=missing.txt')
      .set('Host', loopbackHost());
    expect(res.status).toBe(404);
    expect(res.body.errorKind).toBe('path_not_found');
  });

  // 【補足】NUL バイトを含むファイル（ここでは GIF ヘッダー風）はバイナリと判定し、テキストとしては返さない。
  it('returns 422 binary_file when target contains NULs', async () => {
    const buf = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x00, 0x61, 0x01]);
    await fsp.writeFile(path.join(h.workspace, 'bin.dat'), buf);
    const res = await request(h.app)
      .get('/file?path=bin.dat')
      .set('Host', loopbackHost());
    expect(res.status).toBe(422);
    expect(res.body.errorKind).toBe('binary_file');
  });

  // 【補足】BOM 付き UTF-16LE の大きなファイルは UTF-8 テキストではないので、行ウィンドウ指定があっても
  // binary_file として拒否される（大きいファイルの行ウィンドウ経路でも判定が効いていることの確認）。
  it('returns 422 binary_file for large non-UTF-8 text even with a finite limit', async () => {
    const { MAX_READ_BYTES } = await import('../fs/policy.js');
    const body = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('中文日志行\n'.repeat(30_000), 'utf16le'),
    ]);
    expect(body.length).toBeGreaterThan(MAX_READ_BYTES);
    await fsp.writeFile(path.join(h.workspace, 'large-utf16.txt'), body);

    const res = await request(h.app)
      .get('/file?path=large-utf16.txt&line=1&limit=20')
      .set('Host', loopbackHost());

    expect(res.status).toBe(422);
    expect(res.body.errorKind).toBe('binary_file');
  });

  // 【補足】maxBytes を指定すると返す量をそのバイト数以内に切り詰め、sizeBytes は元のサイズのまま。
  it('truncates content above maxBytes and reports truncated=true', async () => {
    await fsp.writeFile(path.join(h.workspace, 'big.txt'), 'a'.repeat(2048));
    const res = await request(h.app)
      .get('/file?path=big.txt&maxBytes=512')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.body.truncated).toBe(true);
    expect(res.body.sizeBytes).toBe(2048);
    expect(res.body.returnedBytes).toBeLessThanOrEqual(512);
    expect(res.body.content.length).toBeLessThanOrEqual(512);
  });

  it('rejects malformed maxBytes with parse_error 400', async () => {
    const res = await request(h.app)
      .get('/file?path=a.txt&maxBytes=-1')
      .set('Host', loopbackHost());
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('parse_error');
  });

  it('rejects malformed line with parse_error 400', async () => {
    const res = await request(h.app)
      .get('/file?path=a.txt&line=abc')
      .set('Host', loopbackHost());
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('parse_error');
  });

  it('requires the path query param', async () => {
    const res = await request(h.app).get('/file').set('Host', loopbackHost());
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('parse_error');
  });

  // 【補足】読み取り成功ごとに監査イベント fs.access がちょうど 1 件、intent/route 付きで発行されること。
  it('emits one fs.access audit event per successful read', async () => {
    await fsp.writeFile(path.join(h.workspace, 'a.txt'), 'x');
    await request(h.app).get('/file?path=a.txt').set('Host', loopbackHost());
    const accesses = h.events.filter((e) => e.type === 'fs.access');
    expect(accesses).toHaveLength(1);
    expect(accesses[0].data).toMatchObject({
      intent: 'read',
      route: 'GET /file',
    });
  });
});

// 【補足】GET /file/bytes（バイナリ対応のバイト範囲読み取り、内容は base64）の検証。
// 全体を返したときだけ hash が付き、部分ウィンドウ（offset/maxBytes）では付かない。
// 不正な offset や上限超えの maxBytes は 400 parse_error。
describe('GET /file/bytes', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => teardown(h));

  it('returns base64 raw bytes and hash for a full-file window', async () => {
    const data = Buffer.from([0, 1, 2, 3, 255]);
    await fsp.writeFile(path.join(h.workspace, 'bin.dat'), data);
    const res = await request(h.app)
      .get('/file/bytes?path=bin.dat')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      kind: 'file_bytes',
      path: 'bin.dat',
      offset: 0,
      sizeBytes: data.length,
      returnedBytes: data.length,
      truncated: false,
      contentBase64: data.toString('base64'),
      hash: rawHash(data),
    });
  });

  it('returns a partial byte window without hash', async () => {
    await fsp.writeFile(
      path.join(h.workspace, 'window.bin'),
      Buffer.from([1, 2, 3, 4, 5]),
    );
    const res = await request(h.app)
      .get('/file/bytes?path=window.bin&offset=1&maxBytes=2')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      offset: 1,
      returnedBytes: 2,
      truncated: true,
      contentBase64: Buffer.from([2, 3]).toString('base64'),
    });
    expect(res.body.hash).toBeUndefined();
  });

  it('rejects malformed offset and maxBytes with parse_error', async () => {
    const badOffset = await request(h.app)
      .get('/file/bytes?path=x&offset=-1')
      .set('Host', loopbackHost());
    expect(badOffset.status).toBe(400);
    expect(badOffset.body.errorKind).toBe('parse_error');

    const badMax = await request(h.app)
      .get('/file/bytes?path=x&maxBytes=999999999')
      .set('Host', loopbackHost());
    expect(badMax.status).toBe(400);
    expect(badMax.body.errorKind).toBe('parse_error');
  });
});

// 【補足】GET /stat（ファイル/ディレクトリのメタ情報）の検証。boundWorkspace が欠けた異常構成でも
// 500 を返して絶対パスを漏らさないこと、ワークスペース外を指すシンボリックリンクを
// symlink_escape で拒否することも確認する。
describe('GET /stat', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => teardown(h));

  it('returns metadata for a regular file', async () => {
    await fsp.writeFile(path.join(h.workspace, 'a.txt'), 'hi');
    const res = await request(h.app)
      .get('/stat?path=a.txt')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      kind: 'stat',
      path: 'a.txt',
      type: 'file',
      sizeBytes: 2,
    });
    expect(typeof res.body.modifiedMs).toBe('number');
  });

  it('returns metadata for a directory', async () => {
    await fsp.mkdir(path.join(h.workspace, 'sub'));
    const res = await request(h.app)
      .get('/stat?path=sub')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.body.type).toBe('directory');
  });

  it('returns 404 path_not_found for missing entries', async () => {
    const res = await request(h.app)
      .get('/stat?path=nosuch.txt')
      .set('Host', loopbackHost());
    expect(res.status).toBe(404);
    expect(res.body.errorKind).toBe('path_not_found');
  });

  it('returns 500 rather than leaking paths when boundWorkspace is missing', async () => {
    await fsp.writeFile(path.join(h.workspace, 'a.txt'), 'hi');
    delete (h.app.locals as { boundWorkspace?: string }).boundWorkspace;
    const res = await request(h.app)
      .get('/stat?path=a.txt')
      .set('Host', loopbackHost());
    expect(res.status).toBe(500);
    expect(res.body.errorKind).toBe('internal_error');
    expect(JSON.stringify(res.body)).not.toContain(h.workspace);
  });

  it('returns 400 symlink_escape when target points outside the workspace', async () => {
    const outside = path.join(h.scratch, 'evil.txt');
    await fsp.writeFile(outside, 'x');
    await fsp.symlink(outside, path.join(h.workspace, 'leak.txt'), 'file');
    const res = await request(h.app)
      .get('/stat?path=leak.txt')
      .set('Host', loopbackHost());
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('symlink_escape');
  });
});

// 【補足】GET /list（ディレクトリ一覧）の検証。各エントリは name / kind / ignored を持ち、path は
// 持たない。無視ルールに該当するエントリは既定で除外され、includeIgnored=1 で含まれる。
describe('GET /list', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => teardown(h));

  it('lists entries with name + kind + ignored, no path field', async () => {
    await fsp.writeFile(path.join(h.workspace, 'a.txt'), '');
    await fsp.mkdir(path.join(h.workspace, 'sub'));
    const res = await request(h.app)
      .get('/list?path=.')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.body.kind).toBe('list');
    expect(res.body.path).toBe('.');
    expect(res.body.truncated).toBe(false);
    const names = (res.body.entries as Array<{ name: string }>)
      .map((e) => e.name)
      .sort();
    expect(names).toEqual(['a.txt', 'sub']);
    for (const e of res.body.entries) {
      expect(e).toHaveProperty('name');
      expect(e).toHaveProperty('kind');
      expect(e).toHaveProperty('ignored');
      expect(e).not.toHaveProperty('path');
    }
  });

  it('drops ignored entries by default and includes them with includeIgnored=1', async () => {
    // Build the Ignore instance manually because `loadIgnoreRules`
    // is invoked at factory construction time — writing a .gitignore
    // file post-construction would be ignored. The test harness
    // resets between specs, so we get a fresh factory here.
    //
    // 日本語
    // `loadIgnoreRules` はファクトリ生成時に呼ばれるので、Ignore インスタンスは手動で組み立てる —
    // 生成後に .gitignore を書いても反映されない。テストハーネスはテストごとに作り直されるので、
    // ここで新しいファクトリを得る（beforeEach で作ったものは破棄して作り直す）。
    await teardown(h);
    h = await makeHarness({ ignore: new Ignore().add(['secret.txt']) });
    await fsp.writeFile(path.join(h.workspace, 'public.txt'), 'p');
    await fsp.writeFile(path.join(h.workspace, 'secret.txt'), 's');

    const filtered = await request(h.app)
      .get('/list?path=.')
      .set('Host', loopbackHost());
    const filteredNames = (
      filtered.body.entries as Array<{ name: string }>
    ).map((e) => e.name);
    expect(filteredNames).not.toContain('secret.txt');
    expect(filteredNames).toContain('public.txt');

    const all = await request(h.app)
      .get('/list?path=.&includeIgnored=1')
      .set('Host', loopbackHost());
    const allNames = (all.body.entries as Array<{ name: string }>)
      .map((e) => e.name)
      .sort();
    expect(allNames).toContain('secret.txt');
    expect(allNames).toContain('public.txt');
  });

  it('returns 400 parse_error when listing a regular file', async () => {
    await fsp.writeFile(path.join(h.workspace, 'a.txt'), '');
    const res = await request(h.app)
      .get('/list?path=a.txt')
      .set('Host', loopbackHost());
    // ENOTDIR maps to parse_error per fs/errors.ts
    // （fs/errors.ts の対応表により、ENOTDIR（ディレクトリでない）は parse_error に変換される。）
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('parse_error');
  });
});

// 【補足】GET /glob（パターン検索）の検証。結果はワークスペース相対パスで返り、truncated は
// 「本当に上限を超える一致があったか」を正しく表すこと、無視ルール・cwd の扱い、不正入力の拒否を確認する。
describe('GET /glob', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => teardown(h));

  // 【補足】下層のファイルシステム（境界層）の glob が「探索が不完全だった」（truncated: true）と
  // 報告した場合、件数が上限未満でもレスポンスの truncated が true になること。
  // factory.forRequest をスパイし、glob だけを差し替えたオブジェクトを返させて模擬している。
  it('reports an incomplete boundary search even below the result cap', async () => {
    await fsp.writeFile(path.join(h.workspace, 'visible.ts'), '');
    const factory = h.app.locals['fsFactory'] as WorkspaceFileSystemFactory;
    const forRequest = factory.forRequest.bind(factory);
    const visible = await forRequest({ route: 'test' }).resolve(
      'visible.ts',
      'glob',
    );
    const spy = vi.spyOn(factory, 'forRequest').mockImplementation((ctx) => ({
      ...forRequest(ctx),
      glob: async () => Object.assign([visible], { truncated: true }),
    }));
    try {
      const res = await request(h.app)
        .get('/glob?pattern=*.ts&maxResults=10')
        .set('Host', loopbackHost());
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        matches: ['visible.ts'],
        count: 1,
        truncated: true,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('returns workspace-relative match paths', async () => {
    await fsp.writeFile(path.join(h.workspace, 'one.ts'), '');
    await fsp.writeFile(path.join(h.workspace, 'two.ts'), '');
    await fsp.writeFile(path.join(h.workspace, 'README.md'), '');
    const res = await request(h.app)
      .get('/glob?pattern=*.ts')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.body.kind).toBe('glob');
    expect(res.body.pattern).toBe('*.ts');
    expect(res.body.matches.sort()).toEqual(['one.ts', 'two.ts']);
    expect(res.body.count).toBe(2);
    for (const m of res.body.matches) {
      expect(path.isAbsolute(m)).toBe(false);
      expect(m.startsWith('..')).toBe(false);
    }
  });

  it('returns 400 parse_error for ".." escape patterns', async () => {
    const res = await request(h.app)
      .get('/glob?pattern=../**')
      .set('Host', loopbackHost());
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('parse_error');
  });

  it('reports truncated=false when match count equals maxResults exactly', async () => {
    // Probe-then-trim: pre-fixup the route inferred `truncated` from
    // `length === maxResults`, false-positive when the workspace
    // happens to hold exactly N matches. After the fixup the
    // boundary probes `cap + 1` so `truncated` is only true when
    // there really were more matches.
    //
    // 日本語
    // 「1 件多く探してから切り詰める」方式: 修正前のルートは `length === maxResults` から `truncated` を
    // 推定しており、ワークスペースにちょうど N 件の一致がある場合に誤って true になっていた。修正後は
    // 境界層が `cap + 1` 件まで探すので、`truncated` は実際にそれ以上の一致があったときだけ true になる。
    await fsp.writeFile(path.join(h.workspace, 'a.ts'), '');
    await fsp.writeFile(path.join(h.workspace, 'b.ts'), '');
    await fsp.writeFile(path.join(h.workspace, 'c.ts'), '');
    const res = await request(h.app)
      .get('/glob?pattern=*.ts&maxResults=3')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(3);
    expect(res.body.truncated).toBe(false);
  });

  it('reports truncated=true when boundary saw more matches than maxResults', async () => {
    for (const name of ['a.ts', 'b.ts', 'c.ts', 'd.ts']) {
      await fsp.writeFile(path.join(h.workspace, name), '');
    }
    const res = await request(h.app)
      .get('/glob?pattern=*.ts&maxResults=2')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(2);
    expect(res.body.truncated).toBe(true);
  });

  it('normalizes a root match to "." instead of empty string', async () => {
    // `pattern=.` resolves to the workspace itself; `path.relative`
    // returns "" but the response shape expects "." (matches
    // /file/list/stat). The route uses the shared
    // `workspaceRelative` helper to normalize.
    //
    // 日本語
    // `pattern=.` はワークスペース自体に解決される。`path.relative` は "" を返すが、レスポンス形式では
    // "." が期待される（/file・/list・/stat と同じ）。ルートは共通の `workspaceRelative` ヘルパーで
    // 正規化している。
    const res = await request(h.app)
      .get('/glob?pattern=.')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.body.matches).toContain('.');
    for (const m of res.body.matches) {
      expect(m).not.toBe('');
      expect(typeof m).toBe('string');
    }
  });

  it('drops ignored glob matches by default and includes them with includeIgnored=1', async () => {
    await teardown(h);
    h = await makeHarness({ ignore: new Ignore().add(['secret.ts']) });
    await fsp.writeFile(path.join(h.workspace, 'public.ts'), '');
    await fsp.writeFile(path.join(h.workspace, 'secret.ts'), '');

    const filtered = await request(h.app)
      .get('/glob?pattern=*.ts')
      .set('Host', loopbackHost());
    expect(filtered.status).toBe(200);
    expect(filtered.body.matches).toContain('public.ts');
    expect(filtered.body.matches).not.toContain('secret.ts');

    const all = await request(h.app)
      .get('/glob?pattern=*.ts&includeIgnored=1')
      .set('Host', loopbackHost());
    expect(all.status).toBe(200);
    expect(all.body.matches.sort()).toEqual(['public.ts', 'secret.ts']);
  });

  // 【補足】cwd=sub を指定すると検索範囲がそのサブディレクトリに限定されるが、返るパスは
  // ワークスペースルートからの相対（sub/inside.ts）であること。
  it('scopes glob matches to cwd', async () => {
    await fsp.mkdir(path.join(h.workspace, 'sub'));
    await fsp.writeFile(path.join(h.workspace, 'root.ts'), '');
    await fsp.writeFile(path.join(h.workspace, 'sub', 'inside.ts'), '');
    const res = await request(h.app)
      .get('/glob?pattern=*.ts&cwd=sub')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.body.cwd).toBe('sub');
    expect(res.body.matches).toEqual(['sub/inside.ts']);
  });

  it('returns 400 parse_error when maxResults is malformed', async () => {
    const res = await request(h.app)
      .get('/glob?pattern=*&maxResults=zero')
      .set('Host', loopbackHost());
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('parse_error');
  });
});

// 【補足】クライアントが機能の有無を判断できるよう、/capabilities の features にファイル系機能が
// 並び、limits にアップロード上限（MAX_UPLOAD_BYTES = 50MiB）が載ることを検証する。
describe('capability advertisement', () => {
  it('advertises workspace file capabilities on /capabilities', async () => {
    const h = await makeHarness();
    try {
      const res = await request(h.app)
        .get('/capabilities')
        .set('Host', loopbackHost());
      expect(res.status).toBe(200);
      expect(res.body.features).toContain('workspace_file_read');
      expect(res.body.features).toContain('workspace_file_bytes');
      expect(res.body.features).toContain('workspace_file_write');
      expect(res.body.features).toContain('workspace_file_upload');
      // The upload byte cap is advertised alongside the feature.
      // （アップロードのバイト上限も、機能と一緒に広告される。）
      expect(res.body.limits?.maxWorkspaceFileUploadBytes).toBe(
        50 * 1024 * 1024,
      );
    } finally {
      await teardown(h);
    }
  });
});

// The artifact metadata that `write_file` returns for successful writes names a
// `workspacePath`, and this route later resolves that exact string. Producer and
// consumer live in different packages, each with its own notion of what the path
// is relative to — `write_file` starts from the session cwd, the route resolves
// against the bound workspace root. They agree for an ordinary session and
// drifted apart for a worktree one, where every artifact preview 404'd. Neither
// side's unit tests could catch that: both were internally consistent. These pin
// the round trip instead, over real HTTP.
//
// 日本語
// `write_file` が書き込み成功時に返すアーティファクトのメタデータには `workspacePath` が含まれ、
// このルートは後でその文字列をそのまま解決する。生産側と消費側は別パッケージにあり、パスが何に対する
// 相対かの考え方がそれぞれ異なる — `write_file` はセッションの cwd を起点にし、ルートはバインドされた
// ワークスペースのルートに対して解決する。通常のセッションでは両者が一致するが、worktree セッションでは
// ずれてしまい、すべてのアーティファクトのプレビューが 404 になっていた。どちらの単体テストもそれを
// 検出できなかった（それぞれ内部的には一貫していたため）。そこでここでは、実際の HTTP 越しに往復
// （round trip）を固定する。
describe('artifact workspacePath contract (write_file ⇄ GET /file)', () => {
  const ARTIFACT = '<!doctype html><h1>Quarterly Chart</h1>';

  /** The workspacePath emitted by the real producer. （本物の生産側（core）が出力する workspacePath を得る） */
  // 【補足】core の buildRecordArtifactReminder()（LLM へのリマインダー文字列）から workspacePath を
  // 正規表現で取り出し、buildWorkspaceArtifactMetadata() のメタデータと一致することも確認してから返す。
  // Config は必要な 2 メソッドだけを持つ最小スタブ。
  function emittedWorkspacePath(sessionCwd: string, filePath: string): string {
    const config = {
      isRecordArtifactEnabled: () => true,
      getTargetDir: () => sessionCwd,
    } as unknown as Config;
    const reminder = buildRecordArtifactReminder(config, filePath);
    const match = /workspacePath "([^"]+)"/.exec(reminder ?? '');
    if (!match?.[1]) {
      throw new Error(`no workspacePath in reminder: ${reminder ?? 'null'}`);
    }
    const artifact = buildWorkspaceArtifactMetadata(config, filePath);
    expect(artifact?.workspacePath).toBe(match[1]);
    return match[1];
  }

  it('round-trips an artifact written by an ordinary session', async () => {
    const h = await makeHarness();
    try {
      const filePath = path.join(h.workspace, 'report.html');
      await fsp.writeFile(filePath, ARTIFACT);

      const workspacePath = emittedWorkspacePath(h.workspace, filePath);
      expect(workspacePath).toBe('report.html');

      const res = await request(h.app)
        .get('/file')
        .query({ path: workspacePath })
        .set('Host', loopbackHost());
      expect(res.status).toBe(200);
      expect(res.body.content).toBe(ARTIFACT);
    } finally {
      await teardown(h);
    }
  });

  it('round-trips an artifact written inside a worktree session', async () => {
    const h = await makeHarness();
    try {
      // A worktree session's cwd is <workspace>/.qwen/worktrees/<slug>, but the
      // route only ever resolves against <workspace>. A path relative to the
      // session cwd ("report.html") would resolve to <workspace>/report.html —
      // a different file, or none at all.
      // （worktree セッションの cwd は <workspace>/.qwen/worktrees/<slug> だが、ルートは常に <workspace>
      // に対して解決する。セッション cwd からの相対パス（"report.html"）だと <workspace>/report.html に
      // 解決されてしまい、別のファイルを指すか、何も無い。）
      const sessionCwd = path.join(
        h.workspace,
        '.qwen',
        'worktrees',
        'my-feature',
      );
      await fsp.mkdir(sessionCwd, { recursive: true });
      const filePath = path.join(sessionCwd, 'report.html');
      await fsp.writeFile(filePath, ARTIFACT);

      const workspacePath = emittedWorkspacePath(sessionCwd, filePath);
      expect(workspacePath).toBe('.qwen/worktrees/my-feature/report.html');

      const res = await request(h.app)
        .get('/file')
        .query({ path: workspacePath })
        .set('Host', loopbackHost());
      expect(res.status).toBe(200);
      expect(res.body.content).toBe(ARTIFACT);
    } finally {
      await teardown(h);
    }
  });

  it('does not silently read a same-named file at the workspace root', async () => {
    const h = await makeHarness();
    try {
      // The failure this guards is worse than a 404: with an unrelated
      // report.html sitting at the root, a session-cwd-relative path resolves
      // to it and the preview shows the WRONG artifact with a 200.
      // （ここで防ぎたい失敗は 404 より悪い: ルートに無関係な report.html があると、セッション cwd 相対の
      // パスがそれに解決され、プレビューが「間違った」アーティファクトを 200 で表示してしまう。）
      await fsp.writeFile(
        path.join(h.workspace, 'report.html'),
        '<!doctype html><h1>UNRELATED ROOT FILE</h1>',
      );
      const sessionCwd = path.join(
        h.workspace,
        '.qwen',
        'worktrees',
        'my-feature',
      );
      await fsp.mkdir(sessionCwd, { recursive: true });
      const filePath = path.join(sessionCwd, 'report.html');
      await fsp.writeFile(filePath, ARTIFACT);

      const res = await request(h.app)
        .get('/file')
        .query({ path: emittedWorkspacePath(sessionCwd, filePath) })
        .set('Host', loopbackHost());
      expect(res.status).toBe(200);
      expect(res.body.content).toBe(ARTIFACT);
      expect(res.body.content).not.toContain('UNRELATED ROOT FILE');
    } finally {
      await teardown(h);
    }
  });
});

// 【補足】上と同じ契約を record_artifact ツール（RecordArtifactTool）側でも検証する。こちらは
// ツールを実際に build().execute() して、返された artifacts[0].workspacePath を GET /file で読む。
// cwd 相対・worktree 内・ワークスペース絶対パスの各入力が、すべてワークスペースルート相対に
// 変換されることを確認する。
describe('artifact workspacePath contract (record_artifact ⇄ GET /file)', () => {
  const ARTIFACT = 'name,value\norders,12\n';
  const signal = new AbortController().signal;

  // 【補足】指定 cwd のセッションとして record_artifact を実行し、記録された workspacePath を返すヘルパー。
  async function recordedWorkspacePath(
    sessionCwd: string,
    workspacePath: string,
  ): Promise<string> {
    const tool = new RecordArtifactTool(
      makeFakeConfig({ targetDir: sessionCwd, cwd: sessionCwd }),
    );
    const result = await tool
      .build({
        title: 'Recorded report',
        workspacePath,
      })
      .execute(signal);
    const recorded = result.artifacts?.[0]?.workspacePath;
    if (!recorded) {
      throw new Error(
        `record_artifact did not return workspacePath: ${String(result.llmContent)}`,
      );
    }
    return recorded;
  }

  it('round-trips a cwd-relative file recorded in an ordinary session', async () => {
    const h = await makeHarness();
    try {
      await fsp.writeFile(path.join(h.workspace, 'report.csv'), ARTIFACT);

      const workspacePath = await recordedWorkspacePath(
        h.workspace,
        'report.csv',
      );
      expect(workspacePath).toBe('report.csv');

      const res = await request(h.app)
        .get('/file')
        .query({ path: workspacePath })
        .set('Host', loopbackHost());
      expect(res.status).toBe(200);
      expect(res.body.content).toBe(ARTIFACT);
    } finally {
      await teardown(h);
    }
  });

  it('round-trips a file recorded inside a worktree session', async () => {
    const h = await makeHarness();
    try {
      const sessionCwd = path.join(
        h.workspace,
        '.qwen',
        'worktrees',
        'my-feature',
      );
      await fsp.mkdir(sessionCwd, { recursive: true });
      await fsp.writeFile(path.join(sessionCwd, 'report.csv'), ARTIFACT);

      const workspacePath = await recordedWorkspacePath(
        sessionCwd,
        'report.csv',
      );
      expect(workspacePath).toBe('.qwen/worktrees/my-feature/report.csv');

      const res = await request(h.app)
        .get('/file')
        .query({ path: workspacePath })
        .set('Host', loopbackHost());
      expect(res.status).toBe(200);
      expect(res.body.content).toBe(ARTIFACT);
    } finally {
      await teardown(h);
    }
  });

  it('round-trips a workspace-absolute file recorded from a worktree session', async () => {
    const h = await makeHarness();
    try {
      await fsp.mkdir(path.join(h.workspace, 'docs'), { recursive: true });
      const abs = path.join(h.workspace, 'docs/review.md');
      await fsp.writeFile(abs, ARTIFACT);
      const sessionCwd = path.join(
        h.workspace,
        '.qwen',
        'worktrees',
        'my-feature',
      );
      await fsp.mkdir(sessionCwd, { recursive: true });

      const workspacePath = await recordedWorkspacePath(sessionCwd, abs);
      expect(workspacePath).toBe('docs/review.md');

      const res = await request(h.app)
        .get('/file')
        .query({ path: workspacePath })
        .set('Host', loopbackHost());
      expect(res.status).toBe(200);
      expect(res.body.content).toBe(ARTIFACT);
    } finally {
      await teardown(h);
    }
  });

  it('does not let a worktree recording open a same-named file at the workspace root', async () => {
    const h = await makeHarness();
    try {
      await fsp.writeFile(
        path.join(h.workspace, 'report.csv'),
        'name,value\nUNRELATED,1\n',
      );
      const sessionCwd = path.join(
        h.workspace,
        '.qwen',
        'worktrees',
        'my-feature',
      );
      await fsp.mkdir(sessionCwd, { recursive: true });
      await fsp.writeFile(path.join(sessionCwd, 'report.csv'), ARTIFACT);

      const workspacePath = await recordedWorkspacePath(
        sessionCwd,
        'report.csv',
      );
      const res = await request(h.app)
        .get('/file')
        .query({ path: workspacePath })
        .set('Host', loopbackHost());
      expect(res.status).toBe(200);
      expect(res.body.content).toBe(ARTIFACT);
      expect(res.body.content).not.toContain('UNRELATED');
    } finally {
      await teardown(h);
    }
  });
});
