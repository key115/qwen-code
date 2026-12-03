/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addPromptUuidToBloom,
  buildPromptUuidBloom,
  createPromptUuidBloom,
  decodePromptUuidBloom,
  encodePromptUuidBloom,
  moveSessionPromptTimeSidecar,
  promptUuidBloomMayContain,
  readSessionPromptTimeSidecarAsync,
  removeSessionPromptTimeSidecar,
  sessionPromptTimeSidecarPath,
  writeSessionPromptTimeSidecar,
} from './session-prompt-time-sidecar.js';

// 【補足】このファイルの役割: session-prompt-time-sidecar.ts の単体テスト。
// 「プロンプト時刻サイドカー」`<sessionId>.prompt-time.json` は、セッションの最後のユーザープロンプト時刻
// （lastUserPromptAt）をキャッシュし、セッション一覧で巨大なトランスクリプト（JSONL）を毎回全走査しないためのもの。
// 書き込みは chatRecordingService.ts、読み取りは session-transcript-reader.ts が行う。
// キャッシュが現在のトランスクリプトに対して有効かを判定するため、ファイル識別情報（dev/ino）、スナップショット時のサイズ、
// 既出レコード UUID のブルームフィルタ（Bloom filter）なども保存する。
// このテストでは、往復（書き込み→読み込み）、ブルームフィルタの性質、不正ファイルの拒否、移動/削除を確認する。
describe('session-prompt-time-sidecar', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-time-sidecar-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 【補足】書き込んだ内容がそのまま読み戻せることを 2 パターンで確認する。
  // 1. Windows の inode は Number.MAX_SAFE_INTEGER（2^53-1）を超えることがあるため、その値でも拒否されないこと。
  // 2. lastUserPromptAt が null（まだユーザープロンプトがない）、anchorLeafUuid・ブルームフィルタ・managed フラグ
  //    といった任意フィールドが付いた場合も欠落なく往復できること。
  it('round-trips valid sidecars including null timestamps, managed flag, and >2^53 Windows inodes', async () => {
    const p1 = sessionPromptTimeSidecarPath(tmpDir, 'sess-1');
    const windowsIno = Number.MAX_SAFE_INTEGER + 1024;
    expect(
      writeSessionPromptTimeSidecar(p1, {
        fileIdentity: { dev: 12, ino: windowsIno },
        snapshotSize: 4096,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: '2026-06-01T11:59:00.000Z',
        leafUuid: 'leaf-1',
        firstRecordOwner: { sessionId: 'sess-1', cwd: '/repo' },
      }),
    ).toBe(true);
    expect(await readSessionPromptTimeSidecarAsync(p1)).toEqual({
      version: 1,
      fileIdentity: { dev: 12, ino: windowsIno },
      snapshotSize: 4096,
      lastUpdated: '2026-06-01T12:00:00.000Z',
      lastUserPromptAt: '2026-06-01T11:59:00.000Z',
      leafUuid: 'leaf-1',
      firstRecordOwner: { sessionId: 'sess-1', cwd: '/repo' },
    });

    const p2 = sessionPromptTimeSidecarPath(tmpDir, 'sess-2');
    const bloom = buildPromptUuidBloom(['u1', 'a1', 'u2'], 3);
    expect(bloom).toBeDefined();
    expect(
      writeSessionPromptTimeSidecar(p2, {
        fileIdentity: { dev: 1, ino: 2 },
        snapshotSize: 128,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'leaf-2',
        anchorLeafUuid: 'anchor-2',
        firstRecordOwner: { sessionId: 'sess-2', cwd: '/repo' },
        prefixUuidBloom: bloom,
        managed: true,
      }),
    ).toBe(true);
    expect(await readSessionPromptTimeSidecarAsync(p2)).toEqual({
      version: 1,
      fileIdentity: { dev: 1, ino: 2 },
      snapshotSize: 128,
      lastUpdated: '2026-06-01T12:00:00.000Z',
      lastUserPromptAt: null,
      leafUuid: 'leaf-2',
      anchorLeafUuid: 'anchor-2',
      firstRecordOwner: { sessionId: 'sess-2', cwd: '/repo' },
      prefixUuidBloom: bloom,
      managed: true,
    });
  });

  // 【補足】ブルームフィルタは「含まれていない」と答えたら確実に未出（偽陰性ゼロ）でなければならない。
  // 偽陰性があると、既出 UUID の重複を見逃してキャッシュを誤って使い続けてしまうため。
  // そこで登録した 500 件すべてが「含まれているかも」になることを確認し、未登録 500 件での誤検出（偽陽性）は
  // 20 件未満（約 4% 未満）に収まることを確認する。さらにサイズ上限（120,000 件で 128 KiB、それ以上は作らない）も検証する。
  it('builds a zero-false-negative prefix UUID Bloom filter and drops saturated or oversized filters', () => {
    const uuids = Array.from({ length: 500 }, (_, i) => `uuid-${i}`);
    const encoded = buildPromptUuidBloom(uuids, uuids.length);
    expect(encoded).toBeDefined();
    const decoded = decodePromptUuidBloom(encoded!);
    expect(decoded).toBeDefined();
    for (const uuid of uuids) {
      expect(promptUuidBloomMayContain(decoded!, uuid)).toBe(true);
    }
    let falsePositives = 0;
    for (let i = 0; i < 500; i += 1) {
      if (promptUuidBloomMayContain(decoded!, `unseen-${i}`)) {
        falsePositives += 1;
      }
    }
    expect(falsePositives).toBeLessThan(20);

    // Saturated filter (count > buffer.length) returns undefined from encode so
    // the next append triggers a lightweight scan and resizes.
    //
    // 日本語
    // 飽和したフィルタ（登録件数 count がバッファのバイト長を超えたもの）は encode が undefined を返す。
    // そうすることで次の追記時に軽量スキャンが走り、適切なサイズで作り直される。
    // 【補足】飽和したフィルタはほぼ全ビットが立ち「何でも含まれているかも」になり、役に立たないため保存しない。
    // 【補足】末尾の `!` は非 null アサーション（undefined ではないと開発者が保証する TS 構文）。
    const small = createPromptUuidBloom(10)!;
    for (let i = 0; i <= small.buffer.length; i += 1) {
      addPromptUuidToBloom(small, `sat-${i}`);
    }
    expect(encodePromptUuidBloom(small)).toBeUndefined();
    expect(createPromptUuidBloom(120_000)?.buffer.length).toBe(131_072);
    expect(createPromptUuidBloom(120_001)).toBeUndefined();
  });

  // 【補足】不正なサイドカーは例外ではなく undefined（＝キャッシュなし、全走査にフォールバック）として扱うこと、
  // および中断シグナル（AbortSignal）が既に中断済みなら読み込みが reject されることを確認する。
  it('rejects malformed, corrupt, or invalid-field sidecars and honors AbortSignal', async () => {
    const missing = sessionPromptTimeSidecarPath(tmpDir, 'missing');
    expect(await readSessionPromptTimeSidecarAsync(missing)).toBeUndefined();

    const controller = new AbortController();
    controller.abort(new DOMException('aborted', 'AbortError'));
    await expect(
      readSessionPromptTimeSidecarAsync(missing, { signal: controller.signal }),
    ).rejects.toThrow();

    // 【補足】読み込み時に拒否されるべき不正データの一覧（上から順に）:
    // 壊れた JSON / 未対応 version / dev が負数 / snapshotSize が 0 / lastUpdated が ISO 形式でない /
    // 存在しない日付（2 月 30 日）/ leafUuid が空 / anchorLeafUuid が空 / cwd が空 /
    // prefixSha256 が 16 進でない・長さ違い（66 桁）・大文字 /
    // ブルームフィルタのハッシュ数が上限（16）超過 / ビット長が 2 のべき乗でない（300 バイト）/
    // base64 の末尾に余計な文字（正規形でない）/ ハッシュ数 0。
    // キャッシュの検証に使う値が少しでも信用できなければ、誤った時刻を表示するより全走査する方が安全という設計。
    const badPayloads = [
      '{not json',
      JSON.stringify({ version: 2 }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: -1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 0,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: 'not-iso',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: '2026-02-30T12:00:00.000Z',
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: '',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        anchorLeafUuid: '',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '' },
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
        prefixSha256: 'z'.repeat(64),
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
        prefixSha256: 'a'.repeat(66),
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
        prefixSha256: 'A'.repeat(64),
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
        prefixUuidBloom: {
          bits: Buffer.alloc(256).toString('base64'),
          hashes: 17,
          count: 1,
        },
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
        prefixUuidBloom: {
          bits: Buffer.alloc(300).toString('base64'),
          hashes: 7,
          count: 1,
        },
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
        prefixUuidBloom: {
          bits: `${Buffer.alloc(256).toString('base64')}!`,
          hashes: 7,
          count: 1,
        },
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
        prefixUuidBloom: {
          bits: Buffer.alloc(256).toString('base64'),
          hashes: 0,
          count: 1,
        },
      }),
    ];
    for (const [index, payload] of badPayloads.entries()) {
      const p = sessionPromptTimeSidecarPath(tmpDir, `bad-${index}`);
      fs.writeFileSync(p, payload, 'utf8');
      expect(await readSessionPromptTimeSidecarAsync(p)).toBeUndefined();
    }

    // 【補足】書き込み側も同じ検証を行い、不正な値（snapshotSize: 0）は書かずに false を返す。
    expect(
      writeSessionPromptTimeSidecar(
        sessionPromptTimeSidecarPath(tmpDir, 'bad-write'),
        {
          fileIdentity: { dev: 1, ino: 1 },
          snapshotSize: 0,
          lastUpdated: '2026-06-01T12:00:00.000Z',
          lastUserPromptAt: null,
          leafUuid: 'u1',
          firstRecordOwner: { sessionId: 's', cwd: '/r' },
        },
      ),
    ).toBe(false);

    // I/O failure path (parent path is a regular file -> mkdirSync ENOTDIR) must return false, never throw.
    // 日本語: I/O 失敗（親パスが通常ファイルで mkdirSync が ENOTDIR になる）でも例外を投げず false を返さなければならない。
    // 【補足】サイドカーはあくまでキャッシュなので、書けなくてもセッション記録本体を止めてはいけない。
    const blockerFile = path.join(tmpDir, 'not-a-dir');
    fs.writeFileSync(blockerFile, 'x', 'utf8');
    expect(
      writeSessionPromptTimeSidecar(
        sessionPromptTimeSidecarPath(blockerFile, 'enotdir'),
        {
          fileIdentity: { dev: 1, ino: 1 },
          snapshotSize: 100,
          lastUpdated: '2026-06-01T12:00:00.000Z',
          lastUserPromptAt: '2026-06-01T11:00:00.000Z',
          leafUuid: 'u1',
          firstRecordOwner: { sessionId: 'enotdir', cwd: '/r' },
        },
      ),
    ).toBe(false);
  });

  // 【補足】セッションのアーカイブ時にサイドカーも移動し、削除時に消えることを確認する。
  it('moves and removes sidecars cleanly', () => {
    const archiveDir = path.join(tmpDir, 'archive');
    fs.mkdirSync(archiveDir, { recursive: true });
    const src = sessionPromptTimeSidecarPath(tmpDir, 'sess-move');
    const dst = sessionPromptTimeSidecarPath(archiveDir, 'sess-move');
    // Moving a missing sidecar is a no-op.
    // 日本語: 存在しないサイドカーの移動は何もしない（no-op）。例外も投げない。
    moveSessionPromptTimeSidecar(src, dst);
    expect(fs.existsSync(dst)).toBe(false);

    writeSessionPromptTimeSidecar(src, {
      fileIdentity: { dev: 1, ino: 2 },
      snapshotSize: 50,
      lastUpdated: '2026-06-01T12:00:00.000Z',
      lastUserPromptAt: '2026-06-01T11:00:00.000Z',
      leafUuid: 'u1',
      firstRecordOwner: { sessionId: 'sess-move', cwd: '/repo' },
    });
    moveSessionPromptTimeSidecar(src, dst);
    expect(fs.existsSync(src)).toBe(false);
    expect(fs.existsSync(dst)).toBe(true);

    removeSessionPromptTimeSidecar(dst);
    expect(fs.existsSync(dst)).toBe(false);
  });
});
