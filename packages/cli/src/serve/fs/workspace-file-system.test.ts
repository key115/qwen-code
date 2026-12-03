/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fsp, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { Ignore, StandardFileSystemService } from '@qwen-code/qwen-code-core';
import { encodeTextCursor } from './text-cursor.js';
import {
  FS_ACCESS_EVENT_TYPE,
  FS_DENIED_EVENT_TYPE,
  createWorkspaceFileSystemFactory,
  resolveNewFileModeBits,
  type NewFileModePolicy,
  type ResolvedPath,
  type WorkspaceFileSystem,
  type WorkspaceFileSystemFactory,
} from './index.js';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import { canonicalizeWorkspace } from './paths.js';
import { isFsError } from './errors.js';
import { PathMutexRegistry } from './path-mutex-registry.js';
import { arePermissionBitsEnforced } from '../../test-utils/permission-bits.js';

// 【補足】このファイルの役割: workspace-file-system.ts（`qwen serve` のローカル版ファイルシステム境界）の
// 統合寄りの単体テスト。WorkspaceFileSystem は、HTTP クライアント（Web UI や IDE 連携など）からの
// ファイル読み書き要求を受ける唯一の窓口で、次をまとめて担う:
//   - パス解決（paths.ts）: ワークスペース外・シンボリックリンク経由の脱出を拒否
//   - ポリシー（policy.ts）: 信頼ゲート、サイズ上限、バイナリ判定、.gitignore 系の無視ルール
//   - テキスト処理: エンコーディング判定（UTF-8/UTF-16/BOM）、改行コード、行単位のページング（カーソル）
//   - 書き込み: アトミック書き込み（一時ファイル + rename）、楽観的ロック（expectedHash）、パスごとの排他
//   - 監査（audit.ts）: 成功時 fs.access / 失敗時 fs.denied イベントの発行
// 呼び出し元は packages/cli/src/serve/server/fs-factory.ts（createWorkspaceFileSystemFactory で生成）で、
// HTTP ルート（acp-http/dispatch.ts など）が forRequest() でリクエスト単位のインスタンスを得て使う。
// テストはすべて一時ディレクトリに実ファイルを作って行う（OS の realpath・権限・rename の挙動を
// そのまま検証するため、fs はモックしない）。
//
// 【補足】Harness はテストごとの作業環境一式。factory（ファクトリー）、fs（リクエスト単位の境界）、
// events（発行された監査イベントの記録先）、workspace（正規化済みワークスペースのパス）、
// scratch（ワークスペースの親の一時ディレクトリ。ワークスペース「外」のファイル置き場にも使う）。
interface Harness {
  factory: WorkspaceFileSystemFactory;
  fs: WorkspaceFileSystem;
  events: BridgeEvent[];
  workspace: string;
  scratch: string;
}

// 【補足】単一ルートのワークスペースを持つ Harness を作る。opts で信頼状態・無視ルール・生パス監査・
// 世代ガード（ランタイムが閉じたら操作を拒否するフック）・新規ファイルのパーミッション方針・
// パスロック（PathMutexRegistry）を差し替えられる。未指定なら trusted=true。
// `opts?.trusted ?? true` の `?.` はオプショナルチェーン（opts が undefined でも例外にしない）、
// `??` は null/undefined のときだけ右辺を使う演算子（Java の Optional.orElse に近い）。
async function makeHarness(opts?: {
  trusted?: boolean;
  ignore?: Ignore;
  includeRawPaths?: boolean;
  generationGuard?: { assertOpen(): void };
  newFileMode?: NewFileModePolicy;
  pathLocks?: PathMutexRegistry;
}): Promise<Harness> {
  const scratch = await fsp.mkdtemp(
    path.join(os.tmpdir(), `qwen-wfs-${randomBytes(4).toString('hex')}-`),
  );
  const wsDir = path.join(scratch, 'ws');
  await fsp.mkdir(wsDir);
  const workspace = canonicalizeWorkspace(wsDir);
  const events: BridgeEvent[] = [];
  const factory = createWorkspaceFileSystemFactory({
    boundWorkspaces: [workspace],
    trusted: opts?.trusted ?? true,
    emit: (e) => events.push(e),
    ignore: opts?.ignore,
    includeRawPaths: opts?.includeRawPaths,
    generationGuard: opts?.generationGuard,
    newFileMode: opts?.newFileMode,
    pathLocks: opts?.pathLocks,
  });
  const fs = factory.forRequest({
    originatorClientId: 'client-x',
    sessionId: 'sess-1',
    route: 'TEST /op',
  });
  return { factory, fs, events, workspace, scratch };
}

// 【補足】ワークスペースルートが 2 つ（primary と second）ある Harness を作る。setup コールバックで、
// 正規化（canonicalize）前の生ディレクトリにファイルやシンボリックリンクを仕込める。
// 戻り値の型 `Harness & { secondWorkspace: string }` は交差型（intersection type）で、
// Harness のフィールドに secondWorkspace を足した型を表す。
async function makeMultiRootHarness(
  setup?: (primaryDir: string, secondDir: string) => Promise<void>,
): Promise<
  Harness & {
    secondWorkspace: string;
  }
> {
  const scratch = await fsp.mkdtemp(
    path.join(os.tmpdir(), `qwen-wfs-${randomBytes(4).toString('hex')}-`),
  );
  const primaryDir = path.join(scratch, 'primary');
  const secondDir = path.join(scratch, 'second');
  await fsp.mkdir(primaryDir);
  await fsp.mkdir(secondDir);
  await setup?.(primaryDir, secondDir);
  const workspace = canonicalizeWorkspace(primaryDir);
  const secondWorkspace = canonicalizeWorkspace(secondDir);
  const events: BridgeEvent[] = [];
  const factory = createWorkspaceFileSystemFactory({
    boundWorkspaces: [workspace, secondWorkspace],
    trusted: true,
    emit: (e) => events.push(e),
  });
  const fs = factory.forRequest({
    originatorClientId: 'client-x',
    sessionId: 'sess-1',
    route: 'TEST /op',
  });
  return { factory, fs, events, workspace, secondWorkspace, scratch };
}

async function teardown(h: Harness): Promise<void> {
  await fsp.rm(h.scratch, { recursive: true, force: true });
}

// 【補足】実装が返すハッシュ表記（'sha256:' + 16 進ダイジェスト全体）を独立に計算するヘルパー。
// 戻り値型 `sha256:${string}` はテンプレートリテラル型で、「'sha256:' で始まる文字列」だけを許す型。
// このハッシュは条件付き書き込み（expectedHash による楽観的ロック）に使われる。
function rawHash(data: string | Buffer): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(data).digest('hex')}`;
}

// 【補足】resolve（パス解決）と stat（メタ情報取得）の基本動作。resolve 単体では成功監査を出さず、
// 失敗時だけ fs.denied を出すことを確認する。
describe('WorkspaceFileSystem - resolve and stat', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => {
    await teardown(h);
  });

  it('resolves an existing path and emits no audit on resolve alone', async () => {
    const target = path.join(h.workspace, 'a.txt');
    await fsp.writeFile(target, 'x');
    const r = await h.fs.resolve('a.txt', 'read');
    expect(r).toBeTruthy();
    expect(
      h.events.filter((e) => e.type === FS_ACCESS_EVENT_TYPE),
    ).toHaveLength(0);
  });

  it('records fs.denied when resolve fails', async () => {
    await expect(h.fs.resolve('../escape', 'read')).rejects.toBeDefined();
    const denied = h.events.filter((e) => e.type === FS_DENIED_EVENT_TYPE);
    expect(denied).toHaveLength(1);
    expect(denied[0].data).toMatchObject({
      errorKind: 'path_outside_workspace',
    });
  });

  it('stat returns kind/sizeBytes/modifiedMs and emits fs.access', async () => {
    const target = path.join(h.workspace, 'b.txt');
    await fsp.writeFile(target, 'hi');
    const r = await h.fs.resolve('b.txt', 'stat');
    const st = await h.fs.stat(r);
    expect(st.kind).toBe('file');
    expect(st.sizeBytes).toBe(2);
    expect(st.modifiedMs).toBeGreaterThan(0);
    expect(h.events.find((e) => e.type === FS_ACCESS_EVENT_TYPE)).toBeDefined();
  });
});

// 【補足】readText（テキスト読み込み）のテスト群。主な観点:
//   1. サイズ上限: 窓指定なしで上限超なら file_too_large、maxBytes/line/limit 指定なら部分的に返す
//   2. エンコーディング: UTF-16 などを UTF-8 に変換した結果のバイト数で上限を守る、文字化け（U+FFFD）を出さない
//   3. 改行コード: CRLF ファイルはどのページでも lineEnding='crlf' と一貫して報告する
//   4. カーソル（nextCursor）によるページングで、大きなファイルを分割取得して正確に再構成できる
//   5. ハッシュ: ファイル全体を読んだときだけ hash を返す（部分読み込みでは誤解を招くため返さない）
describe('WorkspaceFileSystem - readText', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => teardown(h));

  it('reads small text and reports lineEnding', async () => {
    const target = path.join(h.workspace, 'plain.txt');
    await fsp.writeFile(target, 'hello\nworld\n');
    const r = await h.fs.resolve('plain.txt', 'read');
    const out = await h.fs.readText(r);
    expect(out.content).toBe('hello\nworld\n');
    expect(out.meta.lineEnding).toBe('lf');
    expect(out.meta.sizeBytes).toBe(12);
    expect(out.meta.hash).toBe(rawHash('hello\nworld\n'));
    expect(out.meta.truncated).toBeUndefined();
  });

  it('truncates content above maxBytes and sets meta.truncated', async () => {
    const big = path.join(h.workspace, 'big.txt');
    const content = 'a'.repeat(2048);
    await fsp.writeFile(big, content);
    const r = await h.fs.resolve('big.txt', 'read');
    const out = await h.fs.readText(r, { maxBytes: 1024 });
    expect(out.meta.truncated).toBe(true);
    expect(out.content.length).toBeLessThanOrEqual(1024);
  });

  // 【補足】UTF-16LE（BOM 0xFF 0xFE 付き）の「中」は 2 バイトだが、UTF-8 に変換すると 3 バイトに膨らむ。
  // 上限は「元ファイルのバイト数」ではなく「返す UTF-8 のバイト数」で守る必要があることを検証する。
  // 前半: 82 バイトのファイルを maxBytes=100 で読むと、変換後 120 バイトになるので 99 バイト（33 文字）で
  // 切り、文字の途中で切って置換文字 U+FFFD を混ぜないこと。後半: 既定の上限でも同じことが成り立つこと。
  it('caps decoded UTF-8 bytes when a smaller source encoding expands', async () => {
    const smallTarget = path.join(h.workspace, 'expanded-small.txt');
    const smallRaw = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('中'.repeat(40), 'utf16le'),
    ]);
    expect(smallRaw.length).toBe(82);
    await fsp.writeFile(smallTarget, smallRaw);
    const smallResolved = await h.fs.resolve('expanded-small.txt', 'read');
    const small = await h.fs.readText(smallResolved, { maxBytes: 100 });
    expect(Buffer.byteLength(small.content)).toBe(99);
    expect(small.content).not.toContain('\uFFFD');
    expect(small.meta.encoding).toBe('utf-16le');
    expect(small.meta.truncated).toBe(true);

    const defaultTarget = path.join(h.workspace, 'expanded-default.txt');
    const defaultRaw = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('中'.repeat(100_000), 'utf16le'),
    ]);
    const maxReadBytes = (await import('./policy.js')).MAX_READ_BYTES;
    expect(defaultRaw.length).toBeLessThan(maxReadBytes);
    await fsp.writeFile(defaultTarget, defaultRaw);
    const defaultResolved = await h.fs.resolve('expanded-default.txt', 'read');
    const expanded = await h.fs.readText(defaultResolved);
    expect(Buffer.byteLength(expanded.content)).toBeLessThanOrEqual(
      maxReadBytes,
    );
    expect(expanded.content).not.toContain('\uFFFD');
    expect(expanded.meta.truncated).toBe(true);
  });

  it('throws file_too_large for an oversized read with no window argument', async () => {
    const big = path.join(h.workspace, 'huge.txt');
    const bytes = (await import('./policy.js')).MAX_READ_BYTES + 1;
    await fsp.writeFile(big, 'a'.repeat(bytes));
    const r = await h.fs.resolve('huge.txt', 'read');
    const err = await h.fs.readText(r).catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('file_too_large');
    // Audit was recorded for the denial (P0 silent-failure fix).
    // 拒否についても監査が記録されている（P0 の「黙って失敗する」問題の修正）。
    const denied = h.events.find((e) => e.type === FS_DENIED_EVENT_TYPE);
    expect(denied).toBeDefined();
    expect((denied!.data as { errorKind: string }).errorKind).toBe(
      'file_too_large',
    );
  });

  it('serves oversized text for any explicit window argument, not just limit', async () => {
    // `maxBytes` and `line` bound the response just as much as `limit` does;
    // refusing them while admitting a deep `line` had the cost model backwards.
    // `maxBytes` と `line` も `limit` と同じくらい応答サイズを制限する。それらを拒否しつつ深い `line` を
    // 許していたのでは、コストの考え方があべこべだった。
    // 【補足】つまり窓（範囲）の指定が 1 つでもあれば、上限超のファイルでも部分的に返す。部分読み込みなので
    // hash は返さず、maxBytes で切った場合は（行境界でないため）nextCursor も返さない。
    const big = path.join(h.workspace, 'huge-window.txt');
    const maxReadBytes = (await import('./policy.js')).MAX_READ_BYTES;
    const line = `${'a'.repeat(99)}\n`;
    await fsp.writeFile(big, line.repeat(Math.ceil(maxReadBytes / 100) + 10));
    const r = await h.fs.resolve('huge-window.txt', 'read');

    const capped = await h.fs.readText(r, { maxBytes: 1024 });
    expect(Buffer.byteLength(capped.content)).toBeLessThanOrEqual(1024);
    expect(capped.meta.truncated).toBe(true);
    expect(capped.meta.hasMore).toBe(true);
    expect(capped.meta.nextCursor).toBeUndefined();
    expect(capped.meta.hash).toBeUndefined();

    const fromLine = await h.fs.readText(r, { line: 2 });
    expect(fromLine.content.startsWith('a'.repeat(99))).toBe(true);
    expect(Buffer.byteLength(fromLine.content)).toBeLessThanOrEqual(
      maxReadBytes,
    );
    expect(fromLine.meta.truncated).toBe(true);
  });

  // 【補足】指定行を探すには先頭から改行を数えて走査する必要がある。走査量が MAX_TEXT_SCAN_BYTES を
  // 超えるほど深い line 指定は、黙って重い全走査をする代わりに file_too_large で拒否し、
  // hint で readBytes（バイト範囲読み込み）を案内することを検証する。
  it('refuses a line offset beyond MAX_TEXT_SCAN_BYTES', async () => {
    const { MAX_TEXT_SCAN_BYTES } = await import('./policy.js');
    const big = path.join(h.workspace, 'deep-offset.txt');
    const line = `${'a'.repeat(99)}\n`;
    const lineCount = Math.ceil((MAX_TEXT_SCAN_BYTES / 100) * 1.5);
    await fsp.writeFile(big, line.repeat(lineCount));
    const r = await h.fs.resolve('deep-offset.txt', 'read');

    // A shallow window on the same file is still cheap and still works.
    // 同じファイルでも浅い範囲の読み込みは安価なので、引き続き動く。
    const head = await h.fs.readText(r, { limit: 2 });
    expect(head.content.split('\n')).toHaveLength(2);

    // The deep one is refused rather than silently costing a full scan.
    // 深い位置の指定は、黙って全走査のコストを払うのではなく拒否される。
    const err = await h.fs
      .readText(r, { line: lineCount - 5, limit: 2 })
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('file_too_large');
    expect((err as { hint?: string }).hint).toMatch(/readBytes/);
  });

  it('reports the same lineEnding on every page of a CRLF file', async () => {
    // A one-line slice arrives as text ending in '\r' — the '\n' was consumed
    // as its terminator — so detecting on the slice would call page 1 'lf'
    // while the cursor path called page 2 'crlf', for one file.
    // 1 行だけの切り出しは '\r' で終わるテキストになる（'\n' は行の終端として消費されるため）。
    // そのため切り出した部分で判定すると、同じファイルなのに 1 ページ目は 'lf'、カーソル経由の 2 ページ目は
    // 'crlf' と報告されてしまう。【補足】切り出した文字列だけでなく、行の終端（CRLF の組）を基準に判定して
    // 同じファイルの全ページで一貫させる。
    const target = path.join(h.workspace, 'crlf-pages.txt');
    await fsp.writeFile(target, 'aa\r\nbb\r\ncc\r\n');
    const r = await h.fs.resolve('crlf-pages.txt', 'read');

    const first = await h.fs.readText(r, { limit: 1 });
    expect(first.content).toBe('aa\r');
    expect(first.meta.lineEnding).toBe('crlf');

    const second = await h.fs.readText(r, {
      cursor: first.meta.nextCursor!,
      limit: 1,
    });
    expect(second.content).toBe('bb\r');
    expect(second.meta.lineEnding).toBe('crlf');

    const trunc = await h.fs.readText(r, { maxBytes: 3 });
    expect(trunc.content).toBe('aa\r');
    expect(trunc.meta.truncated).toBe(true);
    expect(trunc.meta.lineEnding).toBe('crlf');
  });

  it('keeps an unterminated CRLF tail page consistent with page one', async () => {
    // The tail page holds only `bb` — no terminator to test — so detection
    // must come from the CRLF pair the cursor resumed after, or the two pages
    // of one file disagree, the exact symptom fixed above.
    // 末尾ページは `bb` だけで、判定に使える終端（改行）が無い。したがって判定はカーソルが再開した直前の
    // CRLF の組から行わなければならない。そうしないと同じファイルの 2 ページで報告が食い違う
    // （上のテストで修正したのとまったく同じ症状）。
    const target = path.join(h.workspace, 'crlf-no-final.txt');
    await fsp.writeFile(target, 'aa\r\nbb');
    const r = await h.fs.resolve('crlf-no-final.txt', 'read');

    const first = await h.fs.readText(r, { limit: 1 });
    expect(first.content).toBe('aa\r');
    expect(first.meta.lineEnding).toBe('crlf');

    const tail = await h.fs.readText(r, { cursor: first.meta.nextCursor! });
    expect(tail.content).toBe('bb');
    expect(tail.meta.lineEnding).toBe('crlf');
  });

  // 【補足】上限（MAX_READ_BYTES）を超える 6000 行のログを limit=500 行ずつカーソルでページングし、
  // 全ページを連結すると元の内容と完全一致することを検証する（行の欠落・重複がないこと）。
  it('pages a large log by cursor and reassembles it exactly', async () => {
    const target = path.join(h.workspace, 'cursor-page.log');
    const lines = Array.from(
      { length: 6_000 },
      (_, index) => `row-${index + 1} ${'x'.repeat(60)}`,
    );
    const body = lines.join('\n');
    const maxReadBytes = (await import('./policy.js')).MAX_READ_BYTES;
    expect(Buffer.byteLength(body)).toBeGreaterThan(maxReadBytes);
    await fsp.writeFile(target, body);
    const r = await h.fs.resolve('cursor-page.log', 'read');

    const pages: string[] = [];
    let out = await h.fs.readText(r, { limit: 500 });
    pages.push(out.content);
    expect(out.meta.hasMore).toBe(true);
    expect(out.meta.nextCursor).toBeDefined();

    let guard = 0;
    while (out.meta.nextCursor !== undefined) {
      if (guard++ > 100) throw new Error('paging did not terminate');
      out = await h.fs.readText(r, {
        cursor: out.meta.nextCursor,
        limit: 500,
      });
      pages.push(out.content);
    }
    expect(out.meta.hasMore).toBe(false);
    expect(pages.join('\n')).toBe(body);
  });

  it('serves a cursor read of a file below MAX_READ_BYTES', async () => {
    // The dispatch must branch on `cursor` before the size check; otherwise a
    // small file lands on the snapshot path and silently returns line 0.
    // 処理の振り分け（dispatch）はサイズチェックより前に `cursor` の有無で分岐しなければならない。
    // そうしないと小さなファイルはスナップショット（全体読み込み）経路に入り、カーソルを無視して
    // 黙って先頭行から返してしまう。
    const target = path.join(h.workspace, 'small-cursor.txt');
    await fsp.writeFile(target, 'one\ntwo\nthree\nfour\n');
    const r = await h.fs.resolve('small-cursor.txt', 'read');

    const first = await h.fs.readText(r, { limit: 2 });
    expect(first.content).toBe('one\ntwo');
    expect(first.meta.nextCursor).toBeDefined();

    const second = await h.fs.readText(r, {
      cursor: first.meta.nextCursor!,
      limit: 2,
    });
    expect(second.content).toBe('three\nfour');
    expect(second.meta.hasMore).toBe(false);
    expect(second.meta.nextCursor).toBeUndefined();

    const completeSnapshot = await h.fs.readText(r, { limit: 4 });
    expect(completeSnapshot.content).toBe('one\ntwo\nthree\nfour');
    expect(completeSnapshot.meta.hasMore).toBe(false);
    expect(completeSnapshot.meta.nextCursor).toBeUndefined();
  });

  // 【補足】カーソルは encodeTextCursor({ off, size, dev, ino }) で作る不透明な文字列。off は読み始めの
  // バイト位置、size はカーソル発行時のファイルサイズ、dev/ino はファイルの実体（デバイス番号と inode）を
  // 表し、後で「同じファイルか・縮んでいないか」を確認するのに使う。
  // このテストでは、改行のない 5000 バイトの 1 行を maxBytes=100 で切った場合、hasMore=true で続きが
  // あることは報告するが、行の途中から再開するカーソルは発行しない（nextCursor なし）ことを確認する。
  it('reports remaining content when a cursor page truncates its final line', async () => {
    const target = path.join(h.workspace, 'cursor-long-final-line.txt');
    await fsp.writeFile(target, 'x'.repeat(5_000));
    const stats = await fsp.stat(target);
    const r = await h.fs.resolve('cursor-long-final-line.txt', 'read');

    const page = await h.fs.readText(r, {
      cursor: encodeTextCursor({
        off: 0,
        size: stats.size,
        dev: String(stats.dev),
        ino: String(stats.ino),
      }),
      maxBytes: 100,
    });
    expect(page.content).toBe('x'.repeat(100));
    expect(page.meta.hasMore).toBe(true);
    expect(page.meta.nextCursor).toBeUndefined();
  });

  // 【補足】ログファイルのように末尾へ追記されただけなら、発行済みのカーソルは有効なまま使える
  // （tail -f 的な読み方を可能にするため）。
  it('keeps an outstanding cursor valid across an append', async () => {
    const target = path.join(h.workspace, 'cursor-append.log');
    await fsp.writeFile(target, 'a\nb\nc\nd\n');
    const r = await h.fs.resolve('cursor-append.log', 'read');

    const first = await h.fs.readText(r, { limit: 2 });
    await fsp.appendFile(target, 'e\nf\n');

    const second = await h.fs.readText(r, {
      cursor: first.meta.nextCursor!,
      limit: 2,
    });
    expect(second.content).toBe('c\nd');
  });

  it('rejects a cursor after the file is replaced or truncated', async () => {
    const target = path.join(h.workspace, 'cursor-stale.log');
    await fsp.writeFile(target, 'a\nb\nc\nd\n');
    const r = await h.fs.resolve('cursor-stale.log', 'read');
    const first = await h.fs.readText(r, { limit: 2 });

    // Replace via write-new + rename so the inode genuinely changes.
    // 新しいファイルを書いてから rename で置き換え、inode が実際に変わるようにする。
    // 【補足】inode が変わる＝別ファイルになったので、古いカーソルの位置は意味を失う。hash_mismatch
    // （409 相当: 読み直しが必要）で拒否されることを確認する。
    const replacement = path.join(h.workspace, 'cursor-stale.new');
    await fsp.writeFile(replacement, 'z\ny\nx\nw\n');
    await fsp.rename(replacement, target);

    const err = await h.fs
      .readText(r, { cursor: first.meta.nextCursor! })
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('hash_mismatch');

    // And a shrink on a stable inode is rejected too.
    // inode が同じままでもファイルが縮んだ（truncate）場合も拒否される。
    await fsp.writeFile(target, 'a\nb\nc\nd\n');
    const fresh = await h.fs.readText(r, { limit: 2 });
    await fsp.truncate(target, 2);
    const shrunk = await h.fs
      .readText(r, { cursor: fresh.meta.nextCursor! })
      .catch((e: unknown) => e);
    expect(isFsError(shrunk)).toBe(true);
    expect((shrunk as { kind: string }).kind).toBe('hash_mismatch');
  });

  // 【補足】壊れたカーソル（空文字、base64url として不正、長すぎる）と、cursor と line の同時指定
  // （どちらから読むか曖昧）はいずれも parse_error（400）になることを確認する。
  it('rejects malformed cursors and cursor+line together', async () => {
    const target = path.join(h.workspace, 'cursor-bad.txt');
    await fsp.writeFile(target, 'a\nb\n');
    const r = await h.fs.resolve('cursor-bad.txt', 'read');

    for (const cursor of ['', 'not-base64url!!', 'x'.repeat(2_000)]) {
      const err = await h.fs.readText(r, { cursor }).catch((e: unknown) => e);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('parse_error');
    }

    const good = await h.fs.readText(r, { limit: 1 });
    const conflict = await h.fs
      .readText(r, { cursor: good.meta.nextCursor!, line: 2 })
      .catch((e: unknown) => e);
    expect(isFsError(conflict)).toBe(true);
    expect((conflict as { kind: string }).kind).toBe('parse_error');
  });

  // 【補足】off=1 のように行の途中を指すカーソルは、正規に発行されたものではありえないので parse_error。
  it('maps a cursor that points inside a line to parse_error', async () => {
    const target = path.join(h.workspace, 'cursor-mid-line.txt');
    await fsp.writeFile(target, 'alpha');
    const stats = await fsp.stat(target);
    const r = await h.fs.resolve('cursor-mid-line.txt', 'read');

    const err = await h.fs
      .readText(r, {
        cursor: encodeTextCursor({
          off: 1,
          size: stats.size,
          dev: String(stats.dev),
          ino: String(stats.ino),
        }),
      })
      .catch((e: unknown) => e);

    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('parse_error');
  });

  it('refuses a cursor read of oversized non-UTF-8 text', async () => {
    const target = path.join(h.workspace, 'cursor-utf16.txt');
    const body = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('中文日志行\n'.repeat(30_000), 'utf16le'),
    ]);
    await fsp.writeFile(target, body);
    const r = await h.fs.resolve('cursor-utf16.txt', 'read');

    const err = await h.fs
      .readText(r, {
        cursor: encodeTextCursor({
          off: 0,
          size: body.length,
          dev: '0',
          ino: '0',
        }),
      })
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    // dev/ino are placeholders, so the staleness gate fires before decoding.
    // dev/ino はダミー値なので、デコードの前に「古いカーソル」判定（staleness gate）で弾かれる。
    expect((err as { kind: string }).kind).toBe('hash_mismatch');
  });

  it('maps a cursor read of oversized non-UTF-8 text to binary_file', async () => {
    const target = path.join(h.workspace, 'cursor-utf16-real.txt');
    const body = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('中文日志行\n'.repeat(30_000), 'utf16le'),
    ]);
    await fsp.writeFile(target, body);
    const stats = await fsp.stat(target);
    const r = await h.fs.resolve('cursor-utf16-real.txt', 'read');

    const err = await h.fs
      .readText(r, {
        cursor: encodeTextCursor({
          off: 0,
          size: stats.size,
          dev: String(stats.dev),
          ino: String(stats.ino),
        }),
      })
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    // Real dev/ino clear the staleness gate, so decoding starts and the
    // non-UTF-8 content is reclassified — not `file_too_large`, which a
    // client would retry forever on.
    // 実際の dev/ino なので「古いカーソル」判定は通過し、デコードが始まって UTF-8 でない内容と判明し
    // binary_file に分類し直される。`file_too_large` にはしない。そうするとクライアントが（範囲を狭めて）
    // 永遠に再試行してしまうため。
    expect((err as { kind: string }).kind).toBe('binary_file');
    expect((err as { hint?: string }).hint).toMatch(/convert.*UTF-8/i);
  });

  // 【補足】ちょうど MAX_READ_BYTES+1 バイトのファイルに対して、limit/line 指定の行範囲はストリーミングで
  // 返せることを確認する。全体を読まないので hash と originalLineCount（総行数）は返さない。
  // ただし EOF を越えた line 指定では、最後まで走査したので総行数が分かり originalLineCount を返す。
  it('streams bounded line windows from text above MAX_READ_BYTES', async () => {
    const target = path.join(h.workspace, 'large-window.txt');
    const lines = Array.from(
      { length: 100 },
      (_, index) => `line-${index + 1} ${'x'.repeat(80)}`,
    );
    const maxReadBytes = (await import('./policy.js')).MAX_READ_BYTES;
    const prefix = lines.join('\n');
    const filler = 'z'.repeat(maxReadBytes + 1 - Buffer.byteLength(prefix) - 1);
    const allLines = [...lines, filler];
    const content = allLines.join('\n');
    expect(Buffer.byteLength(content)).toBe(maxReadBytes + 1);
    await fsp.writeFile(target, content);
    const r = await h.fs.resolve('large-window.txt', 'read');

    const first = await h.fs.readText(r, { limit: 20 });
    expect(first.content).toBe(lines.slice(0, 20).join('\n'));
    expect(first.meta.sizeBytes).toBe(Buffer.byteLength(content));
    expect(first.meta.truncated).toBe(true);
    expect(first.meta.hash).toBeUndefined();
    expect(first.meta.originalLineCount).toBeUndefined();

    const offset = await h.fs.readText(r, { line: 3, limit: 20 });
    expect(offset.content).toBe(lines.slice(2, 22).join('\n'));
    expect(offset.meta.sizeBytes).toBe(Buffer.byteLength(content));
    expect(offset.meta.truncated).toBe(true);
    expect(offset.meta.hash).toBeUndefined();

    const beyondEof = await h.fs.readText(r, {
      line: allLines.length + 10,
      limit: 20,
    });
    expect(beyondEof.content).toBe('');
    expect(beyondEof.meta.originalLineCount).toBe(allLines.length);
    expect(beyondEof.meta.truncated).toBe(true);
    expect(beyondEof.meta.hash).toBeUndefined();
  });

  // 【補足】上限超のバイナリ（NUL バイトだらけ）は、行数制限があっても binary_file で拒否する。
  it('rejects oversized binary content even with a finite line limit', async () => {
    const target = path.join(h.workspace, 'large-binary.dat');
    const bytes = (await import('./policy.js')).MAX_READ_BYTES + 1;
    await fsp.writeFile(target, Buffer.alloc(bytes));
    const r = await h.fs.resolve('large-binary.dat', 'read');

    const err = await h.fs.readText(r, { limit: 20 }).catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('binary_file');
  });

  it('maps oversized non-UTF-8 text windows to binary_file', async () => {
    const target = path.join(h.workspace, 'large-utf16.txt');
    const body = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('中文日志行\n'.repeat(30_000), 'utf16le'),
    ]);
    const maxReadBytes = (await import('./policy.js')).MAX_READ_BYTES;
    expect(body.length).toBeGreaterThan(maxReadBytes);
    await fsp.writeFile(target, body);
    const r = await h.fs.resolve('large-utf16.txt', 'read');

    const err = await h.fs.readText(r, { limit: 20 }).catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    // Not `file_too_large`: shrinking the window can never make a GBK file
    // decodable, so a client retrying on 413 would loop forever. 422 with the
    // readBytes hint is the same remedy that already works for binary.
    // `file_too_large` ではない: 範囲をいくら狭めても GBK などのファイルが UTF-8 として読めるようには
    // ならないので、413 で再試行するクライアントは永遠にループしてしまう。readBytes を案内する hint 付きの
    // 422 は、バイナリに対してすでに機能している対処法と同じである。
    expect((err as { kind: string }).kind).toBe('binary_file');
    expect((err as { hint?: string }).hint).toMatch(/convert.*UTF-8/i);
  });

  // 【補足】'中文🙂' は UTF-8 で 3+3+4 バイト。maxBytes=7 で切ると、文字の途中で切らず '中文'（6 バイト）
  // までを返し、置換文字 U+FFFD を混ぜないことを確認する。
  it('byte-truncates an oversized multibyte line without replacement characters', async () => {
    const target = path.join(h.workspace, 'large-unicode.txt');
    const content = '中文🙂'.repeat(40_000);
    await fsp.writeFile(target, content, 'utf8');
    const r = await h.fs.resolve('large-unicode.txt', 'read');

    const out = await h.fs.readText(r, { limit: 1, maxBytes: 7 });
    expect(out.content).toBe('中文');
    expect(out.content).not.toContain('\uFFFD');
    expect(out.meta.truncated).toBe(true);
    expect(out.meta.hash).toBeUndefined();
  });

  it('preserves BOM and CRLF metadata for an oversized bounded window', async () => {
    const target = path.join(h.workspace, 'large-crlf.txt');
    const lines = Array.from(
      { length: 8_000 },
      (_, index) => `row-${index + 1} ${'x'.repeat(30)}`,
    );
    const body = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(lines.join('\r\n')),
    ]);
    await fsp.writeFile(target, body);
    const r = await h.fs.resolve('large-crlf.txt', 'read');

    const out = await h.fs.readText(r, { line: 2, limit: 2 });
    // Splitting on LF preserves the selected line's CR terminator, matching
    // the existing full-snapshot range behavior.
    // LF で分割するので選択した行の CR はそのまま残る。これは既存の全体スナップショットでの範囲指定と同じ挙動。
    // 【補足】BOM（UTF-8 の EF BB BF）付き・CRLF の大きなファイルでも、bom/encoding/lineEnding の
    // メタ情報を正しく報告することを検証している。
    expect(out.content).toBe(`${lines[1]}\r\n${lines[2]}\r`);
    expect(out.meta.bom).toBe(true);
    expect(out.meta.encoding).toBe('utf-8');
    expect(out.meta.lineEnding).toBe('crlf');
    expect(out.meta.hash).toBeUndefined();
  });

  // 【補足】大きなファイルの範囲読み込みでは、改行コードはファイル先頭ではなく選択した範囲から判定する。
  // 先頭行だけ CRLF で残りが LF のファイルで、2 行目以降を読むと 'lf' と報告されることを確認する。
  it('reports line endings from the selected large-file window', async () => {
    const target = path.join(h.workspace, 'large-mixed-endings.txt');
    const lines = Array.from(
      { length: 8_000 },
      (_, index) => `row-${index + 1} ${'x'.repeat(30)}`,
    );
    const content = `header\r\n${lines.join('\n')}`;
    const maxReadBytes = (await import('./policy.js')).MAX_READ_BYTES;
    expect(Buffer.byteLength(content)).toBeGreaterThan(maxReadBytes);
    await fsp.writeFile(target, content);
    const resolved = await h.fs.resolve('large-mixed-endings.txt', 'read');

    const out = await h.fs.readText(resolved, { line: 2, limit: 2 });
    expect(out.content).toBe(lines.slice(0, 2).join('\n'));
    expect(out.content).not.toContain('\r\n');
    expect(out.meta.lineEnding).toBe('lf');
  });

  // 【補足】以下の「large range is being read」系テストは、読み込み途中にファイルが変化する競合
  // （TOCTOU: Time-Of-Check to Time-Of-Use、確認時と使用時の間に状態が変わる問題）を再現する。
  // 手法: core の StandardFileSystemService.prototype.readTextFileFromHandle を vi.spyOn で横取りし、
  // 本物の読み込み（original.call）の直後や途中にファイルを差し替える。finally で mockRestore して
  // プロトタイプを元に戻し、他のテストへの影響を防ぐ。
  // このテストでは、読み込み後に対象ファイルをワークスペース外を指すシンボリックリンクにすり替え、
  // 読み終わり時点の再検証で symlink_escape として拒否されることを確認する。
  it('rejects a symlink swap while a large range is being read', async () => {
    const target = path.join(h.workspace, 'large-swap.txt');
    const moved = path.join(h.workspace, 'large-swap.original.txt');
    const outside = path.join(h.scratch, 'outside.txt');
    const lines = Array.from(
      { length: 4_000 },
      (_, index) => `line-${index + 1} ${'x'.repeat(80)}`,
    );
    await fsp.writeFile(target, lines.join('\n'));
    await fsp.writeFile(outside, 'replacement\n');
    const resolved = await h.fs.resolve('large-swap.txt', 'read');
    const original = StandardFileSystemService.prototype.readTextFileFromHandle;
    const readSpy = vi
      .spyOn(StandardFileSystemService.prototype, 'readTextFileFromHandle')
      .mockImplementation(async function (
        this: StandardFileSystemService,
        params,
      ) {
        const result = await original.call(this, params);
        await fsp.rename(target, moved);
        await fsp.symlink(outside, target, 'file');
        return result;
      });

    try {
      const err = await h.fs
        .readText(resolved, { limit: 20 })
        .catch((e: unknown) => e);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('symlink_escape');
    } finally {
      readSpy.mockRestore();
    }
  });

  // 【補足】読み込み中にファイルが切り詰められた（縮んだ）場合は、返す内容が整合しないので hash_mismatch。
  it('rejects a truncation while a large range is being read', async () => {
    const target = path.join(h.workspace, 'large-change.txt');
    const lines = Array.from(
      { length: 4_000 },
      (_, index) => `line-${index + 1} ${'x'.repeat(80)}`,
    );
    await fsp.writeFile(target, lines.join('\n'));
    const resolved = await h.fs.resolve('large-change.txt', 'read');
    const original = StandardFileSystemService.prototype.readTextFileFromHandle;
    const readSpy = vi
      .spyOn(StandardFileSystemService.prototype, 'readTextFileFromHandle')
      .mockImplementation(async function (
        this: StandardFileSystemService,
        params,
      ) {
        const result = await original.call(this, params);
        await fsp.truncate(target, 1_000);
        return result;
      });

    try {
      const err = await h.fs
        .readText(resolved, { limit: 20 })
        .catch((e: unknown) => e);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('hash_mismatch');
    } finally {
      readSpy.mockRestore();
    }
  });

  it('serves a prefix window from a file being appended to during the read', async () => {
    // The whole point of the feature: tailing a live log. A prefix window
    // does not depend on the tail, so an append must not fail the read.
    // この機能の主目的は、書き込み中のログを追いかけて読む（tail する）こと。先頭側の範囲は末尾に
    // 依存しないので、追記があっても読み込みを失敗させてはいけない。
    const target = path.join(h.workspace, 'large-append.txt');
    const lines = Array.from(
      { length: 4_000 },
      (_, index) => `line-${index + 1} ${'x'.repeat(80)}`,
    );
    await fsp.writeFile(target, lines.join('\n'));
    const resolved = await h.fs.resolve('large-append.txt', 'read');
    const original = StandardFileSystemService.prototype.readTextFileFromHandle;
    const sizeBefore = (await fsp.stat(target)).size;
    const readSpy = vi
      .spyOn(StandardFileSystemService.prototype, 'readTextFileFromHandle')
      .mockImplementation(async function (
        this: StandardFileSystemService,
        params,
      ) {
        const result = await original.call(this, params);
        await fsp.appendFile(target, `\n${'appended '.repeat(50)}`);
        return result;
      });

    try {
      const out = await h.fs.readText(resolved, { limit: 20 });
      expect(out.content).toBe(lines.slice(0, 20).join('\n'));
      // sizeBytes describes the snapshot the window was cut from, not the
      // file as it stands after the concurrent append.
      // sizeBytes は、範囲を切り出した時点のスナップショットのサイズを表す。並行して追記された後の
      // 現在のファイルサイズではない。
      expect(out.meta.sizeBytes).toBe(sizeBefore);
    } finally {
      readSpy.mockRestore();
    }
  });

  // 【補足】サイズを変えずにファイルの中身を上書きされた場合も検出できることを確認する。手順:
  //   1. mtime（更新時刻）を固定値にしておく
  //   2. FileHandle.read を差し替え、最初の 512KiB チャンクを読んだ直後に 600,000 バイト目を 'X' で上書き
  //   3. さらに mtime を元に戻す（サイズも mtime も変化なしに見える状態を作る）
  //   4. それでも ctime（inode 変更時刻。utimes では戻せない）が変わっているので hash_mismatch になる
  // つまり「サイズ + mtime だけでなく ctime まで見て変更を検出している」ことの証明。
  it('rejects same-size in-place overwrites during a large range read', async () => {
    const target = path.join(h.workspace, 'large-overwrite.txt');
    const lines = Array.from(
      { length: 8_000 },
      (_, index) => `line-${index + 1} ${'x'.repeat(80)}`,
    );
    await fsp.writeFile(target, lines.join('\n'));
    const fixedTime = new Date('2026-01-01T00:00:00.000Z');
    await fsp.utimes(target, fixedTime, fixedTime);
    const before = await fsp.stat(target);
    const resolved = await h.fs.resolve('large-overwrite.txt', 'read');
    const original = StandardFileSystemService.prototype.readTextFileFromHandle;
    let changedAfterFirstChunk = false;
    const readSpy = vi
      .spyOn(StandardFileSystemService.prototype, 'readTextFileFromHandle')
      .mockImplementation(async function (
        this: StandardFileSystemService,
        params,
      ) {
        const originalRead = params.fileHandle.read.bind(params.fileHandle);
        params.fileHandle.read = (async (
          buffer: Buffer,
          offset: number,
          length: number,
          position: number,
        ) => {
          const result = await originalRead(buffer, offset, length, position);
          if (
            !changedAfterFirstChunk &&
            length === 512 * 1024 &&
            position === 0
          ) {
            changedAfterFirstChunk = true;
            const writer = await fsp.open(target, 'r+');
            try {
              await writer.write(Buffer.from('X'), 0, 1, 600_000);
            } finally {
              await writer.close();
            }
            // Restore mtime after ctime has advanced so the stability check
            // proves that ctime alone detects the same-size overwrite.
            // ctime が進んだ後で mtime を元に戻し、同じサイズの上書きを ctime だけで検出できることを
            // 安定性チェックで証明する（50ms 待つのは ctime の変化を確実にするため）。
            await new Promise((resolve) => setTimeout(resolve, 50));
            await fsp.utimes(target, before.atime, before.mtime);
          }
          return result;
        }) as typeof params.fileHandle.read;
        return original.call(this, params);
      });

    try {
      const err = await h.fs
        .readText(resolved, { line: 7_000, limit: 20 })
        .catch((e: unknown) => e);
      expect(changedAfterFirstChunk).toBe(true);
      const after = await fsp.stat(target);
      expect(after.size).toBe(before.size);
      expect(after.mtimeMs).toBe(before.mtimeMs);
      expect(after.ctimeMs).not.toBe(before.ctimeMs);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('hash_mismatch');
    } finally {
      readSpy.mockRestore();
    }
  });

  // 【補足】読み込み途中に 0xFF（UTF-8 として不正なバイト）が書き込まれた場合、デコードエラー
  // （binary_file）より「読み込み中に変更された」（hash_mismatch）を優先して報告することを確認する。
  // 本当の原因は並行変更なので、読み直せば成功しうる、とクライアントに伝えるため。
  // また、エラー時でもファイルハンドルが確実に閉じられている（stat が EBADF になる）ことも検証する
  // （ハンドルリーク防止）。
  it('prioritizes a read-time mutation over the resulting decode error', async () => {
    const target = path.join(h.workspace, 'large-invalidated.txt');
    await fsp.writeFile(
      target,
      `${'a'.repeat(500_000)}\n${'b'.repeat(200_000)}`,
    );
    const fixedTime = new Date('2026-01-01T00:00:00.000Z');
    await fsp.utimes(target, fixedTime, fixedTime);
    const before = await fsp.stat(target);
    const resolved = await h.fs.resolve('large-invalidated.txt', 'read');
    const original = StandardFileSystemService.prototype.readTextFileFromHandle;
    let changedAfterFirstChunk = false;
    let capturedHandle: import('node:fs/promises').FileHandle | undefined;
    const readSpy = vi
      .spyOn(StandardFileSystemService.prototype, 'readTextFileFromHandle')
      .mockImplementation(async function (
        this: StandardFileSystemService,
        params,
      ) {
        capturedHandle = params.fileHandle;
        const originalRead = params.fileHandle.read.bind(params.fileHandle);
        params.fileHandle.read = (async (
          buffer: Buffer,
          offset: number,
          length: number,
          position: number,
        ) => {
          const result = await originalRead(buffer, offset, length, position);
          if (
            !changedAfterFirstChunk &&
            length === 512 * 1024 &&
            position === 0
          ) {
            changedAfterFirstChunk = true;
            const writer = await fsp.open(target, 'r+');
            try {
              await writer.write(Buffer.from([0xff]), 0, 1, 550_000);
            } finally {
              await writer.close();
            }
            // Restore mtime after ctime has advanced so the stability check
            // proves that ctime alone detects the same-size overwrite.
            // ctime が進んだ後で mtime を元に戻し、同じサイズの上書きを ctime だけで検出できることを
            // 安定性チェックで証明する（50ms 待つのは ctime の変化を確実にするため）。
            await new Promise((resolve) => setTimeout(resolve, 50));
            await fsp.utimes(target, before.atime, before.mtime);
          }
          return result;
        }) as typeof params.fileHandle.read;
        return original.call(this, params);
      });

    try {
      const err = await h.fs
        .readText(resolved, { line: 2, limit: 1 })
        .catch((e: unknown) => e);
      expect(changedAfterFirstChunk).toBe(true);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('hash_mismatch');
      expect(capturedHandle).toBeDefined();
      await expect(capturedHandle!.stat()).rejects.toMatchObject({
        code: 'EBADF',
      });
    } finally {
      readSpy.mockRestore();
    }
  });

  // 【補足】NUL バイトを含むファイルを readText すると binary_file（422）で拒否し、fs.denied を記録する。
  it('throws binary_file when reading binary content', async () => {
    const bin = path.join(h.workspace, 'bin.dat');
    const buf = Buffer.alloc(64);
    buf[5] = 0;
    await fsp.writeFile(bin, buf);
    const r = await h.fs.resolve('bin.dat', 'read');
    const err = await h.fs.readText(r).catch((e) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('binary_file');
    expect(h.events.find((e) => e.type === FS_DENIED_EVENT_TYPE)).toBeDefined();
  });

  // 【補足】無視ルール（*.log）に該当するファイルも読み込み自体は許可し、meta.matchedIgnore で
  // 「無視対象だった」ことをクライアントに知らせる（拒否はしない）。
  it('annotates meta.matchedIgnore when path is ignored', async () => {
    const ignore = new Ignore().add(['*.log']);
    h = await makeHarness({ ignore });
    const target = path.join(h.workspace, 'app.log');
    await fsp.writeFile(target, 'log content');
    const r = await h.fs.resolve('app.log', 'read');
    const out = await h.fs.readText(r);
    expect(out.meta.matchedIgnore).toBe('file');
  });

  // 【補足】世代ガード（generationGuard）: ワークスペースのランタイムが閉じられた（設定変更や削除で
  // 作り直された）後に、古い世代の操作結果を返さないための仕組み。assertOpen() は操作の開始時と
  // 結果を返す直前などで呼ばれる。ここでは 2 回目の呼び出し（＝読み終わった後）で閉じたことにして、
  // 読んだ内容が返されず例外になることを確認する。
  it('rejects a read result when its runtime generation closes in flight', async () => {
    let checks = 0;
    await teardown(h);
    h = await makeHarness({
      generationGuard: {
        assertOpen() {
          checks += 1;
          if (checks === 2) {
            throw Object.assign(new Error('generation closed'), {
              code: 'workspace_generation_closed',
            });
          }
        },
      },
    });
    const target = path.join(h.workspace, 'stale.txt');
    await fsp.writeFile(target, 'must not be returned');

    await expect(h.fs.readText(target as ResolvedPath)).rejects.toMatchObject({
      code: 'workspace_generation_closed',
    });
    expect(checks).toBe(2);
  });
});

// 【補足】readBytes / readBytesWindow（バイナリをそのまま返す読み込み）のテスト。テキスト変換はしない。
// readBytesWindow は offset と maxBytes でバイト範囲を指定でき、上限超のファイルでも一部を返せる
// （部分読み込みなので hash は返さない）。
describe('WorkspaceFileSystem - readBytes', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => teardown(h));

  it('returns raw bytes', async () => {
    const target = path.join(h.workspace, 'raw.bin');
    await fsp.writeFile(target, Buffer.from([1, 2, 3, 0, 4, 5]));
    const r = await h.fs.resolve('raw.bin', 'read');
    const buf = await h.fs.readBytes(r);
    expect(Array.from(buf)).toEqual([1, 2, 3, 0, 4, 5]);
  });

  it('truncates returned buffer to opts.maxBytes (window read, matches API name)', async () => {
    // Earlier semantics threw `file_too_large` here, but `maxBytes`
    // in the parameter name promises window-read behavior. Files
    // above the HARD `MAX_READ_BYTES` cap still throw — see
    // separate test below — but a caller-supplied tighter cap
    // truncates rather than rejects.
    // 以前はここで `file_too_large` を投げていたが、パラメータ名の `maxBytes` は「範囲読み込み」の
    // 挙動を約束している。ハード上限 `MAX_READ_BYTES` を超えるファイルは引き続き例外になる（別のテスト参照）が、
    // 呼び出し側がそれより厳しい上限を指定した場合は、拒否ではなく切り詰めて返す。
    const target = path.join(h.workspace, 'small.bin');
    await fsp.writeFile(target, Buffer.alloc(2048, 0xab));
    const r = await h.fs.resolve('small.bin', 'read');
    const buf = await h.fs.readBytes(r, { maxBytes: 1024 });
    expect(buf.length).toBe(1024);
    expect(buf[0]).toBe(0xab);
  });

  it('reads a bounded window from a file larger than MAX_READ_BYTES', async () => {
    const policy = await import('./policy.js');
    const target = path.join(h.workspace, 'huge.bin');
    await fsp.writeFile(target, Buffer.alloc(policy.MAX_READ_BYTES + 1));
    const r = await h.fs.resolve('huge.bin', 'read');
    const out = await h.fs.readBytesWindow(r, { maxBytes: 16 });
    expect(out.sizeBytes).toBe(policy.MAX_READ_BYTES + 1);
    expect(out.returnedBytes).toBe(16);
    expect(out.truncated).toBe(true);
    expect(out.hash).toBeUndefined();
  });

  it('readBytesWindow honors byte offsets', async () => {
    const target = path.join(h.workspace, 'offset.bin');
    await fsp.writeFile(target, Buffer.from([1, 2, 3, 4, 5, 6]));
    const r = await h.fs.resolve('offset.bin', 'read');
    const out = await h.fs.readBytesWindow(r, { offset: 2, maxBytes: 3 });
    expect(Array.from(out.buffer)).toEqual([3, 4, 5]);
    expect(out.offset).toBe(2);
    expect(out.returnedBytes).toBe(3);
    expect(out.truncated).toBe(true);
  });
});

// 【補足】list（ディレクトリ一覧）のテスト。beforeEach で *.log を無視するルールと、a.ts・b.log・sub/ を用意。
// 既定では無視対象を除外し、includeIgnored=true なら ignored フラグ付きで含める。
describe('WorkspaceFileSystem - list', () => {
  let h: Harness;
  beforeEach(async () => {
    const ignore = new Ignore().add(['*.log']);
    h = await makeHarness({ ignore });
    await fsp.writeFile(path.join(h.workspace, 'a.ts'), '');
    await fsp.writeFile(path.join(h.workspace, 'b.log'), '');
    await fsp.mkdir(path.join(h.workspace, 'sub'));
  });
  afterEach(async () => teardown(h));

  it('drops ignored entries by default', async () => {
    const r = await h.fs.resolve('.', 'list');
    const entries = await h.fs.list(r);
    const names = entries.map((e) => e.name).sort();
    expect(names).toEqual(['a.ts', 'sub']);
  });

  it('includes ignored entries when includeIgnored is true', async () => {
    const r = await h.fs.resolve('.', 'list');
    const entries = await h.fs.list(r, { includeIgnored: true });
    const log = entries.find((e) => e.name === 'b.log');
    expect(log?.ignored).toBe(true);
  });

  // 【補足】customIgnoreFiles で指定した独自の無視ファイル（ここでは .cursorignore）が既定の読み込み処理で
  // 使われ、指定していないファイル（.agentignore）は使われないことを確認する。このテストだけは
  // 独自設定のファクトリーが必要なので、Harness を使わずに直接作っている。
  it('uses configured custom ignore files in the default ignore loader', async () => {
    const scratch = await fsp.mkdtemp(
      path.join(os.tmpdir(), `qwen-wfs-${randomBytes(4).toString('hex')}-`),
    );
    try {
      const wsDir = path.join(scratch, 'ws');
      await fsp.mkdir(wsDir);
      await fsp.writeFile(path.join(wsDir, '.cursorignore'), 'secret.txt\n');
      await fsp.writeFile(path.join(wsDir, '.agentignore'), 'agent.txt\n');
      await fsp.writeFile(path.join(wsDir, 'secret.txt'), 'secret');
      await fsp.writeFile(path.join(wsDir, 'agent.txt'), 'agent');

      const workspace = canonicalizeWorkspace(wsDir);
      const factory = createWorkspaceFileSystemFactory({
        boundWorkspaces: [workspace],
        trusted: true,
        emit: () => undefined,
        customIgnoreFiles: ['.cursorignore'],
      });
      const workspaceFs = factory.forRequest({ route: 'TEST /op' });
      const r = await workspaceFs.resolve('.', 'list');
      const entries = await workspaceFs.list(r, { includeIgnored: true });

      expect(entries.find((e) => e.name === 'secret.txt')?.ignored).toBe(true);
      expect(entries.find((e) => e.name === 'agent.txt')?.ignored).toBe(false);
    } finally {
      await fsp.rm(scratch, { recursive: true, force: true });
    }
  });

  it('stops collecting entries once maxEntries is reached', async () => {
    const r = await h.fs.resolve('.', 'list');
    const entries = await h.fs.list(r, {
      includeIgnored: true,
      maxEntries: 2,
    });
    expect(entries).toHaveLength(2);
  });

  it('rejects a non-positive-integer maxEntries with parse_error', async () => {
    const r = await h.fs.resolve('.', 'list');
    // Infinity/NaN make `entries.length >= maxEntries` silently never break;
    // floats / 0 / negatives are equally meaningless. Reject them up front,
    // matching how readText() guards its `limit` / `line`.
    // Infinity や NaN だと `entries.length >= maxEntries` が永遠に成立せず、上限が黙って効かなくなる。
    // 小数・0・負数も同様に意味がない。readText() が `limit` / `line` を検査するのと同じく、最初に拒否する。
    // 【補足】MAX_SAFE_INTEGER + 1 は、JavaScript の number（倍精度浮動小数点）で整数を正確に表せる上限を超えた値。
    for (const bad of [
      Infinity,
      NaN,
      0,
      -1,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      const err = await h.fs.list(r, { maxEntries: bad }).catch((e) => e);
      expect(isFsError(err)).toBe(true);
      expect(String(err)).toContain('maxEntries');
    }
  });
});

// 【補足】glob（パターンによるファイル検索）のテスト。ワークスペース外を探索させるパターン
// （`..`、POSIX 絶対パス、Windows のドライブ文字・UNC）は I/O の前に parse_error で拒否する。
// 無視ルールの適用と、node_modules / .git を探索段階で枝刈り（prune）することも確認する。
describe('WorkspaceFileSystem - glob', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
    await fsp.mkdir(path.join(h.workspace, 'src'));
    await fsp.writeFile(path.join(h.workspace, 'src', 'a.ts'), '');
    await fsp.writeFile(path.join(h.workspace, 'src', 'b.ts'), '');
    await fsp.writeFile(path.join(h.workspace, 'README.md'), '');
  });
  afterEach(async () => teardown(h));

  it('matches files by pattern', async () => {
    const hits = await h.fs.glob('src/*.ts');
    expect(hits.map((p) => path.basename(p)).sort()).toEqual(['a.ts', 'b.ts']);
  });

  it('rejects patterns containing `..`', async () => {
    const err = await h.fs.glob('../**/*.ts').catch((e) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('parse_error');
  });

  it('rejects POSIX-absolute patterns up-front (no I/O outside workspace)', async () => {
    const err = await h.fs.glob('/etc/**/*').catch((e) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('parse_error');
  });

  it('rejects Win32 drive-letter and UNC patterns up-front', async () => {
    for (const pattern of [
      'C:\\Users\\foo\\**\\*.ts',
      'C:/Users/foo/**/*.ts',
      '\\\\server\\share\\**',
      '//server/share/**',
    ]) {
      const err = await h.fs.glob(pattern).catch((e: unknown) => e);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('parse_error');
    }
  });

  it('respects directory-only ignore rules (e.g. dist/) on glob hits', async () => {
    const ignore = new Ignore().add(['dist/']);
    h = await makeHarness({ ignore });
    await fsp.mkdir(path.join(h.workspace, 'dist'));
    await fsp.writeFile(path.join(h.workspace, 'dist', 'bundle.js'), '');
    await fsp.writeFile(path.join(h.workspace, 'src.ts'), '');
    const hits = await h.fs.glob('*');
    const names = hits.map((p) => path.basename(p)).sort();
    // `dist` directory is filtered because the trailing-slash dir
    // pattern now probes `<rel>/` against the directory ignorer.
    // 末尾スラッシュ付きのディレクトリパターンについて、`<相対パス>/` の形でディレクトリ用の判定器に
    // 照合するようになったので、`dist` ディレクトリは除外される。
    expect(names).not.toContain('dist');
    expect(names).toContain('src.ts');
  });

  it('prunes node_modules and .git at glob walk time (no traversal cost)', async () => {
    // The `ignore` option passed to `globAsync` short-circuits
    // traversal at the directory level — files under
    // node_modules/.git never reach our per-hit realpath +
    // shouldIgnore filter. Simulate a workspace with deps and
    // assert the deeply-nested `node_modules` file is absent
    // even from a `**/*` glob.
    // `globAsync` に渡す `ignore` オプションは、ディレクトリ単位で探索を打ち切る。そのため
    // node_modules / .git 配下のファイルは、ヒットごとの realpath + shouldIgnore のフィルタまで到達しない。
    // 依存パッケージを含むワークスペースを模して、深い階層の `node_modules` 内のファイルが
    // `**/*` の glob でも結果に出ないことを確認する。
    // 【補足】node_modules は数万ファイルになりうるので、探索してから捨てるのでは遅すぎる。
    await fsp.mkdir(
      path.join(h.workspace, 'node_modules', 'left-pad', 'dist'),
      {
        recursive: true,
      },
    );
    await fsp.writeFile(
      path.join(h.workspace, 'node_modules', 'left-pad', 'dist', 'index.js'),
      'module.exports = function leftPad() {};\n',
    );
    await fsp.mkdir(path.join(h.workspace, '.git', 'objects'), {
      recursive: true,
    });
    await fsp.writeFile(
      path.join(h.workspace, '.git', 'objects', 'pack.bin'),
      '',
    );
    await fsp.writeFile(path.join(h.workspace, 'src.ts'), '');
    const hits = await h.fs.glob('**/*');
    const names = hits.map((p) => path.relative(h.workspace, p));
    expect(names.some((n) => n.includes('node_modules'))).toBe(false);
    expect(names.some((n) => n.includes('.git'))).toBe(false);
    expect(names).toContain('src.ts');
  });

  it('respects maxResults', async () => {
    const hits = await h.fs.glob('**/*', { maxResults: 1 });
    expect(hits).toHaveLength(1);
  });

  it('filters ignored hits by default', async () => {
    const ignore = new Ignore().add(['*.md']);
    h = await makeHarness({ ignore });
    await fsp.writeFile(path.join(h.workspace, 'README.md'), '');
    await fsp.writeFile(path.join(h.workspace, 'src.ts'), '');
    const hits = await h.fs.glob('*');
    const names = hits.map((p) => path.basename(p)).sort();
    expect(names).not.toContain('README.md');
  });
});

// 【補足】書き込み・編集のテスト群。主な API:
//   - writeText: 単純な書き込み
//   - writeTextAtomic: 一時ファイルに書いてから rename で置き換える「アトミック書き込み」。
//     mode は 'create'（新規のみ。既存なら file_already_exists）/ 'replace'（expectedHash 必須の条件付き上書き）など。
//     戻り値の hash は書き込んだ生バイトの SHA-256 で、次回の条件付き書き込みに使える
//   - edit / editAtomic: 文字列の置換による編集（editAtomic は一意な一致と expectedHash が必要）
// 検証観点: 楽観的ロック（ハッシュ不一致の検出）、エンコーディング・BOM・改行の保持、パーミッション保持、
// 同一パスへの並行書き込みの直列化、世代ガード、シンボリックリンクのすり替え対策など。
describe('WorkspaceFileSystem - write/edit', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => teardown(h));

  it('writes text and emits fs.access', async () => {
    const r = await h.fs.resolve('newfile.txt', 'write');
    await h.fs.writeText(r, 'hello');
    const written = await fsp.readFile(r as string, 'utf-8');
    expect(written).toBe('hello');
    const access = h.events.find(
      (e) =>
        e.type === FS_ACCESS_EVENT_TYPE &&
        (e.data as { intent: string }).intent === 'write',
    );
    expect(access).toBeDefined();
  });

  it('writeTextAtomic creates a new file and returns a raw-byte hash', async () => {
    const r = await h.fs.resolve('atomic-new.txt', 'write');
    const out = await h.fs.writeTextAtomic(r, 'hello\n', {
      mode: 'create',
    });
    expect(out.created).toBe(true);
    expect(out.sizeBytes).toBe(6);
    expect(out.hash).toBe(rawHash('hello\n'));
    expect(await fsp.readFile(r as string, 'utf-8')).toBe('hello\n');
  });

  // 【補足】世代ガードの 5 回目の確認（＝一時ファイルを本来のパスへ確定させる直前）で閉じたことにして、
  // ファイルが作られない（ENOENT のまま）ことを確認する。閉じたランタイムの書き込みが確定すると、
  // 新しい世代から見て予期しない変更になるため。
  it('rechecks the runtime generation immediately before an atomic write', async () => {
    let checks = 0;
    await teardown(h);
    h = await makeHarness({
      generationGuard: {
        assertOpen() {
          checks += 1;
          if (checks === 5) throw new Error('generation closed');
        },
      },
    });
    const target = path.join(h.workspace, 'generation-closed.txt');
    const r = await h.fs.resolve(target, 'write');

    await expect(
      h.fs.writeTextAtomic(r, 'must not be written', { mode: 'create' }),
    ).rejects.toThrow('generation closed');
    expect(checks).toBe(5);
    await expect(fsp.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('writeTextAtomic create rejects existing files', async () => {
    const target = path.join(h.workspace, 'exists.txt');
    await fsp.writeFile(target, 'old');
    const r = await h.fs.resolve('exists.txt', 'write');
    const err = await h.fs
      .writeTextAtomic(r, 'new', { mode: 'create' })
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('file_already_exists');
    expect(await fsp.readFile(target, 'utf-8')).toBe('old');
  });

  // 【補足】楽観的ロック（optimistic locking）の検証。replace は「読んだ時点のハッシュ」を expectedHash として
  // 要求し、現在の内容のハッシュと違えば（他者が先に変更した）hash_mismatch で拒否してファイルを変えない。
  // 一致すれば上書きし、新しい内容のハッシュを返す。Java の JPA の @Version による楽観ロックに近い考え方。
  it('writeTextAtomic replace requires the current expectedHash', async () => {
    const target = path.join(h.workspace, 'replace.txt');
    await fsp.writeFile(target, 'old\n');
    const r = await h.fs.resolve('replace.txt', 'write');
    const err = await h.fs
      .writeTextAtomic(r, 'new\n', {
        mode: 'replace',
        expectedHash: rawHash('not current'),
      })
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('hash_mismatch');
    expect(await fsp.readFile(target, 'utf-8')).toBe('old\n');

    const out = await h.fs.writeTextAtomic(r, 'new\n', {
      mode: 'replace',
      expectedHash: rawHash('old\n'),
    });
    expect(out.created).toBe(false);
    expect(out.hash).toBe(rawHash('new\n'));
    expect(await fsp.readFile(target, 'utf-8')).toBe('new\n');
  });

  it('rejects oversize writes with file_too_large', async () => {
    const r = await h.fs.resolve('huge.txt', 'write');
    const err = await h.fs
      .writeText(r, 'a'.repeat(6 * 1024 * 1024))
      .catch((e) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('file_too_large');
  });

  // ----- writeTextOverwrite -----
  // The "unconditional create-or-overwrite, no client hash" primitive
  // used by adapters whose wire format omits expectedHash (ACP
  // `WriteTextFileRequest` is the immediate consumer). Tests pin the
  // BridgeFileSystem-contract guarantees the adapter relies on:
  // atomic write, mode preservation, `0o600` default for new files,
  // symlink rejection.
  // 日本語
  // ----- writeTextOverwrite -----
  // 「無条件に新規作成または上書きする（クライアントのハッシュ不要）」基本操作。通信形式に expectedHash が
  // 無いアダプター向け（直接の利用者は ACP の `WriteTextFileRequest`）。テストでは、アダプターが依存している
  // BridgeFileSystem 契約の保証を固定する: アトミック書き込み、既存ファイルのパーミッション保持、
  // 新規ファイルは `0o600` が既定、シンボリックリンクの拒否。
  // 【補足】ACP（Agent Client Protocol）は、エディタ等のクライアントとエージェントの間のプロトコル。

  it('writeTextOverwrite creates a new file at 0o600 (no umask leakage)', async () => {
    // Skipped on Windows where POSIX permission bits are not honored.
    // POSIX のパーミッションビットが効かない Windows ではスキップする。
    // 【補足】0o600 は所有者だけ読み書き可。umask（プロセスの既定パーミッションのマスク）任せにすると
    // 他ユーザーが読めるファイルが作られうるので、明示的に 0o600 で作ることを確認する。
    if (process.platform === 'win32') return;
    const r = await h.fs.resolve('new-overwrite.txt', 'write');
    const out = await h.fs.writeTextOverwrite(r, 'hello\n');
    expect(out.created).toBe(true);
    expect(out.sizeBytes).toBe(6);
    expect(out.hash).toBe(rawHash('hello\n'));
    expect(await fsp.readFile(r as string, 'utf-8')).toBe('hello\n');
    const st = await fsp.lstat(r as string);
    expect(st.mode & 0o7777).toBe(0o600);
  });

  // 【補足】上書き時は既存ファイルのパーミッションを引き継ぐ（アトミック書き込みは一時ファイルを rename するので、
  // 何もしないと一時ファイル側のパーミッションに変わってしまう）。次のテストは実行ビット（+x）の保持。
  it('writeTextOverwrite preserves existing target mode bits', async () => {
    if (process.platform === 'win32') return;
    const target = path.join(h.workspace, 'secret.txt');
    await fsp.writeFile(target, 'old', { mode: 0o600 });
    await fsp.chmod(target, 0o600);
    const r = await h.fs.resolve('secret.txt', 'write');
    const out = await h.fs.writeTextOverwrite(r, 'new');
    expect(out.created).toBe(false);
    expect(out.hash).toBe(rawHash('new'));
    expect(await fsp.readFile(target, 'utf-8')).toBe('new');
    const st = await fsp.lstat(target);
    expect(st.mode & 0o7777).toBe(0o600);
  });

  it('writeTextOverwrite preserves an executable +x bit on overwrite', async () => {
    if (process.platform === 'win32') return;
    const target = path.join(h.workspace, 'exec.sh');
    await fsp.writeFile(target, '#!/bin/sh\necho old\n', { mode: 0o755 });
    await fsp.chmod(target, 0o755);
    const r = await h.fs.resolve('exec.sh', 'write');
    await h.fs.writeTextOverwrite(r, '#!/bin/sh\necho new\n');
    const st = await fsp.lstat(target);
    expect(st.mode & 0o7777).toBe(0o755);
  });

  it('writeTextOverwrite rejects symlink targets planted post-resolve (symlink_escape)', async () => {
    // Parity with writeTextAtomic and HTTP POST /file from PR 20 —
    // the inline pre-F1 BridgeClient proxy resolved symlinks; PR 18
    // intentionally rejects them so a planted link can't redirect a
    // write outside the operator's expectation. Mirrors the existing
    // `writeText rejects when path was swapped to a symlink between
    // resolve and write` shape so the test only differs in which
    // method is invoked (writeTextOverwrite).
    // 日本語
    // writeTextAtomic や PR 20 の HTTP POST /file と同じ挙動にそろえる。F1 以前のインライン BridgeClient
    // プロキシはシンボリックリンクを解決していたが、PR 18 では意図的に拒否する。仕込まれたリンクによって、
    // 運用者の想定外の場所へ書き込みが誘導されるのを防ぐため。既存の「resolve と write の間でパスが
    // シンボリックリンクにすり替えられたら writeText は拒否する」テストと同じ形にしてあり、違いは呼び出す
    // メソッド（writeTextOverwrite）だけ。
    if (process.platform === 'win32') return;
    const target = path.join(h.workspace, 'about-to-overwrite.txt');
    const r = await h.fs.resolve('about-to-overwrite.txt', 'write');
    const outside = path.join(h.scratch, 'overwrite-outside.txt');
    await fsp.writeFile(outside, ''); // pre-create so symlink isn't dangling （リンクがダングリングにならないよう先に作っておく）
    await fsp.symlink(outside, target, 'file');
    const err = await h.fs
      .writeTextOverwrite(r, 'attacker')
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('symlink_escape');
    // The outside file MUST remain empty (no escape).
    // ワークスペース外のファイルは空のままでなければならない（脱出していないこと）。
    expect(await fsp.readFile(outside, 'utf-8')).toBe('');
  });

  it('writeTextOverwrite enforces the trust gate', async () => {
    const untrusted = await makeHarness({ trusted: false });
    try {
      const r = await untrusted.fs.resolve('denied.txt', 'write');
      const err = await untrusted.fs
        .writeTextOverwrite(r, 'x')
        .catch((e: unknown) => e);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('untrusted_workspace');
    } finally {
      await teardown(untrusted);
    }
  });

  it('writeTextOverwrite emits fs.access on success', async () => {
    const r = await h.fs.resolve('audited.txt', 'write');
    await h.fs.writeTextOverwrite(r, 'audited-content');
    const access = h.events.find(
      (e) =>
        e.type === FS_ACCESS_EVENT_TYPE &&
        (e.data as { intent: string }).intent === 'write',
    );
    expect(access).toBeDefined();
  });

  it('writeTextOverwrite succeeds over an existing >MAX_READ_BYTES file', async () => {
    // wenshao #4334 review: the meta-read inside writeTextOverwrite is
    // best-effort (only used for encoding / BOM / line-ending hints).
    // A `file_too_large` thrown by `readExistingTextMeta` must NOT
    // block the overwrite — pre-PR the inline `BridgeClient` proxy
    // never read the existing file, so overwriting a 1 MiB log via
    // the agent was always supported. Regression guard for that.
    // wenshao による #4334 のレビュー指摘: writeTextOverwrite 内のメタ情報読み込みはベストエフォート
    // （エンコーディング / BOM / 改行コードの手がかりにしか使わない）。`readExistingTextMeta` が投げる
    // `file_too_large` で上書きを止めてはいけない。この PR 以前のインライン `BridgeClient` プロキシは既存ファイルを
    // 読まなかったので、エージェント経由で 1 MiB のログを上書きすることは常にできていた。その退行を防ぐテスト。
    const { MAX_READ_BYTES } = await import('./policy.js');
    const target = path.join(h.workspace, 'big-existing.log');
    await fsp.writeFile(target, 'a'.repeat(MAX_READ_BYTES + 1024));
    const r = await h.fs.resolve('big-existing.log', 'write');
    const out = await h.fs.writeTextOverwrite(r, 'tiny');
    expect(out.created).toBe(false);
    expect(await fsp.readFile(target, 'utf-8')).toBe('tiny');
  });

  // wenshao #4334 review: EACCES on the best-effort meta-read must
  // NOT block the overwrite. Pre-PR the inline BridgeClient proxy
  // never read the existing file, so the daemon could always
  // overwrite an unreadable target (subject only to the parent dir's
  // write permission). The 0o000 case also matters as a probing
  // defense — bubbling EACCES on overwrite would let agents probe
  // file readability indirectly. Skipped where permission bits do not
  // bind (Windows, or root bypassing mode bits).
  // 日本語
  // wenshao による #4334 のレビュー指摘: ベストエフォートのメタ情報読み込みで EACCES（読み取り権限なし）に
  // なっても上書きを止めてはいけない。この PR 以前のインライン BridgeClient プロキシは既存ファイルを読まなかった
  // ので、デーモンは読めないファイルでも常に上書きできた（親ディレクトリの書き込み権限次第）。0o000 のケースは
  // 探り（probing）対策としても重要で、上書き時に EACCES をそのまま返すと、エージェントがファイルの読み取り可否を
  // 間接的に探れてしまう。パーミッションビットが効かない環境（Windows、またはモードを無視する root）ではスキップ。
  // 【補足】it.skipIf(条件) は条件が true のときテストをスキップする vitest の書き方。
  it.skipIf(!arePermissionBitsEnforced())(
    'writeTextOverwrite succeeds over an existing 0o000 (unreadable) file',
    async () => {
      const target = path.join(h.workspace, 'unreadable-secret.txt');
      await fsp.writeFile(target, 'old-secret', { mode: 0o000 });
      await fsp.chmod(target, 0o000);
      try {
        const r = await h.fs.resolve('unreadable-secret.txt', 'write');
        const out = await h.fs.writeTextOverwrite(r, 'new-content');
        expect(out.created).toBe(false);
        // Restore mode so the test can read back the content for verification.
        // 検証のため内容を読み戻せるよう、パーミッションを戻す。
        await fsp.chmod(target, 0o600);
        expect(await fsp.readFile(target, 'utf-8')).toBe('new-content');
      } finally {
        // Best-effort restore so afterEach rm doesn't trip on a 0o000 file.
        // afterEach の削除が 0o000 のファイルでつまずかないよう、できる範囲で戻しておく。
        await fsp.chmod(target, 0o600).catch(() => {});
      }
    },
  );

  it('writeTextOverwrite succeeds over an existing binary file', async () => {
    // Sibling of the >MAX_READ_BYTES regression: existing binary
    // content makes `readExistingTextMeta` throw `binary_file`. The
    // overwrite must still succeed since the new content is text and
    // ACP semantics is "just write".
    // >MAX_READ_BYTES の退行テストの兄弟分: 既存の内容がバイナリだと `readExistingTextMeta` は
    // `binary_file` を投げる。新しい内容はテキストであり、ACP の意味論は「とにかく書く」なので、
    // 上書きはそれでも成功しなければならない。
    const target = path.join(h.workspace, 'binary-existing.bin');
    const buf = Buffer.alloc(64);
    buf[5] = 0; // null byte → looksBinary() （NUL バイトがあるのでバイナリと判定される）
    await fsp.writeFile(target, buf);
    const r = await h.fs.resolve('binary-existing.bin', 'write');
    const out = await h.fs.writeTextOverwrite(r, 'now-text');
    expect(out.created).toBe(false);
    expect(await fsp.readFile(target, 'utf-8')).toBe('now-text');
  });

  it('writeTextOverwrite rejects a directory target with parse_error', async () => {
    // wenshao #4334 review sub-bullet: `assertAtomicTargetPrecondition`
    // throws `parse_error` for non-regular files in the 'overwrite'
    // branch (parity with 'replace'). Pin it so a future refactor that
    // accidentally relaxes that branch (e.g. by treating a directory
    // as "missing target → create") is caught.
    // wenshao による #4334 のレビューの補足項目: `assertAtomicTargetPrecondition` は 'overwrite' 分岐でも
    // 通常ファイル以外に対して `parse_error` を投げる（'replace' と同じ）。将来のリファクタリングでこの分岐が
    // 誤って緩められる（例: ディレクトリを「対象なし → 新規作成」と扱う）のを検出できるよう固定する。
    const dir = path.join(h.workspace, 'a-dir');
    await fsp.mkdir(dir);
    const r = await h.fs.resolve('a-dir', 'write');
    const err = await h.fs
      .writeTextOverwrite(r, 'noop')
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('parse_error');
  });

  it('writeTextOverwrite rejects content exceeding MAX_WRITE_BYTES with file_too_large', async () => {
    // wenshao #4334 review: the `enforceWriteSize(decodedSizeBytes)`
    // call at the top of `writeTextOverwrite` mirrors `writeText`'s
    // 5 MiB cap. The existing oversized-write test only exercises
    // `writeText`; pin the cap for `writeTextOverwrite` too since it's
    // the primary consumer (ACP adapter). A regression dropping this
    // check would let agents write arbitrarily large files undetected.
    // wenshao による #4334 のレビュー指摘: `writeTextOverwrite` 冒頭の `enforceWriteSize(decodedSizeBytes)` は
    // `writeText` の 5 MiB 上限と同じもの。既存のサイズ超過テストは `writeText` しか通らないので、主な利用者
    // （ACP アダプター）である `writeTextOverwrite` についても上限を固定する。このチェックが消える退行が入ると、
    // エージェントが任意の大きさのファイルを気付かれずに書けてしまう。
    const { MAX_WRITE_BYTES } = await import('./policy.js');
    const r = await h.fs.resolve('huge-overwrite.txt', 'write');
    const err = await h.fs
      .writeTextOverwrite(r, 'a'.repeat(MAX_WRITE_BYTES + 1024))
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('file_too_large');
  });

  it('writeTextAtomic rejects mode="overwrite" with parse_error (internal-only)', async () => {
    // wenshao #4334 review: `'overwrite'` is a `WriteMode` value but
    // `writeTextAtomic`'s `existingMeta` branch only reads metadata for
    // `'replace'` AND its `created` outcome is hard-coded to `opts.mode
    // === 'create'`. A direct caller of `writeTextAtomic({mode:
    // 'overwrite'})` would silently drop CRLF on Windows files and
    // report `created: false` for new files. The validator explicitly
    // rejects this combination so the only supported path for
    // unconditional-overwrite semantics is the dedicated
    // `writeTextOverwrite()` method (which handles both correctly).
    // wenshao による #4334 のレビュー指摘: `'overwrite'` は `WriteMode` の値の 1 つだが、`writeTextAtomic` の
    // `existingMeta` 分岐は `'replace'` のときしかメタ情報を読まず、さらに `created` の結果は
    // `opts.mode === 'create'` で決め打ちされている。`writeTextAtomic({mode: 'overwrite'})` を直接呼ぶと、
    // Windows 形式のファイルの CRLF が黙って失われ、新規ファイルでも `created: false` と報告してしまう。
    // そのため検証処理がこの組み合わせを明示的に拒否し、無条件上書きの唯一のサポート経路を専用の
    // `writeTextOverwrite()`（両方を正しく扱う）にしている。
    // 【補足】`'overwrite' as never` は型チェックをすり抜けて不正値を渡すためのキャスト（実行時の検証を試すため）。
    const r = await h.fs.resolve('atomic-overwrite-reject.txt', 'write');
    const err = await h.fs
      .writeTextAtomic(r, 'x', { mode: 'overwrite' as never })
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('parse_error');
    expect((err as Error).message).toMatch(/writeTextOverwrite/);
  });

  it('edits an existing file by replacing oldText with newText', async () => {
    const target = path.join(h.workspace, 'config.txt');
    await fsp.writeFile(target, 'foo=1\nbar=2\n');
    const r = await h.fs.resolve('config.txt', 'write');
    const out = await h.fs.edit(r, 'foo=1', 'foo=42');
    expect(out.writtenBytes).toBeGreaterThan(0);
    const after = await fsp.readFile(target, 'utf-8');
    expect(after).toBe('foo=42\nbar=2\n');
  });

  // 【補足】edit でも、確定（commit）直前の世代確認で閉じていれば書き込まず、元の内容が残ることを確認する。
  it('rechecks the runtime generation immediately before an edit commit', async () => {
    let checks = 0;
    await teardown(h);
    h = await makeHarness({
      generationGuard: {
        assertOpen() {
          checks += 1;
          if (checks === 5) throw new Error('generation closed');
        },
      },
    });
    const target = path.join(h.workspace, 'stale-edit.txt');
    await fsp.writeFile(target, 'foo=1\n');
    const r = await h.fs.resolve('stale-edit.txt', 'edit');

    await expect(h.fs.edit(r, 'foo=1', 'foo=2')).rejects.toThrow(
      'generation closed',
    );
    expect(checks).toBe(5);
    expect(await fsp.readFile(target, 'utf-8')).toBe('foo=1\n');
  });

  // 【補足】edit は内部でファイルを読んでから置換する。読み込みに既定の範囲上限（行数など）がかかって
  // 途中までしか読まないと、書き戻しでファイルの後半が消えてしまう。6000 行のファイルで末尾が
  // 保たれることを確認する（データ消失の退行防止）。
  it('edit() preserves the tail of files larger than the default range cap', async () => {
    const target = path.join(h.workspace, 'large-edit.txt');
    const tail = 'tail-marker\n';
    const content = `foo=1\n${'body\n'.repeat(6_000)}${tail}`;
    await fsp.writeFile(target, content);
    const r = await h.fs.resolve('large-edit.txt', 'edit');

    const out = await h.fs.edit(r, 'foo=1', 'foo=42');

    expect(out.writtenBytes).toBeGreaterThan(25_000);
    const after = await fsp.readFile(target, 'utf-8');
    expect(after).toBe(`foo=42\n${'body\n'.repeat(6_000)}${tail}`);
  });

  it('throws parse_error when oldText is not present', async () => {
    const target = path.join(h.workspace, 'c.txt');
    await fsp.writeFile(target, 'abc');
    const r = await h.fs.resolve('c.txt', 'write');
    const err = await h.fs.edit(r, 'NOT THERE', 'X').catch((e) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('parse_error');
  });

  // 【補足】上限超のファイルを丸ごとメモリに読み込む（slurp）ことはせず、file_too_large で拒否する。
  it('rejects edit on file > MAX_READ_BYTES with file_too_large (no slurp)', async () => {
    const policy = await import('./policy.js');
    const big = path.join(h.workspace, 'huge.txt');
    await fsp.writeFile(big, 'a'.repeat(policy.MAX_READ_BYTES + 1));
    const r = await h.fs.resolve('huge.txt', 'write');
    const err = await h.fs.edit(r, 'a', 'b').catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('file_too_large');
  });

  it('rejects edit() with empty oldText (would silently prepend newText otherwise)', async () => {
    // JS `''.indexOf('')` returns 0, so without the empty-check
    // `current.slice(0, 0) + newText + current.slice(0)` would
    // silently prepend `newText` to the entire file with a success
    // audit event — textbook silent data corruption. Reject up-front.
    // JS の `''.indexOf('')` は 0 を返すので、空文字チェックがないと
    // `current.slice(0, 0) + newText + current.slice(0)` によって `newText` がファイル全体の先頭に黙って
    // 挿入され、しかも成功の監査イベントまで出る。典型的な「静かなデータ破損」なので、最初に拒否する。
    const target = path.join(h.workspace, 'silent.txt');
    await fsp.writeFile(target, 'original\n');
    const r = await h.fs.resolve('silent.txt', 'edit');
    const err = await h.fs.edit(r, '', 'INJECTED').catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('parse_error');
    // File must be unchanged.
    // ファイルは変更されていないこと。
    const after = await fsp.readFile(target, 'utf-8');
    expect(after).toBe('original\n');
  });

  // 【補足】置換対象が見つからないとき、hint に探した文字列の一部を含めて、クライアント（エージェント）が
  // 何が見つからなかったかを把握できるようにしていることを確認する。
  it('edit() error includes oldText snippet in the hint', async () => {
    const target = path.join(h.workspace, 'snippet.txt');
    await fsp.writeFile(target, 'foo=1\nbar=2\n');
    const r = await h.fs.resolve('snippet.txt', 'edit');
    const err = (await h.fs
      .edit(r, 'this string is not present', 'X')
      .catch((e: unknown) => e)) as { hint?: string };
    expect(err.hint).toMatch(/this string is not present/);
  });

  it('edit() preserves UTF-8 BOM round-trip via lowFs (no \\uFEFF leak into oldText match)', async () => {
    // The earlier `fsp.readFile(p, 'utf-8')` would include the
    // BOM (\\uFEFF codepoint) in the returned string, breaking
    // `oldText` matching even when the user passed the exact
    // source text; and the write-back without `_meta` would
    // strip the BOM, silently changing the file's encoding
    // profile. Using `lowFs.readTextFile` strips the BOM for
    // matching and `_meta.bom: true` preserves it on write-back.
    // 以前の `fsp.readFile(p, 'utf-8')` は、返す文字列に BOM（\\uFEFF のコードポイント）を含めてしまい、
    // ユーザーが元のテキストどおりに渡しても `oldText` が一致しなくなっていた。さらに `_meta` なしで書き戻すと
    // BOM が取り除かれ、ファイルのエンコーディング特性が黙って変わってしまった。`lowFs.readTextFile` を使うことで、
    // 照合時は BOM を除き、書き戻し時は `_meta.bom: true` で BOM を保持する。
    const target = path.join(h.workspace, 'bom.txt');
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    await fsp.writeFile(
      target,
      Buffer.concat([bom, Buffer.from('foo=1\nbar=2\n', 'utf-8')]),
    );
    const r = await h.fs.resolve('bom.txt', 'edit');
    // oldText is `'foo=1'` WITHOUT BOM — must still match.
    // oldText は BOM *なし* の `'foo=1'` だが、それでも一致しなければならない。
    const out = await h.fs.edit(r, 'foo=1', 'foo=42');
    expect(out.writtenBytes).toBeGreaterThan(0);
    const after = await fsp.readFile(target);
    // BOM preserved at start
    // 先頭の BOM が保持されていること
    expect(after[0]).toBe(0xef);
    expect(after[1]).toBe(0xbb);
    expect(after[2]).toBe(0xbf);
    // Edit applied
    // 編集が適用されていること
    expect(after.subarray(3).toString('utf-8')).toBe('foo=42\nbar=2\n');
  });

  it('rejects edit on binary file', async () => {
    const bin = path.join(h.workspace, 'bin.dat');
    const buf = Buffer.alloc(64);
    buf[5] = 0;
    await fsp.writeFile(bin, buf);
    const r = await h.fs.resolve('bin.dat', 'write');
    const err = await h.fs.edit(r, '\x00', 'x').catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('binary_file');
  });

  it('readText converts 1-based line to 0-based slice (line: 1 returns from first line)', async () => {
    const target = path.join(h.workspace, 'lines.txt');
    await fsp.writeFile(target, 'one\ntwo\nthree\n');
    const r = await h.fs.resolve('lines.txt', 'read');
    const out = await h.fs.readText(r, { line: 1, limit: 1 });
    // 1-based line 1 → 0-based slice index 0 → first line "one"
    // 1 始まりの line 1 → 0 始まりのスライス添字 0 → 最初の行 "one"
    // 【補足】API の line は人間向けの 1 始まり、内部の配列操作は 0 始まり。その変換の境界値テスト。
    expect(out.content.split('\n')[0]).toBe('one');
  });

  it('readText with line: 2 starts from the second line', async () => {
    const target = path.join(h.workspace, 'lines2.txt');
    await fsp.writeFile(target, 'one\ntwo\nthree\n');
    const r = await h.fs.resolve('lines2.txt', 'read');
    const out = await h.fs.readText(r, { line: 2, limit: 1 });
    expect(out.content.split('\n')[0]).toBe('two');
  });

  // 【補足】line / limit / maxBytes は正の整数（maxBytes は上限以下）でなければ parse_error。
  // JavaScript の number は Infinity・NaN・小数も取りうるので、明示的に検査しないとループ条件が壊れる。
  it('rejects non-positive-integer opts.line with parse_error', async () => {
    const target = path.join(h.workspace, 'v.txt');
    await fsp.writeFile(target, 'a\nb\nc\n');
    const r = await h.fs.resolve('v.txt', 'read');
    for (const bad of [Infinity, -Infinity, 0, -1, 1.5, NaN]) {
      const err = await h.fs
        .readText(r, { line: bad })
        .catch((e: unknown) => e);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('parse_error');
    }
  });

  it('rejects non-positive-integer opts.limit with parse_error', async () => {
    const target = path.join(h.workspace, 'v.txt');
    await fsp.writeFile(target, 'a\nb\nc\n');
    const r = await h.fs.resolve('v.txt', 'read');
    for (const bad of [
      Infinity,
      -Infinity,
      Number.MAX_SAFE_INTEGER + 1,
      0,
      -1,
      1.5,
      NaN,
    ]) {
      const err = await h.fs
        .readText(r, { limit: bad })
        .catch((e: unknown) => e);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('parse_error');
    }
  });

  it('rejects opts.maxBytes outside the text boundary cap', async () => {
    const target = path.join(h.workspace, 'max-bytes.txt');
    await fsp.writeFile(target, 'a\nb\n');
    const r = await h.fs.resolve('max-bytes.txt', 'read');
    const maxReadBytes = (await import('./policy.js')).MAX_READ_BYTES;
    for (const bad of [0, -1, 1.5, NaN, maxReadBytes + 1]) {
      const err = await h.fs
        .readText(r, { maxBytes: bad })
        .catch((e: unknown) => e);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('parse_error');
    }
  });

  it('records matchedIgnore on edit() audit (parity with readText/writeText)', async () => {
    const ignore = new Ignore().add(['*.log']);
    h = await makeHarness({ ignore });
    const target = path.join(h.workspace, 'app.log');
    await fsp.writeFile(target, 'foo=1\nbar=2\n');
    const r = await h.fs.resolve('app.log', 'edit');
    await h.fs.edit(r, 'foo=1', 'foo=2');
    const access = h.events.find(
      (e) =>
        e.type === FS_ACCESS_EVENT_TYPE &&
        (e.data as { intent: string }).intent === 'edit',
    );
    expect(access).toBeDefined();
    expect((access!.data as { matchedIgnore?: string }).matchedIgnore).toBe(
      'file',
    );
  });

  // 【補足】以下 editAtomic のテスト。editAtomic は expectedHash 必須の「条件付き・一意一致」編集で、
  // 成功すると新しい内容のハッシュを返す（クライアントは続けて次の条件付き編集ができる）。
  it('editAtomic applies exactly one replacement and returns the new hash', async () => {
    const target = path.join(h.workspace, 'atomic-edit.txt');
    await fsp.writeFile(target, 'foo=1\nbar=2\n');
    const r = await h.fs.resolve('atomic-edit.txt', 'edit');
    const out = await h.fs.editAtomic(r, 'foo=1', 'foo=42', {
      expectedHash: rawHash('foo=1\nbar=2\n'),
    });
    expect(out.writtenBytes).toBe(Buffer.byteLength('foo=42\nbar=2\n'));
    expect(out.hash).toBe(rawHash('foo=42\nbar=2\n'));
    expect(await fsp.readFile(target, 'utf-8')).toBe('foo=42\nbar=2\n');
  });

  // 【補足】置換対象が存在しない場合でも、まずハッシュ照合を先に行い hash_mismatch を返す。
  // クライアントは「古い内容を見ている」ことを先に知るべきで、読み直せば置換対象が見つかる可能性があるため。
  it('editAtomic validates expectedHash against the edited snapshot first', async () => {
    const target = path.join(h.workspace, 'atomic-edit-stale.txt');
    await fsp.writeFile(target, 'foo=1\n');
    const r = await h.fs.resolve('atomic-edit-stale.txt', 'edit');
    const err = await h.fs
      .editAtomic(r, 'missing', 'foo=2', {
        expectedHash: rawHash('different\n'),
      })
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('hash_mismatch');
    expect(await fsp.readFile(target, 'utf-8')).toBe('foo=1\n');
  });

  // 【補足】一致なしは text_not_found、複数一致は ambiguous_text_match という型付きエラーで区別する
  // （どちらも 422）。どこを置換するか曖昧なまま編集すると、意図しない箇所を書き換えてしまうため。
  it('editAtomic rejects absent and ambiguous matches with typed errors', async () => {
    const target = path.join(h.workspace, 'atomic-ambiguous.txt');
    await fsp.writeFile(target, 'x\nx\n');
    const r = await h.fs.resolve('atomic-ambiguous.txt', 'edit');
    const missing = await h.fs
      .editAtomic(r, 'y', 'z', { expectedHash: rawHash('x\nx\n') })
      .catch((e: unknown) => e);
    expect(isFsError(missing)).toBe(true);
    expect((missing as { kind: string }).kind).toBe('text_not_found');
    const ambiguous = await h.fs
      .editAtomic(r, 'x', 'z', { expectedHash: rawHash('x\nx\n') })
      .catch((e: unknown) => e);
    expect(isFsError(ambiguous)).toBe(true);
    expect((ambiguous as { kind: string }).kind).toBe('ambiguous_text_match');
  });
});

// New-file mode policy (#9250): the daemon's text writers historically
// created every NEW file at `0o600` regardless of the process umask.
// `QWEN_SERVE_NEW_FILE_MODE=system` lets operators opt into the
// standard `0o666 & ~umask` handling; the default stays owner-only.
//
// 日本語
// 新規ファイルのパーミッション方針（#9250）: デーモンのテキスト書き込み処理は従来、プロセスの umask に
// 関係なくすべての *新規* ファイルを `0o600` で作成してきた。`QWEN_SERVE_NEW_FILE_MODE=system` を設定すると、
// 運用者は標準的な `0o666 & ~umask` の扱いを選べる。既定は所有者のみ（owner）のまま。
// 【補足】umask はプロセスの「新規ファイルから外すパーミッションビット」。例: umask 0o022 なら
// 0o666 & ~0o022 = 0o644（所有者は読み書き、他者は読み取りのみ）。process.umask(値) は umask を設定し
// 直前の値を返すので、各テストは finally で元に戻している（プロセス全体の状態のため）。
describe('WorkspaceFileSystem - new-file mode policy', () => {
  const isPosix = process.platform !== 'win32';

  it('resolveNewFileModeBits: owner policy ignores the umask', () => {
    expect(resolveNewFileModeBits('owner', 0o000)).toBe(0o600);
    expect(resolveNewFileModeBits('owner', 0o002)).toBe(0o600);
    expect(resolveNewFileModeBits('owner', 0o077)).toBe(0o600);
  });

  it('resolveNewFileModeBits: system policy applies 0o666 & ~umask', () => {
    expect(resolveNewFileModeBits('system', 0o000)).toBe(0o666);
    expect(resolveNewFileModeBits('system', 0o002)).toBe(0o664);
    expect(resolveNewFileModeBits('system', 0o022)).toBe(0o644);
    expect(resolveNewFileModeBits('system', 0o077)).toBe(0o600);
  });

  it('default (owner) policy ignores a permissive umask', async () => {
    if (!isPosix) return;
    const h = await makeHarness();
    const prev = process.umask(0o002);
    try {
      const r = await h.fs.resolve('owner-default.txt', 'write');
      await h.fs.writeTextOverwrite(r, 'x');
      const st = await fsp.lstat(r as string);
      expect(st.mode & 0o7777).toBe(0o600);
    } finally {
      process.umask(prev);
      await teardown(h);
    }
  });

  it('system policy creates new files at 0o666 & ~umask', async () => {
    if (!isPosix) return;
    const h = await makeHarness({ newFileMode: 'system' });
    const prev = process.umask(0o002);
    try {
      const r = await h.fs.resolve('system-new.txt', 'write');
      const out = await h.fs.writeTextOverwrite(r, 'hello\n');
      expect(out.created).toBe(true);
      const st = await fsp.lstat(r as string);
      expect(st.mode & 0o7777).toBe(0o664);
    } finally {
      process.umask(prev);
      await teardown(h);
    }
  });

  it('system policy still preserves an existing target mode', async () => {
    if (!isPosix) return;
    const h = await makeHarness({ newFileMode: 'system' });
    const prev = process.umask(0o002);
    try {
      const target = path.join(h.workspace, 'system-secret.txt');
      await fsp.writeFile(target, 'old', { mode: 0o600 });
      await fsp.chmod(target, 0o600);
      const r = await h.fs.resolve('system-secret.txt', 'write');
      const out = await h.fs.writeTextOverwrite(r, 'new');
      expect(out.created).toBe(false);
      const st = await fsp.lstat(target);
      expect(st.mode & 0o7777).toBe(0o600);
    } finally {
      process.umask(prev);
      await teardown(h);
    }
  });

  it('system policy applies to writeTextAtomic create', async () => {
    if (!isPosix) return;
    const h = await makeHarness({ newFileMode: 'system' });
    const prev = process.umask(0o022);
    try {
      const r = await h.fs.resolve('system-atomic.txt', 'write');
      await h.fs.writeTextAtomic(r, 'a\n', { mode: 'create' });
      const st = await fsp.lstat(r as string);
      expect(st.mode & 0o7777).toBe(0o644);
    } finally {
      process.umask(prev);
      await teardown(h);
    }
  });

  // 【補足】writeSameHostToolText は、ワークスペース外のパスにも書けるファクトリー直下の経路
  // （同じホスト上で動くツールの書き込み用）。ここにも system 方針が適用されることを確認する。
  it('system policy applies to the same-host external tool write route', async () => {
    if (!isPosix) return;
    const h = await makeHarness({ newFileMode: 'system' });
    const prev = process.umask(0o002);
    try {
      expect(h.factory.writeSameHostToolText).toBeTypeOf('function');
      const external = path.join(h.scratch, 'external-tool-write.txt');
      await h.factory.writeSameHostToolText?.(
        { route: 'TEST same-host', sessionId: 'sess-1' },
        { path: external, content: 'ext\n' },
      );
      const st = await fsp.lstat(external);
      expect(st.mode & 0o7777).toBe(0o664);
    } finally {
      process.umask(prev);
      await teardown(h);
    }
  });

  // 【補足】バイナリ書き込み（writeBytesAtomic）は方針の対象外で、system でも常に 0o600。
  it('writeBytesAtomic keeps 0o600 even under the system policy', async () => {
    if (!isPosix) return;
    const h = await makeHarness({ newFileMode: 'system' });
    const prev = process.umask(0o002);
    try {
      const r = await h.fs.resolve('system-bytes.bin', 'write');
      await h.fs.writeBytesAtomic(r, Buffer.from('bin'));
      const st = await fsp.lstat(r as string);
      expect(st.mode & 0o7777).toBe(0o600);
    } finally {
      process.umask(prev);
      await teardown(h);
    }
  });
});

// 【補足】信頼ゲート: 未信頼ワークスペース（trusted: false）では読み取りは許可、書き込み・編集は
// untrusted_workspace（403）で拒否し、fs.denied を記録する。クローンしただけの未知のリポジトリに
// エージェントが勝手に書き込むのを防ぐための仕組み。
describe('WorkspaceFileSystem - trust gate', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness({ trusted: false });
    await fsp.writeFile(path.join(h.workspace, 'r.txt'), 'r');
  });
  afterEach(async () => teardown(h));

  it('allows read on untrusted workspace', async () => {
    const r = await h.fs.resolve('r.txt', 'read');
    const out = await h.fs.readText(r);
    expect(out.content).toBe('r');
  });

  it('denies write with untrusted_workspace', async () => {
    const r = await h.fs.resolve('w.txt', 'write');
    const err = await h.fs.writeText(r, 'x').catch((e) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('untrusted_workspace');
    const denied = h.events.find((e) => e.type === FS_DENIED_EVENT_TYPE);
    expect(denied).toBeDefined();
  });

  it('denies edit with untrusted_workspace', async () => {
    await fsp.writeFile(path.join(h.workspace, 'e.txt'), 'old');
    const r = await h.fs.resolve('e.txt', 'edit');
    const err = await h.fs.edit(r, 'old', 'new').catch((e) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('untrusted_workspace');
  });
});

// 【補足】TOCTOU（確認と使用の間の競合）、UTF-8 の安全な切り詰め、glob の cwd 検証といった
// セキュリティ強化（hardening）のテスト群。攻撃者（悪意あるエージェントやワークスペース内のスクリプト）が
// resolve の後にファイルをシンボリックリンクへすり替えても、ワークスペース外を読み書きできないことを確認する。
describe('WorkspaceFileSystem - TOCTOU + UTF-8 + cwd hardening', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => teardown(h));

  it('readText detects post-stat symlink swap and rejects with symlink_escape', async () => {
    // Simulate the swap: write a regular file, resolve, then
    // replace it with a symlink to outside the workspace AFTER the
    // boundary's pre-stat. We approximate by performing the swap
    // *before* the call but after `resolve`; since the pre-stat
    // and post-lstat happen back-to-back in the actual call, the
    // post-lstat catches the symlink state.
    // すり替えを再現する: 通常ファイルを書いて resolve し、その後、境界が事前に stat した *後で* ファイルを
    // ワークスペース外へのシンボリックリンクに置き換える。ここでは近似として、呼び出しの *前*（ただし `resolve` の後）
    // にすり替える。実際の呼び出しでは事前 stat と事後 lstat が続けて行われるので、事後 lstat がリンクの状態を捕まえる。
    const target = path.join(h.workspace, 'victim.txt');
    await fsp.writeFile(target, 'plain');
    const r = await h.fs.resolve('victim.txt', 'read');
    // Replace the regular file with a symlink to an outside path.
    // 通常ファイルを、ワークスペース外を指すシンボリックリンクに置き換える。
    const outside = path.join(h.scratch, 'sensitive.txt');
    await fsp.writeFile(outside, 'sensitive');
    await fsp.unlink(target);
    await fsp.symlink(outside, target, 'file');
    const err = await h.fs.readText(r).catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('symlink_escape');
  });

  it('safeUtf8Truncate keeps multi-byte codepoints intact at the boundary', async () => {
    // 4-char Chinese string, each char 3 bytes UTF-8 = 12 bytes.
    // A naive slice at 7 bytes would split the 3rd char.
    // 4 文字の中国語。UTF-8 では 1 文字 3 バイトで計 12 バイト。単純に 7 バイトで切ると 3 文字目が分断される。
    const src = '中文测试';
    const target = path.join(h.workspace, 'cjk.txt');
    await fsp.writeFile(target, src, 'utf-8');
    const r = await h.fs.resolve('cjk.txt', 'read');
    const out = await h.fs.readText(r, { maxBytes: 7 });
    expect(out.meta.truncated).toBe(true);
    // Result must be a valid prefix (no U+FFFD); 7 bytes / 3 bytes
    // per char → 2 complete chars.
    // 結果は正しい接頭辞（U+FFFD を含まない）でなければならない。7 バイト ÷ 1 文字 3 バイト → 完全な 2 文字。
    expect(out.content).toBe('中文');
    expect(out.content).not.toMatch(/�/);
  });

  it('glob rejects opts.cwd that lies outside boundWorkspace', async () => {
    // Forge a `cwd` brand cast pointing outside the workspace; the
    // entry-point validation should refuse before `globAsync` runs.
    // ワークスペース外を指す `cwd` をブランド型への強制キャストで偽造する。入口の検証で `globAsync` 実行前に拒否されるべき。
    // 【補足】`as unknown as ResolvedPath` は、検証済みでない文字列を無理やり ResolvedPath 型にする二段キャスト。
    // 型だけでは防げない（キャストで偽造できる）ので、実行時にも再検証していることを確かめている。
    const outsideCwd = h.scratch as unknown as ResolvedPath;
    const err = await h.fs
      .glob('**/*', { cwd: outsideCwd })
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('path_outside_workspace');
  });

  it('glob rejects opts.cwd that is a symlink resolving outside the workspace', async () => {
    // The textual `path.resolve` + `isWithinRoot` check admits
    // `<ws>/link` even when `<ws>/link → /scratch` is a symlink
    // to outside. `realpath` on cwd follows the chain so the
    // containment check sees the actual walk root and rejects.
    // 文字列ベースの `path.resolve` + `isWithinRoot` のチェックでは、`<ws>/link → /scratch` がワークスペース外への
    // シンボリックリンクでも `<ws>/link` を通してしまう。cwd に `realpath` をかけるとリンクの先までたどるので、
    // 包含チェックが実際の探索ルートを見て拒否できる。
    const link = path.join(h.workspace, 'link-to-scratch');
    await fsp.symlink(h.scratch, link, 'dir');
    const err = await h.fs
      .glob('**/*', { cwd: link as unknown as ResolvedPath })
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('path_outside_workspace');
  });

  it('writeText rejects when path was swapped to a symlink between resolve and write', async () => {
    // resolve a path → swap target with a symlink to outside →
    // writeText should reject with `symlink_escape` rather than
    // letting `atomicWriteFile`'s symlink-following code write
    // outside the workspace.
    // パスを resolve → 対象をワークスペース外へのシンボリックリンクにすり替え → writeText は、
    // リンクをたどる `atomicWriteFile` の処理にワークスペース外へ書かせるのではなく、`symlink_escape` で拒否すべき。
    const target = path.join(h.workspace, 'about-to-write.txt');
    const r = await h.fs.resolve('about-to-write.txt', 'write');
    const outside = path.join(h.scratch, 'outside-target.txt');
    await fsp.writeFile(outside, ''); // pre-create so symlink isn't dangling （リンクがダングリングにならないよう先に作っておく）
    await fsp.symlink(outside, target, 'file');
    const err = await h.fs.writeText(r, 'hello').catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('symlink_escape');
    // The outside file MUST remain empty (no escape).
    // ワークスペース外のファイルは空のままでなければならない（脱出していないこと）。
    const outsideContent = await fsp.readFile(outside, 'utf-8');
    expect(outsideContent).toBe('');
  });

  it('edit rejects when path was swapped to a symlink between read and write', async () => {
    // edit() reads the file, then writes back. After the post-read
    // inode check, an attacker could in theory swap to a symlink
    // before the writeTextFile call. The pre-write guard catches
    // that. We approximate: write a file, resolve, edit-pattern
    // setup, then mid-operation we can't easily inject — instead
    // we test the boundary directly by setting up a symlink that
    // matches a pre-existing inode but points outside, similar
    // shape to the writeText test above.
    // edit() はファイルを読んでから書き戻す。読み込み後の inode チェックの後、writeTextFile を呼ぶまでの間に
    // 攻撃者がシンボリックリンクへすり替える可能性が理論上ある。それは書き込み前のガードが捕まえる。
    // ここでは近似として、ファイルを書いて resolve し、編集の準備をする。操作の途中に割り込むのは簡単ではないので、
    // 代わりに既存の inode に対応しつつ外を指すシンボリックリンクを用意して、境界を直接検証する
    // （上の writeText のテストと同じ形）。
    const target = path.join(h.workspace, 'edit-target.txt');
    await fsp.writeFile(target, 'foo=1\n');
    const r = await h.fs.resolve('edit-target.txt', 'edit');
    // Replace with symlink-to-outside AFTER resolve.
    // resolve の *後で* ワークスペース外へのシンボリックリンクに置き換える。
    const outside = path.join(h.scratch, 'edit-outside.txt');
    await fsp.writeFile(outside, 'foo=1\n');
    await fsp.unlink(target);
    await fsp.symlink(outside, target, 'file');
    const err = await h.fs.edit(r, 'foo=1', 'foo=2').catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    // post-read inode check fires first since inode changed; either
    // catch is acceptable as a security signal.
    // inode が変わっているので読み込み後の inode チェックが先に発火する。どちらで捕まえても
    // セキュリティ上のシグナルとしては受け入れられる。
    expect(['symlink_escape']).toContain((err as { kind: string }).kind);
    const outsideContent = await fsp.readFile(outside, 'utf-8');
    expect(outsideContent).toBe('foo=1\n');
  });

  // 【補足】アトミック書き込みで作る一時ファイル（<名前>.<乱数>.tmp、'wx' = 排他作成モードで open）が、
  // 書き込み直前にワークスペース外へのリンクへすり替えられる競合を再現する。fsp.open をスパイして
  // 該当の一時ファイルの FileHandle.writeFile を横取りし、すり替えてから本来の書き込みを行わせる。
  // それでも symlink_escape で拒否され、外のファイルが書き換わらないことを確認する。
  it('writeTextAtomic does not write through a swapped temporary symlink', async () => {
    const outside = path.join(h.scratch, 'temp-race-outside.txt');
    await fsp.writeFile(outside, 'outside\n');
    const originalOpen = fsp.open.bind(fsp);
    const openSpy = vi
      .spyOn(fsp, 'open')
      .mockImplementation(async (...args) => {
        const fh = await originalOpen(...args);
        const candidate = String(args[0]);
        if (
          candidate.includes('.temp-race.txt.') &&
          candidate.endsWith('.tmp') &&
          args[1] === 'wx'
        ) {
          const originalWriteFile = fh.writeFile.bind(fh);
          vi.spyOn(fh, 'writeFile').mockImplementation(async (...writeArgs) => {
            await fsp.unlink(candidate);
            await fsp.symlink(outside, candidate, 'file');
            return originalWriteFile(...writeArgs);
          });
        }
        return fh;
      });

    try {
      const r = await h.fs.resolve('temp-race.txt', 'write');
      const err = await h.fs
        .writeTextAtomic(r, 'secret\n', { mode: 'create' })
        .catch((e: unknown) => e);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('symlink_escape');
      expect(await fsp.readFile(outside, 'utf-8')).toBe('outside\n');
    } finally {
      openSpy.mockRestore();
    }
  });

  // 【補足】readBytes の maxBytes にハード上限を超える値を渡すと、上限を緩める抜け道にならないよう parse_error。
  it('readBytes rejects opts.maxBytes above MAX_READ_BYTES', async () => {
    const policy = await import('./policy.js');
    const big = path.join(h.workspace, 'overrun.bin');
    await fsp.writeFile(big, Buffer.alloc(policy.MAX_READ_BYTES + 1));
    const r = await h.fs.resolve('overrun.bin', 'read');
    const err = await h.fs
      .readBytes(r, { maxBytes: policy.MAX_READ_BYTES * 10 })
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('parse_error');
  });
});

// 【補足】操作本体で発生した生のエラー（ENOENT など）も FsError に変換され、必ず fs.denied が記録される
// ことを確認するテスト群。監査ログに抜けがあると、拒否・失敗の追跡ができなくなるため。
describe('WorkspaceFileSystem - audit always emits on body errors', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => teardown(h));

  it('wraps a raw ENOENT from edit() and emits fs.denied', async () => {
    // edit() reads via fsp.readFile; against a non-existent file the
    // raw ENOENT used to escape uncategorized — the wrapper now
    // converts it to FsError(path_not_found) and records denial.
    // edit() は fsp.readFile で読む。存在しないファイルに対しては、以前は生の ENOENT が分類されないまま漏れ出ていた。
    // 今はラッパーが FsError(path_not_found) に変換し、拒否として記録する。
    const r = await h.fs.resolve('vanished.txt', 'write');
    const err = await h.fs.edit(r, 'a', 'b').catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('path_not_found');
    const denied = h.events.find((e) => e.type === FS_DENIED_EVENT_TYPE);
    expect(denied).toBeDefined();
    expect((denied!.data as { errorKind: string }).errorKind).toBe(
      'path_not_found',
    );
  });

  it('rejects ENOTDIR ancestor walk with parse_error rather than passing boundary', async () => {
    // Place a regular file where the request expects a directory.
    // 要求がディレクトリを想定している場所に通常ファイルを置く。
    // 【補足】'block/leaf' の祖先 'block' がファイルなので ENOTDIR になる。これを「存在しない祖先」と誤解して
    // 境界を通してしまわず、parse_error で拒否することを確認する。
    await fsp.writeFile(path.join(h.workspace, 'block'), 'not a dir');
    const err = await h.fs
      .resolve('block/leaf', 'write')
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('parse_error');
    const denied = h.events.find((e) => e.type === FS_DENIED_EVENT_TYPE);
    expect(denied).toBeDefined();
  });

  it('fs.denied audit message field is gated behind QWEN_AUDIT_RAW_PATHS (privacy default omits)', async () => {
    // Default (privacy) mode: `message` MUST be absent because the
    // underlying `FsError.message` embeds `${p}` absolute paths
    // that would otherwise leak workspace structure to audit
    // consumers — even when operators explicitly disabled
    // raw-path logging via not-setting `QWEN_AUDIT_RAW_PATHS`.
    // See `audit.ts:recordDenied` — message gates on
    // `includeRawPaths`.
    // 既定（プライバシー）モード: `message` は含めてはならない。元の `FsError.message` には `${p}` の絶対パスが
    // 埋め込まれており、運用者が `QWEN_AUDIT_RAW_PATHS` を設定せず生パスの記録を無効にしていても、
    // 監査ログの消費者にワークスペースの構造が漏れてしまうため。`audit.ts:recordDenied` を参照
    // （message は `includeRawPaths` で制御される）。
    const err = (await h.fs
      .resolve('../escape', 'read')
      .catch((e: unknown) => e)) as { message: string };
    expect(err.message).toMatch(/escapes workspace/);
    const denied = h.events.find((e) => e.type === FS_DENIED_EVENT_TYPE);
    expect(denied).toBeDefined();
    // Privacy-default mode: message is OMITTED.
    // プライバシー既定モード: message は省略される。
    expect((denied!.data as { message?: string }).message).toBeUndefined();
  });

  it('fs.denied carries message when includeRawPaths is enabled (forensic mode)', async () => {
    // Build a fresh harness with includeRawPaths: true to verify
    // the audit message round-trip works in raw-path mode.
    // includeRawPaths: true の新しいファクトリーを作り、生パスモードでは監査の message が
    // エラーメッセージと同じ内容で記録されることを確認する（事後調査（forensic）用のモード）。
    const events: BridgeEvent[] = [];
    const factory = createWorkspaceFileSystemFactory({
      boundWorkspaces: [h.workspace],
      trusted: true,
      emit: (e) => events.push(e),
      includeRawPaths: true,
    });
    const fs = factory.forRequest({ route: 'TEST /op' });
    const err = (await fs
      .resolve('../escape', 'read')
      .catch((e: unknown) => e)) as { message: string };
    expect(err.message).toMatch(/escapes workspace/);
    const denied = events.find((e) => e.type === FS_DENIED_EVENT_TYPE);
    expect(denied).toBeDefined();
    expect((denied!.data as { message?: string }).message).toBe(err.message);
  });
});

describe('WorkspaceFileSystem - glob escape audit', () => {
  // `pattern` rides on the same privacy gate as `relPath` /
  // `message`. Use `includeRawPaths: true` so the orchestrator's
  // pattern wiring is observable in the test harness.
  // `pattern` は `relPath` / `message` と同じプライバシー制御に従う。オーケストレーターが pattern を
  // 監査に渡していることをテストで観測できるよう、`includeRawPaths: true` を使う。
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness({ includeRawPaths: true });
  });
  afterEach(async () => teardown(h));

  it('emits aggregated fs.denied for glob hits filtered as escape', async () => {
    // Create an in-workspace file (legit hit) plus a symlink that
    // resolves outside the workspace (filtered hit). The glob
    // aggregation reports the escape count via a single denial
    // event so audit volume stays bounded on misconfigured trees.
    // ワークスペース内のファイル（正当なヒット）と、ワークスペース外に解決されるシンボリックリンク（除外されるヒット）を作る。
    // glob の集約処理は、脱出したヒットの件数を 1 件の拒否イベントにまとめて報告するので、設定のおかしいツリー
    // （外向きリンクが大量にある等）でも監査ログの量が抑えられる。
    await fsp.writeFile(path.join(h.workspace, 'inside.ts'), 'x');
    const outside = path.join(h.scratch, 'outside.ts');
    await fsp.writeFile(outside, 'y');
    await fsp.symlink(outside, path.join(h.workspace, 'leak.ts'), 'file');
    const hits = await h.fs.glob('*.ts');
    const names = hits.map((p) => path.basename(p)).sort();
    expect(names).toContain('inside.ts');
    expect(names).not.toContain('outside.ts');
    const denied = h.events.find(
      (e) =>
        e.type === FS_DENIED_EVENT_TYPE &&
        (e.data as { errorKind: string }).errorKind === 'symlink_escape',
    );
    expect(denied).toBeDefined();
    expect((denied!.data as { hint?: string }).hint).toMatch(
      /\d+ hit\(s\) that resolved outside workspace/,
    );
    expect((denied!.data as { pattern?: string }).pattern).toBe('*.ts');
  });

  // 【補足】glob のヒットの realpath が EACCES（権限なし）で失敗した場合は、symlink_escape ではなく
  // permission_denied として別に分類して監査することを確認する（原因を取り違えないため）。
  // fsp.realpath をスパイして、blocked.ts だけ EACCES を投げるようにしている。
  it('classifies glob realpath permission failures separately', async () => {
    await fsp.writeFile(path.join(h.workspace, 'inside.ts'), 'x');
    await fsp.writeFile(path.join(h.workspace, 'blocked.ts'), 'y');

    const originalRealpath = fsp.realpath.bind(fsp);
    const realpathSpy = vi.spyOn(fsp, 'realpath').mockImplementation((async (
      ...args: Parameters<typeof fsp.realpath>
    ) => {
      if (String(args[0]).endsWith(`${path.sep}blocked.ts`)) {
        const err = new Error('blocked') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return originalRealpath(...args);
    }) as typeof fsp.realpath);

    try {
      const hits = await h.fs.glob('*.ts');
      expect(hits.map((p) => path.basename(p))).toEqual(['inside.ts']);
    } finally {
      realpathSpy.mockRestore();
    }

    const permissionDenied = h.events.find(
      (e) =>
        e.type === FS_DENIED_EVENT_TYPE &&
        (e.data as { errorKind: string }).errorKind === 'permission_denied',
    );
    const symlinkEscape = h.events.find(
      (e) =>
        e.type === FS_DENIED_EVENT_TYPE &&
        (e.data as { errorKind: string }).errorKind === 'symlink_escape',
    );
    expect(permissionDenied).toBeDefined();
    expect(symlinkEscape).toBeUndefined();
  });

  it('records fs.access with workspace-hashed pathHash and pattern field on glob success (raw-paths mode)', async () => {
    await fsp.writeFile(path.join(h.workspace, 'one.ts'), 'a');
    await h.fs.glob('*.ts');
    const access = h.events.find(
      (e) =>
        e.type === FS_ACCESS_EVENT_TYPE &&
        (e.data as { intent: string }).intent === 'glob',
    );
    expect(access).toBeDefined();
    const data = access!.data as { pathHash: string; pattern?: string };
    expect(data.pattern).toBe('*.ts');
    // Hash equals sha256(boundWorkspace) sliced to 16 hex chars —
    // every glob audit row in this workspace shares the same
    // pathHash, and `pattern` is the per-call signal.
    // ハッシュは sha256(boundWorkspace) の先頭 16 桁の 16 進数と等しい。このワークスペースの glob 監査行は
    // すべて同じ pathHash を共有し、呼び出しごとの違いは `pattern` で表れる。
    const expectedHash = createHash('sha256')
      .update(h.workspace)
      .digest('hex')
      .slice(0, 16);
    expect(data.pathHash).toBe(expectedHash);
  });

  it('emits fs.denied with pattern when glob pattern is rejected as parse_error (raw-paths mode)', async () => {
    await expect(h.fs.glob('../../**')).rejects.toThrow(/'..' segments/);
    const denied = h.events.find(
      (e) =>
        e.type === FS_DENIED_EVENT_TYPE &&
        (e.data as { intent: string }).intent === 'glob' &&
        (e.data as { errorKind: string }).errorKind === 'parse_error',
    );
    expect(denied).toBeDefined();
    expect((denied!.data as { pattern?: string }).pattern).toBe('../../**');
  });
});

describe('WorkspaceFileSystem - glob audit privacy default', () => {
  // Default factory has `includeRawPaths: false`. The orchestrator
  // still passes the pattern, but the audit publisher must strip it
  // — same gate as `relPath` / `message`. Locks the privacy regression
  // surfaced by the round-1 review on PR #4269.
  // 既定のファクトリーは `includeRawPaths: false`。オーケストレーターは pattern を渡し続けるが、監査の
  // 発行側（publisher）はそれを取り除かなければならない（`relPath` / `message` と同じ制御）。PR #4269 の
  // 第 1 回レビューで見つかったプライバシーの退行を固定する。
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => teardown(h));

  it('strips pattern from fs.access in privacy default', async () => {
    await fsp.writeFile(path.join(h.workspace, 'one.ts'), 'a');
    await h.fs.glob('*.ts');
    const access = h.events.find(
      (e) =>
        e.type === FS_ACCESS_EVENT_TYPE &&
        (e.data as { intent: string }).intent === 'glob',
    );
    expect(access).toBeDefined();
    expect(access!.data).not.toHaveProperty('pattern');
    expect(access!.data).not.toHaveProperty('relPath');
  });

  it('strips pattern from fs.denied in privacy default', async () => {
    await expect(h.fs.glob('../../**')).rejects.toThrow();
    const denied = h.events.find(
      (e) =>
        e.type === FS_DENIED_EVENT_TYPE &&
        (e.data as { intent: string }).intent === 'glob' &&
        (e.data as { errorKind: string }).errorKind === 'parse_error',
    );
    expect(denied).toBeDefined();
    expect(denied!.data).not.toHaveProperty('pattern');
  });
});

// 【補足】複数ワークスペースルート（primary と second）のテスト群。IDE で複数フォルダを開いた状態に相当。
// 相対パスは primary 基準、絶対パスはどのルート配下でも可。glob は全ルートを探索し、同じ実体（シンボリック
// リンク経由の重複）は 1 件にまとめる。一部のルートが失敗しても健全なルートの結果は返し、全滅なら
// AggregateError（複数の例外をまとめる組み込みエラー）を原因とする FsError を投げる。
describe('WorkspaceFileSystem - multi-root workspaces', () => {
  let h: Harness & { secondWorkspace: string };
  beforeEach(async () => {
    h = await makeMultiRootHarness();
  });
  afterEach(async () => teardown(h));

  it('resolves and reads absolute paths from a secondary root', async () => {
    const target = path.join(h.secondWorkspace, 'pkg', 'index.ts');
    await fsp.mkdir(path.dirname(target));
    await fsp.writeFile(target, 'export const value = 1;\n');

    const resolved = await h.fs.resolve(target, 'read');
    const out = await h.fs.readText(resolved);

    expect(resolved).toBe(target);
    expect(out.content).toBe('export const value = 1;\n');
  });

  it('resolves relative write targets against the primary root', async () => {
    await fsp.mkdir(path.join(h.secondWorkspace, 'src'));

    const resolved = await h.fs.resolve('src/new.ts', 'write');

    expect(resolved).toBe(path.join(h.workspace, 'src', 'new.ts'));
  });

  it('writes absolute paths inside a secondary root', async () => {
    const target = path.join(h.secondWorkspace, 'src', 'created.ts');
    await fsp.mkdir(path.dirname(target));

    const resolved = await h.fs.resolve(target, 'write');
    await h.fs.writeText(resolved, 'export const created = true;\n');

    await expect(fsp.readFile(target, 'utf8')).resolves.toBe(
      'export const created = true;\n',
    );
    expect(
      h.events.find(
        (e) =>
          e.type === FS_ACCESS_EVENT_TYPE &&
          (e.data as { intent?: string }).intent === 'write',
      ),
    ).toBeDefined();
  });

  it('glob searches every root and returns absolute paths without relative dedup', async () => {
    const primaryPackage = path.join(h.workspace, 'package.json');
    const secondPackage = path.join(h.secondWorkspace, 'package.json');
    await fsp.writeFile(primaryPackage, '{}\n');
    await fsp.writeFile(secondPackage, '{}\n');

    const hits = await h.fs.glob('package.json');

    expect(hits.sort()).toEqual([primaryPackage, secondPackage].sort());
  });

  it('glob enforces maxResults across all roots', async () => {
    for (const workspace of [h.workspace, h.secondWorkspace]) {
      await fsp.writeFile(path.join(workspace, 'a.ts'), '');
      await fsp.writeFile(path.join(workspace, 'b.ts'), '');
      await fsp.writeFile(path.join(workspace, 'c.ts'), '');
    }

    const hits = await h.fs.glob('*.ts', { maxResults: 3 });

    expect(hits).toHaveLength(3);
  });

  // Where permission bits do not bind, the mode-000 root stays readable
  // and the failing-root branch is never taken.
  // パーミッションビットが効かない環境では mode 000 のルートも読めたままになり、「失敗したルート」の
  // 分岐を通らないので、スキップする。
  it.skipIf(!arePermissionBitsEnforced())(
    'returns healthy root glob results when one workspace root fails',
    async () => {
      await fsp.writeFile(path.join(h.workspace, 'primary.ts'), '');
      await fsp.chmod(h.secondWorkspace, 0o000);
      try {
        await expect(h.fs.glob('*.ts')).resolves.toEqual([
          path.join(h.workspace, 'primary.ts'),
        ]);
      } finally {
        await fsp.chmod(h.secondWorkspace, 0o700);
      }
    },
  );

  // Where permission bits do not bind, both mode-000 roots stay readable
  // and both globs succeed.
  // パーミッションビットが効かない環境では mode 000 の両ルートとも読めたままで、両方の glob が成功してしまう。
  it.skipIf(!arePermissionBitsEnforced())(
    'throws AggregateError when every workspace root glob fails',
    async () => {
      await fsp.chmod(h.workspace, 0o000);
      await fsp.chmod(h.secondWorkspace, 0o000);
      try {
        const err = await h.fs.glob('*.ts').catch((e: unknown) => e);
        const cause = (err as Error & { cause?: unknown }).cause;

        expect(isFsError(err)).toBe(true);
        expect(cause).toBeInstanceOf(AggregateError);
        expect((cause as AggregateError).errors).toHaveLength(2);
      } finally {
        await fsp.chmod(h.workspace, 0o700);
        await fsp.chmod(h.secondWorkspace, 0o700);
      }
    },
  );

  it('glob with cwd searches only that resolved root', async () => {
    await fsp.writeFile(path.join(h.workspace, 'primary.ts'), '');
    await fsp.writeFile(path.join(h.secondWorkspace, 'secondary.ts'), '');
    const cwd = await h.fs.resolve(h.secondWorkspace, 'glob');

    const hits = await h.fs.glob('*.ts', { cwd });

    expect(hits).toEqual([path.join(h.secondWorkspace, 'secondary.ts')]);
  });

  it('deduplicates glob hits that resolve to the same workspace file', async () => {
    const target = path.join(h.secondWorkspace, 'shared.ts');
    await fsp.writeFile(target, '');
    await fsp.symlink(target, path.join(h.workspace, 'linked.ts'), 'file');

    const hits = await h.fs.glob('*.ts');

    expect(hits).toEqual([target]);
  });

  // 【補足】primary 内のリンク linked.log が second 内の secret.log を指す場合、無視ルールはリンクの置き場所
  // （primary）ではなく実体のあるワークスペース（second の .gitignore の *.log）で判定されることを確認する。
  it('glob applies ignore rules from the canonical target workspace', async () => {
    await teardown(h);
    h = await makeMultiRootHarness((_primaryDir, secondDir) =>
      fsp.writeFile(path.join(secondDir, '.gitignore'), '*.log\n'),
    );
    const target = path.join(h.secondWorkspace, 'secret.log');
    await fsp.writeFile(target, '');
    await fsp.symlink(target, path.join(h.workspace, 'linked.log'), 'file');

    const hits = await h.fs.glob('linked.log');

    expect(hits).toEqual([]);
  });

  // 【補足】入れ子のルート（parent と parent/child）は、どちらの規則を適用するか曖昧になるので、
  // ファクトリー作成時点で拒否する。
  it('rejects nested workspace roots at factory construction', async () => {
    const scratch = await fsp.mkdtemp(
      path.join(
        os.tmpdir(),
        `qwen-wfs-nested-${randomBytes(4).toString('hex')}-`,
      ),
    );
    try {
      const parent = path.join(scratch, 'parent');
      const child = path.join(parent, 'child');
      await fsp.mkdir(child, { recursive: true });

      expect(() =>
        createWorkspaceFileSystemFactory({
          boundWorkspaces: [
            canonicalizeWorkspace(parent),
            canonicalizeWorkspace(child),
          ],
          trusted: true,
          emit: () => undefined,
        }),
      ).toThrow(/nested/i);
    } finally {
      await fsp.rm(scratch, { recursive: true, force: true });
    }
  });
});

// 【補足】writeBytesAtomic（バイナリのアトミック書き込み。ファイルアップロード用）のテスト群。
// テキストとは別の上限（MAX_UPLOAD_BYTES = 50 MiB）を使い、既存ファイルは上書きしない（no-clobber）。
describe('WorkspaceFileSystem - writeBytesAtomic', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => teardown(h));

  it('round-trips arbitrary bytes byte-identically', async () => {
    const data = randomBytes(4096);
    const r = await h.fs.resolve('blob.bin', 'write');
    const out = await h.fs.writeBytesAtomic(r, data);
    expect(out.sizeBytes).toBe(data.length);
    expect(out.hash).toBe(rawHash(data));
    expect(await fsp.readFile(r as string)).toEqual(data);
  });

  it('accepts an empty buffer and hashes it', async () => {
    const r = await h.fs.resolve('empty.bin', 'write');
    const out = await h.fs.writeBytesAtomic(r, Buffer.alloc(0));
    expect(out.sizeBytes).toBe(0);
    expect(out.hash).toBe(rawHash(Buffer.alloc(0)));
    expect((await fsp.stat(r as string)).size).toBe(0);
  });

  it('accepts a payload above the 5 MiB text cap (binary policy applies)', async () => {
    // 6 MiB > MAX_WRITE_BYTES (5 MiB) but <= MAX_UPLOAD_BYTES (50 MiB):
    // proves the byte path does not reuse the text-write default.
    // 6 MiB > MAX_WRITE_BYTES（5 MiB）だが <= MAX_UPLOAD_BYTES（50 MiB）: バイナリ経路がテキスト書き込みの
    // 既定上限を使い回していないことを証明する。
    const data = Buffer.alloc(6 * 1024 * 1024, 7);
    const r = await h.fs.resolve('big.bin', 'write');
    const out = await h.fs.writeBytesAtomic(r, data);
    expect(out.sizeBytes).toBe(data.length);
    expect((await fsp.stat(r as string)).size).toBe(data.length);
  });

  it('rejects a payload above MAX_UPLOAD_BYTES with file_too_large', async () => {
    const data = Buffer.alloc(50 * 1024 * 1024 + 1);
    const r = await h.fs.resolve('too-big.bin', 'write');
    const err = await h.fs.writeBytesAtomic(r, data).catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('file_too_large');
    await expect(fsp.stat(r as string)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('rejects an existing target with file_already_exists', async () => {
    await fsp.writeFile(path.join(h.workspace, 'taken.bin'), 'x');
    const r = await h.fs.resolve('taken.bin', 'write');
    const err = await h.fs
      .writeBytesAtomic(r, Buffer.from('y'))
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('file_already_exists');
    // The existing content is untouched.
    // 既存の内容には手を付けていないこと。
    expect(
      await fsp.readFile(path.join(h.workspace, 'taken.bin'), 'utf-8'),
    ).toBe('x');
  });

  it('does not audit a no-clobber collision as fs.denied', async () => {
    // Collisions are the upload route's expected candidate-loop control
    // flow; monitoring keyed on fs.denied volume must not see them.
    // 衝突（同名ファイルの存在）は、アップロードのルートが候補名を順に試すループでの想定内の制御フローであり、
    // fs.denied の件数を監視するモニタリングに拾われてはならない。
    // 【補足】例: upload.png が既にあれば upload-1.png を試す、という流れで毎回 fs.denied が出るとノイズになる。
    await fsp.writeFile(path.join(h.workspace, 'taken.bin'), 'x');
    const r = await h.fs.resolve('taken.bin', 'write');
    const deniedBefore = h.events.filter(
      (e) => e.type === FS_DENIED_EVENT_TYPE,
    ).length;
    await expect(
      h.fs.writeBytesAtomic(r, Buffer.from('y')),
    ).rejects.toMatchObject({ kind: 'file_already_exists' });
    expect(
      h.events.filter((e) => e.type === FS_DENIED_EVENT_TYPE),
    ).toHaveLength(deniedBefore);
  });

  it('rejects an escaping symlink at the boundary', async () => {
    const outside = path.join(h.scratch, 'outside.txt');
    await fsp.writeFile(outside, 'external');
    const link = path.join(h.workspace, 'evil-link');
    await fsp.symlink(outside, link);
    const err = await h.fs.resolve('evil-link', 'write').catch((e) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('symlink_escape');
    expect(await fsp.readFile(outside, 'utf-8')).toBe('external');
  });

  it('rejects a direct symlink target with symlink_escape', async () => {
    // Bypasses `resolve`'s realpath-follow to exercise the defensive
    // lstat branch in the no-clobber create path. The route never hands
    // `writeBytesAtomic` an in-workspace symlink (it numbers instead), but
    // the fs primitive must still refuse to publish through one.
    // `resolve` の realpath によるリンク追跡をあえて迂回し、上書きしない新規作成経路にある防御的な lstat 分岐を
    // 通す。ルート（アップロード API）はワークスペース内のシンボリックリンクを `writeBytesAtomic` に渡すことは
    // ない（代わりに番号付きの別名にする）が、ファイルシステムの基本操作としてもリンク越しに公開（確定）することは
    // 拒否しなければならない。
    const real = path.join(h.workspace, 'real.bin');
    await fsp.writeFile(real, 'orig');
    const link = path.join(h.workspace, 'link.bin');
    await fsp.symlink(real, link);
    const err = await h.fs
      .writeBytesAtomic(link as ResolvedPath, Buffer.from('overwrite?'))
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('symlink_escape');
    expect(await fsp.readFile(real, 'utf-8')).toBe('orig');
  });

  it('creates new files at 0o600', async () => {
    if (process.platform === 'win32') return;
    const r = await h.fs.resolve('secret.bin', 'write');
    await h.fs.writeBytesAtomic(r, Buffer.from('s3cret'));
    const mode = (await fsp.stat(r as string)).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('fails with untrusted_workspace on an untrusted factory', async () => {
    await teardown(h);
    h = await makeHarness({ trusted: false });
    const r = await h.fs.resolve('nope.bin', 'write');
    const err = await h.fs
      .writeBytesAtomic(r, Buffer.from('x'))
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('untrusted_workspace');
  });

  // 【補足】一時ファイルを書き終えて本来の名前で公開（publish）する直前に世代が閉じた場合、対象ファイルも
  // 一時ファイル（*.tmp）も残さないことを確認する（後始末の検証）。
  it('leaves no target when the generation closes before publication', async () => {
    let checks = 0;
    await teardown(h);
    h = await makeHarness({
      generationGuard: {
        assertOpen() {
          checks += 1;
          // resolve() consumes calls 1-2; writeBytesAtomic entry (3) and
          // the inside-lock re-check (4) precede the pre-publish checkpoint
          // (5). Close at the final publish checkpoint, when the temp file
          // already exists.
          // resolve() が 1〜2 回目を消費し、writeBytesAtomic の入口（3）とロック取得後の再確認（4）が
          // 公開直前のチェックポイント（5）より前にある。一時ファイルがすでに存在する最後の公開チェックポイントで閉じる。
          if (checks === 5) throw new Error('generation closed');
        },
      },
    });
    const target = path.join(h.workspace, 'gen-closed.bin');
    const r = await h.fs.resolve(target, 'write');
    await expect(
      h.fs.writeBytesAtomic(r, Buffer.from('must not land')),
    ).rejects.toThrow('generation closed');
    expect(checks).toBe(5);
    await expect(fsp.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    // No stray temp files left behind in the workspace.
    // ワークスペースに一時ファイルの残骸が残っていないこと。
    const leftover = (await fsp.readdir(h.workspace)).filter((n) =>
      n.endsWith('.tmp'),
    );
    expect(leftover).toEqual([]);
  });

  // 【補足】公開直前に外部のプロセスが同じ名前のファイルを先に作った（競争に負けた）場合でも、それを上書き
  // （clobber）せず file_already_exists で失敗し、一時ファイルも残さないことを確認する。公開には上書きしない
  // 操作（例: link/rename の排他版）を使っている、という契約の検証。
  it('never clobbers when an external writer wins the pre-publish race', async () => {
    let checks = 0;
    let target = '';
    await teardown(h);
    h = await makeHarness({
      generationGuard: {
        assertOpen() {
          checks += 1;
          // At the pre-publish checkpoint (after the entry/lock checks and
          // the temp write), an external writer grabs the name.
          // 公開直前のチェックポイント（入口・ロックの確認と一時ファイルの書き込みの後）で、外部の書き込み手が
          // その名前を先に取ってしまう。
          if (checks === 5) writeFileSync(target, 'external');
        },
      },
    });
    target = path.join(h.workspace, 'race.bin');
    const r = await h.fs.resolve('race.bin', 'write');
    const err = await h.fs
      .writeBytesAtomic(r, Buffer.from('upload'))
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('file_already_exists');
    // The external writer's content is untouched.
    // 外部の書き込み手の内容には手を付けていないこと。
    expect(await fsp.readFile(target, 'utf-8')).toBe('external');
    const leftover = (await fsp.readdir(h.workspace)).filter((n) =>
      n.endsWith('.tmp'),
    );
    expect(leftover).toEqual([]);
  });

  it('records audit access on success and denial', async () => {
    const ignore = new Ignore().add(['*.log']);
    await teardown(h);
    h = await makeHarness({ ignore });

    const data = randomBytes(64);
    const r = await h.fs.resolve('audit.log', 'write');
    await h.fs.writeBytesAtomic(r, data);
    const access = h.events.find(
      (e) =>
        e.type === FS_ACCESS_EVENT_TYPE &&
        (e.data as { intent: string }).intent === 'write',
    );
    expect(access).toBeDefined();
    expect((access!.data as { sizeBytes: number }).sizeBytes).toBe(data.length);
    expect((access!.data as { matchedIgnore?: string }).matchedIgnore).toBe(
      'file',
    );

    const tooBig = await h.fs.resolve('audit-big.bin', 'write');
    await h.fs
      .writeBytesAtomic(tooBig, Buffer.alloc(50 * 1024 * 1024 + 1))
      .catch(() => {});
    const denied = h.events.find(
      (e) =>
        e.type === FS_DENIED_EVENT_TYPE &&
        (e.data as { errorKind: string }).errorKind === 'file_too_large',
    );
    expect(denied).toBeDefined();
  });
});

// 【補足】deleteDirectory（ディレクトリの再帰削除）のテスト群。再帰削除は最も破壊的な操作なので、
// 次をすべて確認する:
//   - 削除中に中身が変わった（ENOTEMPTY）場合は再試行可能な io_error（503）にし、兄弟ファイルは消さない
//   - 中のシンボリックリンクはリンク自体だけ消し、リンク先（ワークスペース内外とも）は消さない
//   - 空文字・'.'・'..'・ワークスペースルート・通常ファイル・外向きリンク（祖先含む）は拒否
//   - 検査後にシンボリックリンクへすり替えられても拒否（TOCTOU 対策）
//   - 未信頼ワークスペースでは拒否、再帰削除の直前に世代を再確認
// deleteDirectory はオプショナルなメソッドなので、呼び出しに `!`（非 null アサーション）を付けている。
// afterEach の vi.restoreAllMocks() は各テストで張った fsp のスパイを元に戻す。
describe('WorkspaceFileSystem - deleteDirectory', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await teardown(h);
  });

  it('classifies changing directory contents as retryable without deleting siblings', async () => {
    const target = path.join(h.workspace, 'folder');
    await fsp.mkdir(target);
    await fsp.writeFile(path.join(target, 'keep.txt'), 'keep');
    await fsp.writeFile(path.join(h.workspace, 'sibling.txt'), 'sibling');
    vi.spyOn(fsp, 'rm').mockRejectedValueOnce(
      Object.assign(new Error('directory is not empty'), { code: 'ENOTEMPTY' }),
    );
    await expect(h.fs.deleteDirectory!('folder')).rejects.toMatchObject({
      kind: 'io_error',
      status: 503,
    });
    expect(await fsp.readFile(path.join(target, 'keep.txt'), 'utf8')).toBe(
      'keep',
    );
    expect(
      await fsp.readFile(path.join(h.workspace, 'sibling.txt'), 'utf8'),
    ).toBe('sibling');
  });

  it.each([false, true])(
    'deletes a directory with contents=%s and audits it',
    async (nonempty) => {
      const target = path.join(h.workspace, 'folder');
      await fsp.mkdir(target);
      if (nonempty) {
        await fsp.mkdir(path.join(target, 'nested'));
        await fsp.writeFile(
          path.join(target, 'nested/data.bin'),
          Buffer.from([0, 255]),
        );
      }
      await fsp.writeFile(path.join(h.workspace, 'keep.txt'), 'keep');
      expect(await h.fs.deleteDirectory!('folder')).toBe(target);
      await expect(fsp.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(
        await fsp.readFile(path.join(h.workspace, 'keep.txt'), 'utf8'),
      ).toBe('keep');
      expect(h.events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: FS_ACCESS_EVENT_TYPE,
            data: expect.objectContaining({
              intent: 'delete',
              operation: 'rm',
            }),
          }),
        ]),
      );
    },
  );

  it('unlinks nested symlinks without removing their inside or outside targets', async () => {
    const folder = path.join(h.workspace, 'folder');
    const inside = path.join(h.workspace, 'keep-inside');
    const outside = path.join(h.scratch, 'keep-outside');
    for (const directory of [folder, inside, outside])
      await fsp.mkdir(directory);
    for (const directory of [inside, outside])
      await fsp.writeFile(path.join(directory, 'keep.txt'), 'keep');
    await fsp.symlink(inside, path.join(folder, 'inside-link'), 'dir');
    await fsp.symlink(outside, path.join(folder, 'outside-link'), 'dir');
    await fsp.symlink(
      path.join(outside, 'keep.txt'),
      path.join(folder, 'file-link'),
      'file',
    );
    await fsp.symlink('absent', path.join(folder, 'dangling-link'), 'file');
    await h.fs.deleteDirectory!('folder');
    await expect(fsp.stat(folder)).rejects.toMatchObject({ code: 'ENOENT' });
    for (const directory of [inside, outside])
      expect(await fsp.readFile(path.join(directory, 'keep.txt'), 'utf8')).toBe(
        'keep',
      );
  });

  it.each(['', '.', '..', 'folder/', '../outside', 'regular.txt'])(
    'refuses invalid or non-directory target %j',
    async (input) => {
      await fsp.mkdir(path.join(h.workspace, 'folder'));
      await fsp.writeFile(path.join(h.workspace, 'folder/keep.txt'), 'keep');
      await fsp.writeFile(path.join(h.workspace, 'regular.txt'), 'keep');
      await expect(h.fs.deleteDirectory!(input)).rejects.toBeInstanceOf(Error);
      expect(
        await fsp.readFile(path.join(h.workspace, 'folder/keep.txt'), 'utf8'),
      ).toBe('keep');
      expect(
        await fsp.readFile(path.join(h.workspace, 'regular.txt'), 'utf8'),
      ).toBe('keep');
    },
  );

  it('refuses an absolute workspace root and reports missing directories', async () => {
    await expect(h.fs.deleteDirectory!(h.workspace)).rejects.toBeInstanceOf(
      Error,
    );
    await expect(h.fs.deleteDirectory!('absent')).rejects.toMatchObject({
      kind: 'path_not_found',
    });
    expect((await fsp.stat(h.workspace)).isDirectory()).toBe(true);
  });

  it('refuses final symlinks and escaping symlink ancestors', async () => {
    const outside = path.join(h.scratch, 'outside');
    await fsp.mkdir(path.join(outside, 'nested'), { recursive: true });
    await fsp.writeFile(path.join(outside, 'nested/keep.txt'), 'keep');
    const link = path.join(h.workspace, 'link');
    await fsp.symlink(outside, link, 'dir');
    for (const input of ['link', 'link/nested'])
      await expect(h.fs.deleteDirectory!(input)).rejects.toMatchObject({
        kind: 'symlink_escape',
      });
    expect((await fsp.lstat(link)).isSymbolicLink()).toBe(true);
    expect(
      await fsp.readFile(path.join(outside, 'nested/keep.txt'), 'utf8'),
    ).toBe('keep');
  });

  it('refuses a directory swapped for a symlink after metadata inspection', async () => {
    const target = path.join(h.workspace, 'folder');
    const moved = path.join(h.workspace, 'moved');
    const outside = path.join(h.scratch, 'outside');
    for (const directory of [target, outside]) {
      await fsp.mkdir(directory);
      await fsp.writeFile(path.join(directory, 'keep.txt'), 'keep');
    }
    const lstat = fsp.lstat;
    vi.spyOn(fsp, 'lstat').mockImplementation(async (...args) => {
      const stat = await lstat(...args);
      if (args[0] === target) {
        await fsp.rename(target, moved);
        await fsp.symlink(outside, target, 'dir');
      }
      return stat;
    });
    await expect(h.fs.deleteDirectory!('folder')).rejects.toMatchObject({
      kind: 'symlink_escape',
    });
    for (const directory of [moved, outside]) {
      expect(await fsp.readFile(path.join(directory, 'keep.txt'), 'utf8')).toBe(
        'keep',
      );
    }
  });

  // 【補足】後半: 削除対象の lstat（メタ情報の検査）が終わった時点で世代を閉じ、再帰削除の直前の
  // 世代確認で中断されて、中身が消されないことを確認する。
  it('refuses untrusted deletion and rechecks generation before recursive removal', async () => {
    await teardown(h);
    h = await makeHarness({ trusted: false });
    await fsp.mkdir(path.join(h.workspace, 'folder'));
    await expect(h.fs.deleteDirectory!('folder')).rejects.toMatchObject({
      kind: 'untrusted_workspace',
    });
    await teardown(h);
    let closed = false;
    const failure = Object.assign(new Error('closed'), {
      code: 'workspace_generation_closed',
    });
    h = await makeHarness({
      generationGuard: {
        assertOpen() {
          if (closed) throw failure;
        },
      },
    });
    const target = path.join(h.workspace, 'folder');
    await fsp.mkdir(target);
    await fsp.writeFile(path.join(target, 'keep.txt'), 'keep');
    const lstat = fsp.lstat;
    vi.spyOn(fsp, 'lstat').mockImplementation(async (...args) => {
      const stat = await lstat(...args);
      if (args[0] === target) closed = true;
      return stat;
    });
    await expect(h.fs.deleteDirectory!('folder')).rejects.toBe(failure);
    expect(await fsp.readFile(path.join(target, 'keep.txt'), 'utf8')).toBe(
      'keep',
    );
  });
});

// 【補足】createDirectory（クライアント指定の相対パスに、ディレクトリを 1 つだけ作る API）のテスト群。
// 既存の親ディレクトリの下に 1 階層だけ作り、既存ならファイル・ディレクトリを問わず file_already_exists（409）。
// 同じパスへの同時作成は 1 つだけ成功する。Windows の危険な名前（末尾ドット、NUL などのデバイス名）、
// 脱出、親のシンボリックリンクへのすり替え、未信頼・世代クローズもすべて拒否する。
describe('WorkspaceFileSystem - createDirectory', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => {
    await teardown(h);
  });

  it.each(['create', 'delete'] as const)(
    'records ignored-directory audit metadata on %s',
    async (operation) => {
      await teardown(h);
      h = await makeHarness({ ignore: new Ignore().add(['dist/']) });
      if (operation === 'delete')
        await fsp.mkdir(path.join(h.workspace, 'dist'));
      await (operation === 'create'
        ? h.fs.createDirectory!('dist')
        : h.fs.deleteDirectory!('dist'));
      const event = h.events.find(
        (entry) => entry.type === FS_ACCESS_EVENT_TYPE,
      );
      expect(event?.data).toMatchObject({
        matchedIgnore: 'directory',
        ...(operation === 'create' ? { sizeBytes: 0 } : {}),
      });
    },
  );

  // 【補足】'reports.' は Windows では 'reports' と同じものを指し、NUL はデバイス名。どちらも
  // 作成・削除ともに拒否し、既存の reports ディレクトリが巻き込まれないことを確認する。
  // `operation.call(h.fs, input)` は、取り出したメソッドを this=h.fs で呼ぶため（JS のメソッドは
  // 取り出すと this が外れるので call で明示する）。
  it.each(['reports.', 'NUL'])(
    'rejects suspicious leaf %j and preserves reports',
    async (input) => {
      await fsp.mkdir(path.join(h.workspace, 'reports'));
      await fsp.writeFile(path.join(h.workspace, 'reports/keep.txt'), 'keep');
      for (const operation of [h.fs.createDirectory!, h.fs.deleteDirectory!]) {
        await expect(operation.call(h.fs, input)).rejects.toMatchObject({
          kind: 'path_outside_workspace',
          status: 400,
        });
      }
      expect(
        await fsp.readFile(path.join(h.workspace, 'reports/keep.txt'), 'utf8'),
      ).toBe('keep');
    },
  );

  it('creates exactly one directory under an existing parent and audits it', async () => {
    await fsp.mkdir(path.join(h.workspace, 'src'));
    await expect(h.fs.createDirectory!('src/新 folder')).resolves.toBe(
      path.join(h.workspace, 'src/新 folder'),
    );
    expect(
      (await fsp.stat(path.join(h.workspace, 'src/新 folder'))).isDirectory(),
    ).toBe(true);
    expect(h.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: FS_ACCESS_EVENT_TYPE,
          data: expect.objectContaining({
            intent: 'write',
            operation: 'mkdir',
          }),
        }),
      ]),
    );
  });

  it('preserves existing files and directories on collision', async () => {
    await fsp.writeFile(path.join(h.workspace, 'file'), 'keep');
    await fsp.mkdir(path.join(h.workspace, 'folder'));
    for (const input of ['file', 'folder']) {
      await expect(h.fs.createDirectory!(input)).rejects.toMatchObject({
        kind: 'file_already_exists',
        status: 409,
      });
    }
    expect(await fsp.readFile(path.join(h.workspace, 'file'), 'utf8')).toBe(
      'keep',
    );
  });

  // 【補足】Promise.allSettled は全 Promise の結果（成功/失敗）を待って配列で返す。同時に 2 回作っても
  // 成功は 1 つだけで、もう一方は file_already_exists になることを確認する（競合時の排他性）。
  it('only one same-path create succeeds', async () => {
    const results = await Promise.allSettled([
      h.fs.createDirectory!('same'),
      h.fs.createDirectory!('same'),
    ]);
    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    expect(
      results.find((result) => result.status === 'rejected'),
    ).toMatchObject({ reason: { kind: 'file_already_exists' } });
  });

  // 【補足】最後の mkdir の直前に外部プロセスが同じディレクトリを作った場合（EEXIST）も、
  // 衝突（409）として報告することを確認する。
  it('reports a directory created externally at the final mkdir as a collision', async () => {
    const target = path.join(h.workspace, 'raced');
    const mkdir = fsp.mkdir;
    const spy = vi
      .spyOn(fsp, 'mkdir')
      .mockImplementation(async (input, options) => {
        if (String(input) === target) await mkdir(target);
        return mkdir(input, options);
      });
    try {
      await expect(h.fs.createDirectory!('raced')).rejects.toMatchObject({
        kind: 'file_already_exists',
        status: 409,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    '',
    '.',
    '..',
    '/',
    'folder/',
    'name\0',
    '../escape',
    'missing/child',
  ])('refuses invalid, escaping or missing-parent path %j', async (input) => {
    await expect(h.fs.createDirectory!(input)).rejects.toBeInstanceOf(Error);
    await expect(
      fsp.stat(path.join(h.scratch, 'escape')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      fsp.stat(path.join(h.workspace, 'missing')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses final symlinks and parent symlink escapes', async () => {
    await fsp.symlink(h.scratch, path.join(h.workspace, 'link'), 'dir');
    for (const input of ['link', 'link/child']) {
      await expect(h.fs.createDirectory!(input)).rejects.toMatchObject({
        kind: 'symlink_escape',
      });
    }
    await expect(fsp.stat(path.join(h.scratch, 'child'))).rejects.toMatchObject(
      { code: 'ENOENT' },
    );
  });

  // 【補足】検証後、作成直前に親ディレクトリがワークスペース外へのリンクにすり替えられても、
  // 外側にディレクトリを作らず symlink_escape で拒否することを確認する（TOCTOU 対策）。
  it('refuses a canonical parent swapped for a symlink before creation', async () => {
    await fsp.mkdir(path.join(h.workspace, 'parent'));
    const target = path.join(h.workspace, 'parent/new');
    const realLstat = fsp.lstat;
    const spy = vi.spyOn(fsp, 'lstat').mockImplementation(async (...args) => {
      if (String(args[0]) === target) {
        await fsp.rmdir(path.dirname(target));
        await fsp.symlink(h.scratch, path.dirname(target), 'dir');
      }
      return realLstat(...args);
    });
    try {
      await expect(h.fs.createDirectory!('parent/new')).rejects.toMatchObject({
        kind: 'symlink_escape',
      });
      await expect(fsp.stat(path.join(h.scratch, 'new'))).rejects.toMatchObject(
        { code: 'ENOENT' },
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('enforces trust and the final runtime generation checkpoint', async () => {
    await teardown(h);
    h = await makeHarness({ trusted: false });
    await expect(h.fs.createDirectory!('blocked')).rejects.toMatchObject({
      kind: 'untrusted_workspace',
    });
    await teardown(h);
    let checks = 0;
    h = await makeHarness({
      generationGuard: {
        assertOpen() {
          if (++checks === 3)
            throw Object.assign(new Error('closed'), {
              code: 'workspace_generation_closed',
            });
        },
      },
    });
    await expect(h.fs.createDirectory!('blocked')).rejects.toMatchObject({
      code: 'workspace_generation_closed',
    });
    await expect(
      fsp.stat(path.join(h.workspace, 'blocked')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

// 【補足】mkdir（resolve 済みパスに対する低レベルのディレクトリ作成）のテスト群。createDirectory と違い、
// 既存ディレクトリならエラーにせず再利用し、recursive: true で親も作れる（mkdir -p 相当）。
// 作成の途中で対象や途中の親がシンボリックリンクにすり替えられても、外側に作らないことを確認する。
describe('WorkspaceFileSystem - mkdir', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => {
    await teardown(h);
  });

  it('creates a missing directory', async () => {
    const r = await h.fs.resolve('new-dir', 'write');
    await h.fs.mkdir(r);
    const st = await fsp.stat(path.join(h.workspace, 'new-dir'));
    expect(st.isDirectory()).toBe(true);
  });

  it('creates missing parents recursively', async () => {
    const r = await h.fs.resolve('a/b/c', 'write');
    await h.fs.mkdir(r, { recursive: true });
    for (const p of ['a', 'a/b', 'a/b/c']) {
      const st = await fsp.stat(path.join(h.workspace, p));
      expect(st.isDirectory()).toBe(true);
    }
  });

  it('reuses an existing directory without error', async () => {
    const target = path.join(h.workspace, 'existing');
    await fsp.mkdir(target);
    const r = await h.fs.resolve('existing', 'write');
    await expect(h.fs.mkdir(r)).resolves.toBeUndefined();
    const st = await fsp.stat(target);
    expect(st.isDirectory()).toBe(true);
  });

  it('rejects an existing non-directory at the target', async () => {
    await fsp.writeFile(path.join(h.workspace, 'file.txt'), 'x');
    const r = await h.fs.resolve('file.txt', 'write');
    const err = await h.fs.mkdir(r).catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('parse_error');
  });

  it('rejects a target that becomes a symlink before creation completes', async () => {
    // `resolve` already rejects symlink escapes at admission; this pins the
    // post-create `lstat` re-check that defends the create itself.
    // `resolve` は受付時点でシンボリックリンクによる脱出をすでに拒否している。このテストは、作成処理そのものを
    // 守る「作成後の `lstat` による再確認」を固定する。
    const realMkdir = fsp.mkdir;
    const target = path.join(h.workspace, 'race-dir');
    const spy = vi
      .spyOn(fsp, 'mkdir')
      .mockImplementation(
        async (
          input: Parameters<typeof fsp.mkdir>[0],
          options?: Parameters<typeof fsp.mkdir>[1],
        ) => {
          if (String(input) === target) {
            await fsp.rm(target, { recursive: true, force: true });
            await fsp.symlink(h.scratch, target, 'dir');
          }
          return realMkdir(input, options);
        },
      );
    try {
      const r = await h.fs.resolve('race-dir', 'write');
      const err = await h.fs.mkdir(r).catch((e: unknown) => e);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('symlink_escape');
      await expect(
        fsp.stat(path.join(h.scratch, 'race-dir')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects a parent swapped for a symlink mid-recursive-create', async () => {
    // The per-component `lstat` re-check cannot see an INTERMEDIATE ancestor
    // that becomes a symlink (it only refuses to follow the final component);
    // the parent re-check before the next `mkdir` is what closes that window.
    // パス要素ごとの `lstat` による再確認では、*途中の* 祖先がシンボリックリンクに変わったことは見えない
    // （最後の要素をたどらないことしか保証しない）。その隙を塞ぐのは、次の `mkdir` の前に行う親の再確認である。
    let checks = 0;
    let firstComponent = '';
    await teardown(h);
    h = await makeHarness({
      generationGuard: {
        assertOpen() {
          checks += 1;
          // The create loop's second iteration is about to mkdir `a/b`; the
          // just-created `a` has been swapped for a symlink out of the
          // workspace in the meantime.
          // 作成ループの 2 回目が `a/b` を mkdir しようとしている。その間に、作ったばかりの `a` が
          // ワークスペース外へのシンボリックリンクにすり替えられている。
          // 【補足】世代ガードの呼び出しタイミング（5 回目）をすり替えのフックとして流用している。
          if (checks === 5) {
            rmSync(firstComponent, { recursive: true, force: true });
            symlinkSync(h.scratch, firstComponent, 'dir');
          }
        },
      },
    });
    firstComponent = path.join(h.workspace, 'a');
    const r = await h.fs.resolve('a/b', 'write');
    const err = await h.fs
      .mkdir(r, { recursive: true })
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('symlink_escape');
    // Nothing was created through the symlink.
    // シンボリックリンク越しに何も作成されていないこと。
    await expect(fsp.stat(path.join(h.scratch, 'b'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('refuses the non-recursive create when a parent is missing', async () => {
    const r = await h.fs.resolve('a/b', 'write');
    const err = await h.fs.mkdir(r).catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('path_not_found');
  });

  it('records audit access on success', async () => {
    const r = await h.fs.resolve('audit-dir', 'write');
    await h.fs.mkdir(r);
    const access = h.events.find(
      (e) =>
        e.type === FS_ACCESS_EVENT_TYPE &&
        (e.data as { intent: string }).intent === 'write',
    );
    expect(access).toBeDefined();
    // Privacy mode hashes the path; only `QWEN_AUDIT_RAW_PATHS=1` exposes it.
    // プライバシーモードではパスはハッシュ化される。生のパスが出るのは `QWEN_AUDIT_RAW_PATHS=1` のときだけ。
    expect((access!.data as { pathHash: string }).pathHash).toMatch(
      /^[0-9a-f]{16}$/,
    );
    // `mkdir` must be distinguishable from a zero-byte file write.
    // `mkdir` は 0 バイトのファイル書き込みと区別できなければならない（そのため operation: 'mkdir' を付ける）。
    expect((access!.data as { operation?: string }).operation).toBe('mkdir');
  });
});

// 【補足】ファクトリーは作成時にワークスペースのパスを 1 回だけ正規化（realpath）する。シンボリックリンク
// （alias）で指定されたワークスペースでも、実体側のファイルを正しく読めることを確認する。
describe('WorkspaceFileSystem - factory', () => {
  it('canonicalizes the workspace once at factory build', async () => {
    const scratch = await fsp.mkdtemp(
      path.join(
        os.tmpdir(),
        `qwen-wfs-canon-${randomBytes(4).toString('hex')}-`,
      ),
    );
    try {
      const real = path.join(scratch, 'ws');
      await fsp.mkdir(real);
      const aliased = path.join(scratch, 'alias');
      await fsp.symlink(real, aliased, 'dir');
      const events: BridgeEvent[] = [];
      const factory = createWorkspaceFileSystemFactory({
        boundWorkspaces: [aliased],
        trusted: true,
        emit: (e) => events.push(e),
      });
      const fs = factory.forRequest({ route: 'TEST /op' });
      await fsp.writeFile(path.join(real, 'inside.txt'), 'i');
      const r = await fs.resolve('inside.txt', 'read');
      const out = await fs.readText(r);
      expect(out.content).toBe('i');
    } finally {
      await fsp.rm(scratch, { recursive: true, force: true });
    }
  });
});

// 【補足】deleteFile（ファイル 1 つの削除）のテスト群。テキスト・バイナリ・空ファイルを削除でき、
// 他のファイルに影響しないこと、不正なパス（'.'、'..'、ディレクトリ、末尾ドット、NUL 文字入り等）の拒否、
// 他の変更操作と同じパスロックを待つこと、親のすり替え・最終要素のリンク・未信頼・世代クローズの
// 各ケースで何も消さないことを確認する。
describe('WorkspaceFileSystem - deleteFile', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await teardown(h);
  });

  it.each(['text', 'binary', 'empty'])(
    'deletes only the requested %s file and audits the operation',
    async (kind) => {
      await fsp.mkdir(path.join(h.workspace, 'nested'));
      const target = path.join(h.workspace, 'nested', 'file.bin');
      await fsp.writeFile(
        target,
        kind === 'empty'
          ? Buffer.alloc(0)
          : kind === 'binary'
            ? Buffer.from([0, 255, 128])
            : 'text',
      );
      await fsp.writeFile(path.join(h.workspace, 'keep.txt'), 'keep');
      expect(await h.fs.deleteFile!('nested/file.bin')).toBe(target);
      expect(await fsp.stat(target).catch(() => null)).toBeNull();
      expect(
        await fsp.readFile(path.join(h.workspace, 'keep.txt'), 'utf8'),
      ).toBe('keep');
      expect(
        h.events.some(
          (event) =>
            event.type === FS_ACCESS_EVENT_TYPE &&
            (event.data as { intent: string }).intent === 'delete',
        ),
      ).toBe(true);
    },
  );

  it.each([
    ['.', 'parse_error', 400],
    ['..', 'parse_error', 400],
    ['', 'parse_error', 400],
    ['folder/', 'parse_error', 400],
    ['folder', 'parse_error', 400],
    ['a\0b.txt', 'parse_error', 400],
    ['file.', 'parse_error', 400],
    ['../outside.txt', 'path_outside_workspace', 400],
    ['missing.txt', 'path_not_found', 404],
  ] as const)(
    'refuses target %j with %s (%i)',
    async (target, kind, status) => {
      await fsp.mkdir(path.join(h.workspace, 'folder'));
      await fsp.writeFile(path.join(h.workspace, 'folder', 'keep.txt'), 'keep');
      await fsp.writeFile(path.join(h.scratch, 'outside.txt'), 'outside');
      await expect(h.fs.deleteFile!(target)).rejects.toMatchObject({
        kind,
        status,
      });
      expect(
        await fsp.readFile(
          path.join(h.workspace, 'folder', 'keep.txt'),
          'utf8',
        ),
      ).toBe('keep');
      expect(
        await fsp.readFile(path.join(h.scratch, 'outside.txt'), 'utf8'),
      ).toBe('outside');
    },
  );

  it('records ignore attribution and original size for deleted files', async () => {
    await teardown(h);
    h = await makeHarness({ ignore: new Ignore().add('*.log') });
    await fsp.writeFile(path.join(h.workspace, 'ignored.log'), 'audit');
    await h.fs.deleteFile!('ignored.log');
    expect(
      h.events.find((event) => event.type === FS_ACCESS_EVENT_TYPE)?.data,
    ).toMatchObject({
      intent: 'delete',
      matchedIgnore: 'file',
      sizeBytes: 5,
    });
  });

  // 【補足】削除は、書き込みなど他の変更操作と同じ「正規パスをキーにしたロック」（PathMutexRegistry）を待つ。
  // テスト側で先に同じキー（正規化済みの target）のロックを保持しておき、'./keep.txt' という別表記で削除を
  // 要求しても、ロックが解放されるまで unlink が呼ばれないことを確認する。vi.waitFor は条件が満たされるまで
  // 繰り返し評価して待つヘルパー（runExclusive が 2 回目＝削除側から呼ばれるのを待つ）。
  it('waits on the canonical path lock used by other mutations', async () => {
    await teardown(h);
    const pathLocks = new PathMutexRegistry();
    h = await makeHarness({ pathLocks });
    const target = path.join(h.workspace, 'keep.txt');
    await fsp.writeFile(target, 'keep');
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const lock = vi.spyOn(pathLocks, 'runExclusive');
    const held = pathLocks.runExclusive(target, () => hold);
    const unlink = vi.spyOn(fsp, 'unlink');
    const deletion = h.fs.deleteFile!('./keep.txt');
    try {
      await vi.waitFor(() => expect(lock).toHaveBeenCalledTimes(2));
      expect(lock).toHaveBeenLastCalledWith(target, expect.any(Function));
      expect(unlink).not.toHaveBeenCalled();
      expect(await fsp.readFile(target, 'utf8')).toBe('keep');
    } finally {
      release();
      await held;
      await deletion;
    }
    await expect(fsp.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】親ディレクトリが「ロック取得直後」または「メタ情報の読み込み時」に、ワークスペース外への
  // リンクにすり替えられるケース。どちらでも symlink_escape で拒否し、元のファイル（saved に退避された方）も
  // 外側のファイルも消さないことを確認する。ロック取得直後のケースでは、すり替え検出がメタ情報の読み込みより
  // 前に働く（対象の lstat まで進まない）ことも検証している。
  it.each(['lock acquisition', 'metadata read'])(
    'refuses a parent replaced after %s without deleting either file',
    async (phase) => {
      await teardown(h);
      const pathLocks = new PathMutexRegistry();
      h = await makeHarness({ pathLocks });
      const parent = path.join(h.workspace, 'nested');
      const saved = path.join(h.workspace, 'saved');
      const outside = path.join(h.scratch, 'outside');
      await fsp.mkdir(parent);
      await fsp.mkdir(outside);
      await fsp.writeFile(path.join(parent, 'keep.txt'), 'inside');
      await fsp.writeFile(path.join(outside, 'keep.txt'), 'outside');
      const swap = async () => {
        await fsp.rename(parent, saved);
        await fsp.symlink(outside, parent, 'dir');
      };
      const lstat = fsp.lstat;
      const metadata = vi.spyOn(fsp, 'lstat');
      if (phase === 'lock acquisition') {
        const runExclusive = pathLocks.runExclusive.bind(pathLocks);
        vi.spyOn(pathLocks, 'runExclusive').mockImplementation((key, fn) =>
          runExclusive(key, async () => {
            await swap();
            return fn();
          }),
        );
      } else {
        metadata.mockImplementation(async (...args) => {
          const stat = await lstat(...args);
          if (args[0] === path.join(parent, 'keep.txt')) await swap();
          return stat;
        });
      }
      await expect(h.fs.deleteFile!('nested/keep.txt')).rejects.toMatchObject({
        kind: 'symlink_escape',
      });
      if (phase === 'lock acquisition') {
        expect(metadata).not.toHaveBeenCalledWith(
          path.join(parent, 'keep.txt'),
        );
      }
      expect(await fsp.readFile(path.join(saved, 'keep.txt'), 'utf8')).toBe(
        'inside',
      );
      expect(await fsp.readFile(path.join(outside, 'keep.txt'), 'utf8')).toBe(
        'outside',
      );
    },
  );

  it('rejects final symlinks without removing either link or target', async () => {
    const target = path.join(h.workspace, 'target.txt');
    await fsp.writeFile(target, 'keep');
    await fsp.symlink(target, path.join(h.workspace, 'link'));
    await expect(h.fs.deleteFile!('link')).rejects.toMatchObject({
      kind: 'symlink_escape',
    });
    expect(
      (await fsp.lstat(path.join(h.workspace, 'link'))).isSymbolicLink(),
    ).toBe(true);
    expect(await fsp.readFile(target, 'utf8')).toBe('keep');
  });

  it('rejects a symlink parent escaping the workspace', async () => {
    const outside = path.join(h.scratch, 'outside');
    await fsp.mkdir(outside);
    await fsp.writeFile(path.join(outside, 'keep.txt'), 'keep');
    await fsp.symlink(outside, path.join(h.workspace, 'link'), 'dir');
    await expect(h.fs.deleteFile!('link/keep.txt')).rejects.toMatchObject({
      kind: 'symlink_escape',
    });
    expect(await fsp.readFile(path.join(outside, 'keep.txt'), 'utf8')).toBe(
      'keep',
    );
    expect(
      h.events.filter((event) => event.type === FS_DENIED_EVENT_TYPE),
    ).toHaveLength(1);
  });

  it('rejects untrusted workspaces before deletion', async () => {
    await teardown(h);
    h = await makeHarness({ trusted: false });
    const target = path.join(h.workspace, 'keep.txt');
    await fsp.writeFile(target, 'keep');
    await expect(h.fs.deleteFile!('keep.txt')).rejects.toMatchObject({
      kind: 'untrusted_workspace',
    });
    expect(await fsp.readFile(target, 'utf8')).toBe('keep');
  });

  // 【補足】メタ情報の検査（lstat）が終わった後で世代を閉じ、unlink の直前の再確認で中断されて
  // ファイルが残ることを確認する。
  it('rechecks generation after metadata work and before unlink', async () => {
    await teardown(h);
    let closed = false;
    const failure = Object.assign(new Error('generation closed'), {
      code: 'workspace_generation_closed',
    });
    h = await makeHarness({
      generationGuard: {
        assertOpen() {
          if (closed) throw failure;
        },
      },
    });
    const target = path.join(h.workspace, 'keep.txt');
    await fsp.writeFile(target, 'keep');
    const original = fsp.lstat;
    vi.spyOn(fsp, 'lstat').mockImplementation(async (...args) => {
      const stat = await original(...args);
      if (args[0] === target) closed = true;
      return stat;
    });
    await expect(h.fs.deleteFile!('keep.txt')).rejects.toBe(failure);
    expect(await fsp.readFile(target, 'utf8')).toBe('keep');
  });
});
