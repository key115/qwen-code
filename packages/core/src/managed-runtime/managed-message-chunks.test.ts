/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MANAGED_MESSAGE_CHUNKS_KIND,
  MANAGED_MESSAGE_INLINE_BYTES,
  MANAGED_MESSAGE_KIND,
  MANAGED_MESSAGE_PART_BYTES,
  MANAGED_MESSAGE_PART_KIND,
  managedMessageChunkParts,
  publishManagedMessageBody,
  readManagedMessageBody,
} from './managed-message-chunks.js';
import { HTTP_MANAGED_SESSION_STORE_CONTRACT } from './http-managed-session-store.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';

// 【補足】このファイルの役割: managed-message-chunks.ts の単体テスト。
// Managed セッションのメッセージ本文（モデルの回答など）を永続リソースとして保存する際、
// 64 KiB 以下なら 1 つのインラインリソース（'managed-message'）、超える場合は 60 KiB ごとの
// パート（'managed-message-part'）に分割し、それらを列挙するマニフェスト（'managed-message-chunks'）
// の参照を返す。publishManagedMessageBody() は managed-session-record-sink.ts や
// managed-session-message-projection.ts、managed-hook-activation.ts から呼ばれる。
// ここでは境界値・分割・復元・読み取り順序・欠損/不正マニフェスト時の失敗を検証する。

// 【補足】テスト用のインメモリ・リソースストア（本番の HTTP ストアの代替）。
// publish はバイト列をコピーして SHA-256 ダイジェスト付きの参照（ManagedSessionDurableRef）を返し、
// read は参照の kind / digest / byteLength が保存時と一致しなければ例外にする
// （= 本番の「ダイジェスト検証付き読み取り」を模倣する）。

class MemoryResourceStore {
  readonly resources = new Map<
    string,
    { kind: string; bytes: Buffer; ref: ManagedSessionDurableRef }
  >();

  async publish(
    kind: string,
    bytes: Buffer,
  ): Promise<ManagedSessionDurableRef> {
    const copy = Buffer.from(bytes);
    const ref: ManagedSessionDurableRef = {
      resourceId: randomUUID(),
      kind,
      schemaVersion: 1,
      byteLength: copy.byteLength,
      digest: createHash('sha256').update(copy).digest('hex'),
    };
    this.resources.set(ref.resourceId, { kind, bytes: copy, ref });
    return ref;
  }

  async read(ref: ManagedSessionDurableRef): Promise<Buffer> {
    const stored = this.resources.get(ref.resourceId);
    if (
      stored === undefined ||
      stored.ref.kind !== ref.kind ||
      stored.ref.digest !== ref.digest ||
      stored.ref.byteLength !== ref.byteLength
    ) {
      throw new Error('resource missing or conflicting');
    }
    return Buffer.from(stored.bytes);
  }
}

describe('managed message chunks', () => {
  // 【補足】インライン閾値が HTTP ストア契約の maxInlineResourceBytes と一致し、パートサイズがそれ以下であること。
  // ずれるとストア側がリソースを拒否するため、定数同士の整合を固定しておく。
  it('keeps the inline threshold aligned with the store contract', () => {
    expect(MANAGED_MESSAGE_INLINE_BYTES).toBe(
      HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes,
    );
    expect(MANAGED_MESSAGE_PART_BYTES).toBeLessThanOrEqual(
      HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes,
    );
  });
  // 【補足】小さい本文は分割されず、1 件の 'managed-message' リソースとして保存・復元されること。
  it('publishes a small body as one inline message resource', async () => {
    const store = new MemoryResourceStore();
    const body = Buffer.from(JSON.stringify({ text: 'short answer' }), 'utf8');
    const ref = await publishManagedMessageBody(store, body);
    expect(ref.kind).toBe(MANAGED_MESSAGE_KIND);
    expect(store.resources.size).toBe(1);
    const restored = await readManagedMessageBody((r) => store.read(r), ref);
    expect(restored.equals(body)).toBe(true);
  });

  // 【補足】大きい本文がマニフェスト + 複数パートに分割されることを検証する:
  // - パート数 = ceil(全バイト数 / 60 KiB)、各パートは 60 KiB 以下で kind は 'managed-message-part'
  // - managedMessageChunkParts() はマニフェストからパート参照を取り出し、通常メッセージでは空配列を返す
  // - readManagedMessageBody() で元のバイト列と完全一致に復元できる
  it('splits an oversized body into bounded parts behind a manifest', async () => {
    const store = new MemoryResourceStore();
    // Multi-byte characters straddle part boundaries; reassembly is by bytes.
    // マルチバイト文字がパート境界をまたぐが、再構成はバイト単位で行うので文字は壊れない。
    const body = Buffer.from(
      JSON.stringify({ text: '回答😀'.repeat(40_000) }),
      'utf8',
    );
    expect(body.byteLength).toBeGreaterThan(MANAGED_MESSAGE_PART_BYTES);

    const ref = await publishManagedMessageBody(store, body);
    expect(ref.kind).toBe(MANAGED_MESSAGE_CHUNKS_KIND);

    const manifest = store.resources.get(ref.resourceId)!;
    const parts = (
      JSON.parse(manifest.bytes.toString('utf8')) as {
        parts: ManagedSessionDurableRef[];
      }
    ).parts;
    expect(parts.length).toBe(
      Math.ceil(body.byteLength / MANAGED_MESSAGE_PART_BYTES),
    );
    for (const part of parts) {
      expect(part.kind).toBe(MANAGED_MESSAGE_PART_KIND);
      expect(part.byteLength).toBeLessThanOrEqual(MANAGED_MESSAGE_PART_BYTES);
    }
    expect(managedMessageChunkParts(ref.kind, manifest.bytes)).toEqual(parts);
    expect(managedMessageChunkParts(MANAGED_MESSAGE_KIND, body)).toEqual([]);

    const restored = await readManagedMessageBody((r) => store.read(r), ref);
    expect(restored.equals(body)).toBe(true);
  });

  // 【補足】インライン境界（65,536 バイト = 64 KiB）前後と大きなサイズで往復（round-trip）できること。
  // 64 KiB ちょうどまではインライン、1 バイトでも超えればチャンク形式になる。
  // `byteLength - 11` は JSON の '{"text":""}' の 11 バイト分を差し引いて目標サイズに合わせるため。
  it.each([65_535, 65_536, 65_537, 224 * 1024, 3 * 1024 * 1024])(
    'round-trips a %i-byte serialized record at the inline boundary',
    async (byteLength) => {
      const store = new MemoryResourceStore();
      const body = Buffer.from(
        JSON.stringify({ text: 'x'.repeat(byteLength - 11) }),
      );
      expect(body.byteLength).toBe(byteLength);
      const ref = await publishManagedMessageBody(store, body);
      expect(ref.kind).toBe(
        byteLength <= 65_536
          ? MANAGED_MESSAGE_KIND
          : MANAGED_MESSAGE_CHUNKS_KIND,
      );
      const restored = await readManagedMessageBody((r) => store.read(r), ref);
      expect(restored.equals(body)).toBe(true);
    },
  );

  // 【補足】読み取りが「同時に 1 件だけ」（single-flight）の reader でも成功すること。
  // ワークスペース復旧時の RPC は並行リクエストを受け付けないため、読み取りは Promise.all で
  // 並列化せず 1 件ずつ await する必要がある。busy フラグで並行呼び出しを検出し、
  // 読み取り順が「マニフェスト → パート 1 → パート 2 …」であることも確認する。
  it('reads parts in order through a single-flight reader', async () => {
    const store = new MemoryResourceStore();
    const body = Buffer.from(
      JSON.stringify({ text: '块'.repeat(50_000) }),
      'utf8',
    );
    const ref = await publishManagedMessageBody(store, body);
    const parts = managedMessageChunkParts(
      ref.kind,
      store.resources.get(ref.resourceId)!.bytes,
    );
    let busy = false;
    const seen: string[] = [];
    const read = async (part: ManagedSessionDurableRef) => {
      if (busy) throw new Error('concurrent_recovery_request');
      busy = true;
      try {
        await new Promise<void>((resolve) => setTimeout(resolve, 1));
        seen.push(part.resourceId);
        return await store.read(part);
      } finally {
        busy = false;
      }
    };
    const restored = await readManagedMessageBody(read, ref);
    expect(restored.equals(body)).toBe(true);
    expect(seen).toEqual([ref, ...parts].map((part) => part.resourceId));
  });

  // 【補足】パートが 1 つ欠けていたら、途中までの本文を返さず例外にすること（不完全なデータの黙認を防ぐ）。
  it('fails instead of returning a partial body when a part is missing', async () => {
    const store = new MemoryResourceStore();
    const ref = await publishManagedMessageBody(
      store,
      Buffer.alloc(224 * 1024),
    );
    const parts = managedMessageChunkParts(
      ref.kind,
      store.resources.get(ref.resourceId)!.bytes,
    );
    store.resources.delete(parts[1].resourceId);
    await expect(
      readManagedMessageBody((r) => store.read(r), ref),
    ).rejects.toThrow('resource missing or conflicting');
  });

  // 【補足】マニフェストが 'managed-message-part' 以外の種類のリソースを参照していたら拒否すること。
  it('refuses a manifest that does not reference message parts', async () => {
    const store = new MemoryResourceStore();
    const notAPart = await store.publish(
      MANAGED_MESSAGE_KIND,
      Buffer.from('{}', 'utf8'),
    );
    const manifest = await store.publish(
      MANAGED_MESSAGE_CHUNKS_KIND,
      Buffer.from(JSON.stringify({ parts: [notAPart] }), 'utf8'),
    );
    await expect(
      readManagedMessageBody((r) => store.read(r), manifest),
    ).rejects.toThrow(/must reference message parts/);
  });

  // 【補足】パートが空のマニフェストを拒否すること（空本文はチャンク形式では表現しない）。
  it('refuses a manifest without parts', async () => {
    const store = new MemoryResourceStore();
    const manifest = await store.publish(
      MANAGED_MESSAGE_CHUNKS_KIND,
      Buffer.from(JSON.stringify({ parts: [] }), 'utf8'),
    );
    await expect(
      readManagedMessageBody((r) => store.read(r), manifest),
    ).rejects.toThrow(/must carry parts/);
  });
});
