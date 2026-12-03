/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./workspace-memory.ts の mountWorkspaceMemoryRoutes() が登録する
// `qwen serve` デーモンの HTTP ルート GET / POST /workspace/memory（QWEN.md / AGENTS.md などの
// コンテキストファイル＝「メモリ」の取得と書き込み）を、supertest で実際に HTTP リクエストを送って検証する。
// - 実ファイルは一時ディレクトリに作成し、グローバル設定ディレクトリ（~/.qwen）は Storage.getGlobalQwenDir を
//   スパイして一時ディレクトリに差し替える（開発者の本物の ~/.qwen を汚さないため）。
// - SSE ブリッジ（WorkspaceEventBridge）はイベントを配列に記録するだけのスタブで代用する。
// - 主な観点: 読み込みの安全性（サイズ上限・UTF-8 検証・シンボリックリンクの範囲・読み込み中の変更検出）、
//   書き込みの入力検証とエラー応答、memory_changed イベントの配信。

import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import {
  AGENT_CONTEXT_FILENAME,
  DEFAULT_CONTEXT_FILENAME,
  Storage,
  setMemoryFilename,
} from '@qwen-code/qwen-code-core';
import { createMutationGate } from './auth.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';
import {
  InvalidClientIdError,
  type WorkspaceEventBridge,
} from './acp-session-bridge.js';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import { mountWorkspaceMemoryRoutes } from './workspace-memory.js';

// 【補足】ブリッジに配信されたイベント（id と v はブリッジ側で付与されるので除外した型）。
// Omit<T, K> は T から K のプロパティを除いた型を作る TypeScript のユーティリティ型。
type RecordedEvent = Omit<BridgeEvent, 'id' | 'v'>;

// 【補足】WorkspaceEventBridge のテスト用スタブ。publishWorkspaceEvent で受け取ったイベントを events に溜め、
// knownClientIds は opts.knownIds（接続中とみなすクライアント ID）を返す。
// 戻り値型の `A & { events: ... }` は交差型（intersection type）で、インターフェースに検査用フィールドを足している。
function buildBridgeStub(
  opts: {
    knownIds?: Iterable<string>;
  } = {},
): WorkspaceEventBridge & { events: RecordedEvent[] } {
  const events: RecordedEvent[] = [];
  const known = new Set<string>(opts.knownIds ?? []);
  return {
    events,
    publishWorkspaceEvent(event: RecordedEvent) {
      events.push(event);
    },
    knownClientIds() {
      return new Set(known);
    },
  };
}

// 【補足】テスト対象のルートだけを載せた Express アプリを組み立てる。本番では server.ts が注入する依存を簡易実装で渡す:
//   - mutate: 書き込み系ルートの認可ゲート。strictNoToken=true ならトークン未設定扱いで 401 token_required を返す。
//   - parseClientId: X-Qwen-Client-Id ヘッダーの検証（不正なら 400 を返し null、無ければ undefined）。
//   - safeBody: リクエスト本文から __proto__ / constructor / prototype を除いた安全なオブジェクトを作る
//     （プロトタイプ汚染（prototype pollution）対策）。
//   - collectStatus: 指定時は GET のファイル探索処理を差し替える（例外時の挙動のテスト用）。
function buildApp(opts: {
  bridge: WorkspaceEventBridge;
  boundWorkspace: string;
  strictNoToken?: boolean;
  collectStatus?: Parameters<
    typeof mountWorkspaceMemoryRoutes
  >[1]['collectStatus'];
}) {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  const mutate = createMutationGate({
    tokenConfigured: opts.strictNoToken !== true,
    requireAuth: false,
  });
  mountWorkspaceMemoryRoutes(app, {
    bridge: opts.bridge,
    boundWorkspace: opts.boundWorkspace,
    ...(opts.collectStatus ? { collectStatus: opts.collectStatus } : {}),
    mutate,
    parseClientId: (req, res) => {
      const raw = req.get('x-qwen-client-id');
      if (raw === undefined || raw === '') return undefined;
      if (raw.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(raw)) {
        res.status(400).json({
          error: '`X-Qwen-Client-Id` must be a non-empty token',
          code: 'invalid_client_id',
        });
        return null;
      }
      return raw;
    },
    safeBody: (req) => {
      const raw = req.body;
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        return Object.create(null) as Record<string, unknown>;
      }
      const out = Object.create(null) as Record<string, unknown>;
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
          continue;
        }
        out[k] = v;
      }
      return out;
    },
  });
  return app;
}

// 【補足】core のグローバル状態であるメモリファイル名一覧（QWEN.md / AGENTS.md）を既定値に戻す。
// 他のテストが setMemoryFilename で変更していても影響を受けないよう、各テストの前後で呼ぶ。
function resetContextFilenames(): void {
  setMemoryFilename([DEFAULT_CONTEXT_FILENAME, AGENT_CONTEXT_FILENAME]);
}

describe('workspace memory routes', () => {
  let tmp: string;
  let workspace: string;
  let globalDir: string;
  let getGlobalQwenDirSpy: MockInstance<typeof Storage.getGlobalQwenDir>;

  // 【補足】各テストごとに新しい一時ディレクトリ（workspace と global）を作り、Storage.getGlobalQwenDir を
  // vi.spyOn で差し替えて global を返させる。afterEach でスパイを元に戻し、一時ディレクトリを削除する。
  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-serve-memory-'));
    workspace = path.join(tmp, 'workspace');
    globalDir = path.join(tmp, 'global');
    await fs.mkdir(workspace, { recursive: true });
    getGlobalQwenDirSpy = vi
      .spyOn(Storage, 'getGlobalQwenDir')
      .mockReturnValue(globalDir);
    resetContextFilenames();
  });

  afterEach(async () => {
    resetContextFilenames();
    getGlobalQwenDirSpy.mockRestore();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  // 【補足】GET /workspace/memory: メモリファイルの一覧（パス・スコープ・バイト数）と、?content=true 時の本文取得。
  describe('GET /workspace/memory', () => {
    // 【補足】ワークスペースにもグローバルにもメモリファイルが無いとき、initialized=false の空の状態を返すことを確認。
    it('returns idle status when no QWEN.md or AGENTS.md exists anywhere', async () => {
      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app).get('/workspace/memory');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        v: 1,
        workspaceCwd: workspace,
        initialized: false,
        files: [],
        totalBytes: 0,
        fileCount: 0,
        ruleCount: 0,
      });
    });

    // 【補足】ワークスペースとグローバルの両方の QWEN.md を列挙し、件数・合計バイト数が正しいこと、
    // content=true を指定しない限り本文（content）を含めないことを確認する。
    it('reports workspace and global QWEN.md files with byte counts', async () => {
      const wsFile = path.join(workspace, 'QWEN.md');
      const wsContent = 'workspace memory\n';
      await fs.writeFile(wsFile, wsContent, 'utf8');

      await fs.mkdir(globalDir, { recursive: true });
      const globalFile = path.join(globalDir, 'QWEN.md');
      const globalContent = 'global memory\n';
      await fs.writeFile(globalFile, globalContent, 'utf8');

      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app).get('/workspace/memory');

      expect(res.status).toBe(200);
      expect(res.body.initialized).toBe(true);
      expect(res.body.fileCount).toBe(2);
      expect(res.body.ruleCount).toBe(0);
      expect(res.body.totalBytes).toBe(
        Buffer.byteLength(wsContent) + Buffer.byteLength(globalContent),
      );
      const paths = (res.body.files as Array<{ path: string }>).map(
        (f) => f.path,
      );
      expect(paths).toEqual(expect.arrayContaining([wsFile, globalFile]));
      for (const file of res.body.files as Array<Record<string, unknown>>) {
        expect(file).not.toHaveProperty('content');
      }
    });

    // 【補足】?content=true でグローバルファイルの本文がワイヤ形式（kind / path / scope / bytes / content）で返ることを確認。
    it('returns the global file text with content=true', async () => {
      await fs.mkdir(globalDir, { recursive: true });
      const globalFile = path.join(globalDir, 'QWEN.md');
      await fs.writeFile(globalFile, 'global memory\n', 'utf8');

      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app).get('/workspace/memory?content=true');

      expect(res.status).toBe(200);
      expect(res.body.files).toEqual([
        {
          kind: 'memory_file',
          path: globalFile,
          scope: 'global',
          bytes: Buffer.byteLength('global memory\n'),
          content: 'global memory\n',
        },
      ]);
    });

    // 【補足】1 MiB を超えるファイルは先頭 1 MiB だけを返し truncated=true を付けることを確認（応答サイズの上限）。
    it('marks content truncated past the 1 MB cap', async () => {
      const wsFile = path.join(workspace, 'QWEN.md');
      await fs.writeFile(wsFile, 'x'.repeat(1024 * 1024 + 5), 'utf8');

      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app).get('/workspace/memory?content=true');

      expect(res.status).toBe(200);
      const [file] = res.body.files as Array<{
        content: string;
        truncated?: boolean;
      }>;
      expect(file.truncated).toBe(true);
      expect(file.content).toHaveLength(1024 * 1024);
    });

    // 【補足】境界値: ちょうど 1 MiB のファイルは切り詰めずに全文を返し、truncated を付けないことを確認。
    it('returns complete BOM-free UTF-8 content at the 1 MB cap', async () => {
      const wsFile = path.join(workspace, 'QWEN.md');
      const content = 'a'.repeat(1024 * 1024);
      await fs.writeFile(wsFile, content);
      const app = buildApp({
        bridge: buildBridgeStub(),
        boundWorkspace: workspace,
      });

      const res = await request(app).get('/workspace/memory?content=true');

      expect(res.status).toBe(200);
      expect(res.body.files).toEqual([
        {
          kind: 'memory_file',
          path: wsFile,
          scope: 'workspace',
          bytes: content.length,
          content,
        },
      ]);
    });

    // 【補足】QWEN.md がルート（ワークスペースまたはグローバルディレクトリ）の外を指すシンボリックリンクの場合、
    // メタデータ（パス・バイト数）は返すが本文は返さず、errors 配列にエラーを積むことを確認する。
    // ルート外の任意ファイルをメモリ経由で読み出させない（パストラバーサル対策）ため。
    // `as const` は配列をリテラル型の読み取り専用タプルにし、scope を 'workspace' | 'global' 型として扱わせる。
    it.each(['workspace', 'global'] as const)(
      'refuses content outside the %s root while retaining metadata',
      async (scope) => {
        const root = scope === 'workspace' ? workspace : globalDir;
        await fs.mkdir(root, { recursive: true });
        const outside = path.join(tmp, 'outside.md');
        await fs.writeFile(outside, 'outside memory\n');
        const memoryFile = path.join(root, 'QWEN.md');
        await fs.symlink(outside, memoryFile);

        const app = buildApp({
          bridge: buildBridgeStub(),
          boundWorkspace: workspace,
        });
        const res = await request(app).get('/workspace/memory?content=true');

        expect(res.status).toBe(200);
        expect(res.body.files).toEqual([
          { kind: 'memory_file', path: memoryFile, scope, bytes: 15 },
        ]);
        expect(res.body.errors).toEqual([
          expect.objectContaining({
            kind: 'memory_file',
            status: 'error',
            error: expect.any(String),
            hint: memoryFile,
          }),
        ]);
      },
    );

    // 【補足】逆に、リンク先がルート内に留まるシンボリックリンクなら通常どおり本文を返し、errors が無いことを確認。
    it.each(['workspace', 'global'] as const)(
      'reads a symlink whose target stays within the %s root',
      async (scope) => {
        const root = scope === 'workspace' ? workspace : globalDir;
        await fs.mkdir(root, { recursive: true });
        const target = path.join(root, 'notes.md');
        await fs.writeFile(target, 'linked memory\n');
        const memoryFile = path.join(root, 'QWEN.md');
        await fs.symlink(target, memoryFile);

        const app = buildApp({
          bridge: buildBridgeStub(),
          boundWorkspace: workspace,
        });
        const res = await request(app).get('/workspace/memory?content=true');

        expect(res.status).toBe(200);
        expect(res.body.files).toEqual([
          {
            kind: 'memory_file',
            path: memoryFile,
            scope,
            bytes: 14,
            content: 'linked memory\n',
          },
        ]);
        expect(res.body.errors).toBeUndefined();
      },
    );

    // 【補足】8 MiB のファイルでも、fs.readFile で全体を読まず、上限 + 1 バイト（切り詰め判定用）だけを
    // ファイルハンドルから読むことを確認する。handle.read を 1 回 64 KiB までしか読まないようにモックし、
    // 「短い読み込み（short read）」が起きても繰り返し読んで上限分を満たす実装であることも検証している。
    it('bounds large-file reads and completes short descriptor reads', async () => {
      const cap = 1024 * 1024;
      const wsFile = path.join(workspace, 'QWEN.md');
      await fs.writeFile(wsFile, 'x'.repeat(8 * cap));
      const handle = await fs.open(wsFile, 'r');
      const read = handle.read.bind(handle);
      const readSpy = vi
        .spyOn(handle, 'read')
        .mockImplementation((async (
          buffer: Buffer,
          offset: number,
          length: number,
          position: number,
        ) =>
          read(
            buffer,
            offset,
            Math.min(length, 64 * 1024),
            position,
          )) as typeof handle.read);
      const openSpy = vi.spyOn(fs, 'open').mockResolvedValue(handle);
      const readFileSpy = vi.spyOn(fs, 'readFile');
      try {
        const app = buildApp({
          bridge: buildBridgeStub(),
          boundWorkspace: workspace,
        });
        const res = await request(app).get('/workspace/memory?content=true');

        expect(res.status).toBe(200);
        expect(res.body.files[0]).toMatchObject({
          bytes: 8 * cap,
          content: 'x'.repeat(cap),
          truncated: true,
        });
        expect(readFileSpy).not.toHaveBeenCalled();
        expect(readSpy).toHaveBeenCalledWith(
          expect.objectContaining({ byteLength: cap + 1 }),
          0,
          cap + 1,
          0,
        );
        expect(readSpy.mock.calls.length).toBeGreaterThan(1);
      } finally {
        readFileSpy.mockRestore();
        openSpy.mockRestore();
        readSpy.mockRestore();
        await handle.close();
      }
    });

    // 【補足】1 MiB の上限位置がマルチバイト文字（「中」は UTF-8 で 3 バイト）の途中にかかる場合、
    // 壊れた文字を含めず、完全な文字だけの先頭部分を返すことを確認する。
    it('returns a complete UTF-8 prefix when the cap splits a character', async () => {
      const prefix = 'x'.repeat(1024 * 1024 - 1);
      const wsFile = path.join(workspace, 'QWEN.md');
      await fs.writeFile(wsFile, `${prefix}中\n`);
      const app = buildApp({
        bridge: buildBridgeStub(),
        boundWorkspace: workspace,
      });
      const res = await request(app).get('/workspace/memory?content=true');

      expect(res.status).toBe(200);
      expect(res.body.files[0]).toMatchObject({
        content: prefix,
        truncated: true,
      });
    });

    // 【補足】UTF-16（BOM 付き）など UTF-8 として不正なファイルは本文を省略し truncated=true とすることを確認する。
    it('omits content for a memory file that is not valid UTF-8', async () => {
      await fs.mkdir(globalDir, { recursive: true });
      const globalFile = path.join(globalDir, 'QWEN.md');
      // What PowerShell `>` redirection writes. Serving it as lossy text
      // would still look complete to the panel, whose `mode=replace` save
      // then rewrites the real bytes with no backup.
      //
      // 日本語
      // これは PowerShell の `>` リダイレクトが書き出す形式（UTF-16LE + BOM）。これを情報が欠落した（lossy）
      // テキストとして返すと、パネル側には完全な内容に見えてしまい、`mode=replace` で保存した際に
      // 実際のバイト列をバックアップなしで上書きしてしまう。
      await fs.writeFile(
        globalFile,
        Buffer.concat([
          Buffer.from([0xff, 0xfe]),
          Buffer.from('# Memory 中文\n', 'utf16le'),
        ]),
      );

      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app).get('/workspace/memory?content=true');

      expect(res.status).toBe(200);
      const [file] = res.body.files as Array<Record<string, unknown>>;
      expect(file['path']).toBe(globalFile);
      expect(file['truncated']).toBe(true);
      expect(file).not.toHaveProperty('content');
    });

    // 【補足】UTF-8 BOM・UTF-16 BOM・不正な UTF-8 の 3 種類 × 小さいファイル（32 バイト）と上限ちょうど（1 MiB）の
    // 計 6 ケースで、本文を返さず truncated=true（クライアントに読み取り専用として扱わせる）とし、
    // かつ GET によってファイルが一切変更されないことを確認する。
    // flatMap で組み合わせ（直積）を作り、テスト名の $encoding / $bytes はオブジェクトのプロパティで置換される。
    it.each(
      [
        { encoding: 'UTF-8 BOM', prefix: [0xef, 0xbb, 0xbf] },
        { encoding: 'UTF-16 BOM', prefix: [0xff, 0xfe] },
        { encoding: 'invalid UTF-8', prefix: [0x80] },
      ].flatMap((fixture) =>
        [32, 1024 * 1024].map((bytes) => ({ ...fixture, bytes })),
      ),
    )(
      'marks withheld $encoding workspace content read-only at $bytes bytes',
      async ({ prefix, bytes }) => {
        const wsFile = path.join(workspace, 'QWEN.md');
        const original = Buffer.alloc(bytes, 0x61);
        original.set(prefix);
        await fs.writeFile(wsFile, original);
        const app = buildApp({
          bridge: buildBridgeStub(),
          boundWorkspace: workspace,
        });

        const res = await request(app).get('/workspace/memory?content=true');

        expect(res.status).toBe(200);
        expect(res.body.files).toEqual([
          {
            kind: 'memory_file',
            path: wsFile,
            scope: 'workspace',
            bytes,
            truncated: true,
          },
        ]);
        expect(await fs.readFile(wsFile)).toEqual(original);
      },
    );

    it('flags a torn read (size changed between stat and open) as truncated', async () => {
      // Memory writes are truncate-then-write; a read landing inside that
      // window captures a prefix. The entry must not report that prefix
      // as the file's full text.
      //
      // 日本語
      // メモリの書き込みは「切り詰めてから書く（truncate-then-write）」ため、その隙間に読み込みが入ると
      // ファイルの先頭部分しか取得できない。その先頭部分をファイル全文として報告してはならない。
      // 【補足】fs.open をスパイし、stat の後・open の直前にファイルを 40 バイトへ切り詰めて「破れた読み込み
      // （torn read）」を再現する。結果は truncated=true かつ content なしになるべき。
      const wsFile = path.join(workspace, 'QWEN.md');
      await fs.writeFile(wsFile, 'x'.repeat(100), 'utf8');
      const resolved = await fs.realpath(wsFile);
      const realOpen = fs.open;
      const openSpy = vi.spyOn(fs, 'open').mockImplementation((async (
        target: Parameters<typeof fs.open>[0],
        ...rest: unknown[]
      ) => {
        if (String(target) === resolved) await fs.truncate(wsFile, 40);
        return Reflect.apply(realOpen, fs, [target, ...rest]);
      }) as typeof fs.open);
      try {
        const bridge = buildBridgeStub();
        const app = buildApp({ bridge, boundWorkspace: workspace });
        const res = await request(app).get('/workspace/memory?content=true');

        expect(res.status).toBe(200);
        const [file] = res.body.files as Array<{
          content?: string;
          truncated?: boolean;
        }>;
        expect(file.truncated).toBe(true);
        expect(file.content).toBeUndefined();
      } finally {
        openSpy.mockRestore();
      }
    });

    // 【補足】読み込み中に同じサイズの別内容へ書き換えられた（mtime も変化）場合も、サイズだけでは検出できないため
    // 読み込み前後の stat 比較などで検出し、完全な本文として返さない（truncated=true・content なし）ことを確認する。
    it('does not certify a same-size rewrite during the read as complete', async () => {
      const wsFile = path.join(workspace, 'QWEN.md');
      await fs.writeFile(wsFile, 'x'.repeat(100));
      const handle = await fs.open(wsFile, 'r');
      const read = handle.read.bind(handle);
      const readSpy = vi.spyOn(handle, 'read').mockImplementation((async (
        ...args: unknown[]
      ) => {
        const result = await Reflect.apply(read, handle, args);
        await fs.writeFile(wsFile, 'y'.repeat(100));
        await fs.utimes(wsFile, new Date(), new Date(Date.now() + 2000));
        return result;
      }) as typeof handle.read);
      const openSpy = vi.spyOn(fs, 'open').mockResolvedValue(handle);
      try {
        const app = buildApp({
          bridge: buildBridgeStub(),
          boundWorkspace: workspace,
        });
        const res = await request(app).get('/workspace/memory?content=true');

        expect(res.status).toBe(200);
        expect(res.body.files[0]).toMatchObject({ truncated: true });
        expect(res.body.files[0]).not.toHaveProperty('content');
      } finally {
        openSpy.mockRestore();
        readSpy.mockRestore();
        await handle.close();
      }
    });
  });

  // 【補足】POST /workspace/memory: scope（workspace / global）と mode（append / replace）を指定した書き込み。
  describe('POST /workspace/memory', () => {
    // 【補足】append でワークスペースの QWEN.md に追記され、SSE 用の memory_changed イベントが 1 件、
    // scope / mode / filePath 付きで配信されることを確認する。
    it('appends to workspace QWEN.md and emits memory_changed', async () => {
      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app)
        .post('/workspace/memory')
        .send({ scope: 'workspace', mode: 'append', content: '- entry one' });

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.mode).toBe('append');
      expect(res.body.filePath).toBe(path.join(workspace, 'QWEN.md'));

      const written = await fs.readFile(
        path.join(workspace, 'QWEN.md'),
        'utf8',
      );
      expect(written).toContain('- entry one');

      const events = (bridge as unknown as { events: RecordedEvent[] }).events;
      expect(events).toHaveLength(1);
      expect(events[0]?.type).toBe('memory_changed');
      const data = events[0]?.data as Record<string, unknown>;
      expect(data['scope']).toBe('workspace');
      expect(data['mode']).toBe('append');
      expect(data['filePath']).toBe(path.join(workspace, 'QWEN.md'));
    });

    // 【補足】mode=replace では既存内容が完全に置き換わることを確認。
    it('replaces workspace QWEN.md when mode=replace', async () => {
      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const filePath = path.join(workspace, 'QWEN.md');
      await fs.writeFile(filePath, 'old\n', 'utf8');

      const res = await request(app)
        .post('/workspace/memory')
        .send({ scope: 'workspace', mode: 'replace', content: 'new\n' });

      expect(res.status).toBe(200);
      const written = await fs.readFile(filePath, 'utf8');
      expect(written).toBe('new\n');
    });

    // 【補足】scope=global ではグローバル設定ディレクトリ（テストでは差し替えた globalDir）の QWEN.md に書くことを確認。
    it('writes to the global ~/.qwen directory when scope=global', async () => {
      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app)
        .post('/workspace/memory')
        .send({ scope: 'global', mode: 'append', content: '- global note' });

      expect(res.status).toBe(200);
      expect(res.body.filePath).toBe(path.join(globalDir, 'QWEN.md'));
      const written = await fs.readFile(
        path.join(globalDir, 'QWEN.md'),
        'utf8',
      );
      expect(written).toContain('- global note');
    });

    // 【補足】以下 4 件は入力検証: 未知の scope / 未知の mode / 文字列でない content / 1 MiB 超の content を
    // それぞれ専用のエラーコード付き 400 で拒否することを確認する。
    it('rejects 400 invalid_scope on unknown scope value', async () => {
      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app)
        .post('/workspace/memory')
        .send({ scope: 'all', content: 'x' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_scope');
    });

    it('rejects 400 invalid_mode on unknown mode value', async () => {
      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app)
        .post('/workspace/memory')
        .send({ scope: 'workspace', mode: 'merge', content: 'x' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_mode');
    });

    it('rejects 400 invalid_content for non-string content', async () => {
      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app)
        .post('/workspace/memory')
        .send({ scope: 'workspace', content: 123 });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_content');
    });

    it('rejects 400 content_too_large above the 1 MB limit', async () => {
      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const big = 'x'.repeat(1024 * 1024 + 1);
      const res = await request(app)
        .post('/workspace/memory')
        .send({ scope: 'workspace', content: big });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('content_too_large');
    });

    // 【補足】注入された認可ゲート（mutate）がトークン未設定で「安全側に閉じる（fail closed）」場合、
    // ルートが 401 token_required を返し書き込みを行わないことを確認する。
    it('returns token_required when the injected strict gate fails closed', async () => {
      const bridge = buildBridgeStub();
      const app = buildApp({
        bridge,
        boundWorkspace: workspace,
        strictNoToken: true,
      });
      const res = await request(app)
        .post('/workspace/memory')
        .send({ scope: 'workspace', content: '- x' });
      expect(res.status).toBe(401);
      expect(res.body.code).toBe('token_required');
    });

    // 【補足】X-Qwen-Client-Id が形式上は正しくても、ブリッジに接続中として登録されていない ID なら 400 で拒否する。
    // 他クライアントになりすまして originatorClientId を偽装されないようにするため。
    it('rejects 400 invalid_client_id when X-Qwen-Client-Id is unknown', async () => {
      const bridge = buildBridgeStub({ knownIds: ['client_known'] });
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app)
        .post('/workspace/memory')
        .set('X-Qwen-Client-Id', 'client_unknown')
        .send({ scope: 'workspace', content: '- x' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_client_id');
    });

    // 【補足】空白のみの append は実質的な変更なし（changed=false）として扱い、イベントを配信しないことを確認。
    it('suppresses memory_changed event when append content is whitespace only', async () => {
      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app)
        .post('/workspace/memory')
        .send({ scope: 'workspace', mode: 'append', content: '\n\n  \n' });
      expect(res.status).toBe(200);
      expect(res.body.changed).toBe(false);
      const events = (bridge as unknown as { events: RecordedEvent[] }).events;
      expect(events).toHaveLength(0);
    });

    // 【補足】既存ファイルが 16 MiB の上限を超えている場合、追記を 413 で拒否し、bytes / limit を返すことを確認する。
    it('returns 413 memory_file_too_large when existing QWEN.md exceeds the 16 MB cap', async () => {
      // Write a 17 MB existing QWEN.md, then attempt append. The
      // helper's pre-read `fs.stat` must refuse with the typed
      // error → the route maps it to 413.
      //
      // 日本語
      // 既存の QWEN.md を 17 MB で作成してから追記を試みる。ヘルパー（core の writeWorkspaceContextFile）が
      // 読み込み前の `fs.stat` で専用の型付きエラー（WorkspaceMemoryFileTooLargeError）を投げて拒否し、
      // ルートがそれを 413 に変換しなければならない。
      const filePath = path.join(workspace, 'QWEN.md');
      // 17 MB of `x` characters. Bypass the helper's mutex / cap by
      // writing directly via fs (simulating an externally-grown file
      // outside the daemon's control).
      //
      // 日本語
      // `x` を 17 MB 分。ヘルパーの排他制御（mutex）やサイズ上限を迂回するため fs で直接書き込む
      // （デーモンの管理外で外部から肥大化したファイルを模擬する）。
      const big = 'x'.repeat(17 * 1024 * 1024);
      await fs.writeFile(filePath, big, 'utf8');

      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app)
        .post('/workspace/memory')
        .send({ scope: 'workspace', mode: 'append', content: '- entry' });

      expect(res.status).toBe(413);
      expect(res.body.code).toBe('memory_file_too_large');
      expect(res.body.scope).toBe('workspace');
      expect(res.body.mode).toBe('append');
      expect(res.body.bytes).toBe(17 * 1024 * 1024);
      expect(res.body.limit).toBe(16 * 1024 * 1024);
      // Default response: no filePath, no path-embedding error message.
      // 既定の応答: filePath を含めず、パスを埋め込んだエラーメッセージも返さない（ローカルパスの漏えい防止）。
      expect(res.body.filePath).toBeUndefined();
      expect(res.body.error).not.toContain(filePath);
    });

    // 【補足】書き込み失敗時（500 file_error）の応答に、既定ではエラー詳細やファイルパスを含めず、
    // QWEN_SERVE_DEBUG=1 のときだけ errorMessage を含めることを確認する（情報漏えい防止とデバッグ性の両立）。
    // Where permission bits do not bind (Windows ignores them; root
    // holding CAP_DAC_OVERRIDE bypasses them) the directory stays
    // writable, the POST succeeds with 200, and the EACCES path this test
    // exercises is unreachable. The route logic itself is
    // platform-agnostic; the Ubuntu + macOS runs cover it.
    //
    // 日本語
    // パーミッションビットが効かない環境（Windows は無視する。CAP_DAC_OVERRIDE を持つ root はそれを迂回する）では
    // ディレクトリが書き込み可能なままになり、POST は 200 で成功してしまうため、このテストが通す EACCES の経路には
    // 到達できない。ルートの処理自体はプラットフォーム非依存であり、Ubuntu と macOS での実行で検証される。
    // 【補足】it.skipIf(条件) は条件が true のときテストをスキップする vitest の API。
    it.skipIf(!arePermissionBitsEnforced())(
      'omits errorMessage + filePath in 500/413 responses unless QWEN_SERVE_DEBUG is on',
      async () => {
        // Default: production response carries no `errorMessage` or
        // `filePath` fields — operators read the daemon stderr log
        // for the path. Setting QWEN_SERVE_DEBUG=1 enables both.
        //
        // 日本語
        // 既定（本番）の応答には `errorMessage` も `filePath` も含めない。運用者はパスをデーモンの
        // 標準エラー（stderr）ログで確認する。QWEN_SERVE_DEBUG=1 を設定すると両方が含まれる。
        const bridge = buildBridgeStub();
        const app = buildApp({ bridge, boundWorkspace: workspace });

        // Force a 500 by making the workspace QWEN.md unwritable. We
        // chmod the WORKSPACE directory (not the file) so `mkdir` and
        // `writeFile` will fail with EACCES.
        //
        // 日本語
        // ワークスペースの QWEN.md を書き込み不可にして 500 を強制する。ファイルではなくワークスペースの
        // ディレクトリを chmod するので、`mkdir` と `writeFile` が EACCES（権限エラー）で失敗する。
        // 【補足】finally で元のモードと環境変数を必ず復元し、後続テストや一時ディレクトリ削除に影響させない。
        const before = await fs.stat(workspace);
        await fs.chmod(workspace, 0o555);
        const prevDebug = process.env['QWEN_SERVE_DEBUG'];
        try {
          delete process.env['QWEN_SERVE_DEBUG'];
          const res = await request(app).post('/workspace/memory').send({
            scope: 'workspace',
            mode: 'append',
            content: '- entry',
          });
          expect(res.status).toBe(500);
          expect(res.body.code).toBe('file_error');
          expect(res.body.scope).toBe('workspace');
          expect(res.body.mode).toBe('append');
          // Default response: no errorMessage, no filePath.
          // 既定の応答: errorMessage も filePath も含まない。
          expect(res.body.errorMessage).toBeUndefined();
          expect(res.body.filePath).toBeUndefined();

          // Toggle debug back on; the same payload now carries the
          // detail.
          // デバッグを有効に切り替えると、同じリクエストの応答に詳細が含まれるようになる。
          process.env['QWEN_SERVE_DEBUG'] = '1';
          const debugRes = await request(app).post('/workspace/memory').send({
            scope: 'workspace',
            mode: 'append',
            content: '- entry',
          });
          expect(debugRes.status).toBe(500);
          expect(typeof debugRes.body.errorMessage).toBe('string');
        } finally {
          if (prevDebug === undefined) delete process.env['QWEN_SERVE_DEBUG'];
          else process.env['QWEN_SERVE_DEBUG'] = prevDebug;
          await fs.chmod(workspace, before.mode);
        }
      },
    );

    // 【補足】GET のファイル探索（collectStatus）が予期せぬ例外を投げた場合、500 memory_discovery_failed に
    // 変換して返す（Express のデフォルトエラーハンドラーにスタックトレースを出させない）ことを確認する。
    it('returns 500 memory_discovery_failed when GET helper throws unexpectedly', async () => {
      const bridge = buildBridgeStub();
      const app = buildApp({
        bridge,
        boundWorkspace: workspace,
        collectStatus: async () => {
          throw new Error('boom');
        },
      });
      const res = await request(app).get('/workspace/memory');
      expect(res.status).toBe(500);
      expect(res.body.code).toBe('memory_discovery_failed');
    });

    // 【補足】既知のクライアント ID を付けて書き込むと、memory_changed イベントに originatorClientId が付与されることを確認。
    // 送信元クライアントは自分が起こした変更の通知を識別して二重反映を避けられる。
    it('stamps originatorClientId on the memory_changed event for known clients', async () => {
      const bridge = buildBridgeStub({ knownIds: ['client_a'] });
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app)
        .post('/workspace/memory')
        .set('X-Qwen-Client-Id', 'client_a')
        .send({ scope: 'workspace', mode: 'append', content: '- x' });
      expect(res.status).toBe(200);
      const events = (bridge as unknown as { events: RecordedEvent[] }).events;
      expect(events[0]?.originatorClientId).toBe('client_a');
    });

    // Reference InvalidClientIdError in case future refactors rename
    // it — keeps the import non-tree-shakeable surface a real symbol.
    // 日本語: 将来のリファクタリングで InvalidClientIdError が改名された場合に備えて参照しておく。
    // import が実在するシンボルを指し続け、未使用として除去（tree-shake）されないようにするため。
    it('exposes InvalidClientIdError from the bridge module', () => {
      expect(typeof InvalidClientIdError).toBe('function');
    });
  });
});
