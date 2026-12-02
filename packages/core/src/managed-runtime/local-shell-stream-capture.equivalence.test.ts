/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type { ManagedSessionDurableRef } from './managed-session-records.js';
import {
  parseToolResultManifestBytes,
  type ToolResultManifest,
} from './managed-tool-result.js';
import { ResourceToolResultSegmentStore } from './resource-tool-result-store.js';
import {
  LocalShellStreamCapture,
  type LocalShellStreamCaptureOptions,
} from './local-shell-stream-capture.js';
import {
  BACKGROUND_SEGMENT_BYTES,
  BACKGROUND_SEGMENTS_PER_PAGE,
} from './managed-delivery-entry.js';

// Phase 3b characterization (design §10 "Capture equivalence"): the
// worker-owned background capture runs the shipped delivery geometry (128 KiB
// segments, 256 per page, a revision per segment) where the Harness foreground
// capture uses 1 MiB and 512. The granularity differs, but the content must
// not: the same input bytes produce the same per-stream running digest and the
// same reconstructable output, and the same final execution status. This pins
// that the move into the worker changes no observable Artifact content.
//
// 日本語
// フェーズ 3b の特性テスト（設計書 §10「Capture equivalence（キャプチャの等価性）」）: ワーカー所有の
// バックグラウンドキャプチャは、出荷済みの配信用ジオメトリ（128 KiB セグメント、1 ページ 256 個、
// セグメントごとに 1 改訂）で動き、ハーネスのフォアグラウンドキャプチャは 1 MiB・512 個を使う。
// 粒度は違っても内容は同じでなければならない: 同じ入力バイト列からは、ストリームごとの累積ダイジェストも、
// 再構成できる出力も、最終的な実行ステータスも同じになる。これにより、キャプチャをワーカーへ移しても
// 観測できる成果物（Artifact）の内容が何も変わらないことを固定する。
//
// 【補足】このファイルの役割: local-shell-stream-capture.ts の LocalShellStreamCapture を、既定設定
// （ハーネス用）と managed-delivery-entry.ts の BACKGROUND_SEGMENT_BYTES / BACKGROUND_SEGMENTS_PER_PAGE
// （ワーカー用、packages/cli/src/serve/managed-background-delivery.ts で使用）の 2 通りで動かし、
// 出力内容が等価であることを比較する。資源ストアはメモリ上の簡易実装を使う。

// 【補足】キャプチャの期待 ID（マニフェストに埋め込まれ、readRange で照合される）。
const IDENTITY = {
  tenantId: 'tenant-1',
  sessionId: '550e8400-e29b-41d4-a716-446655440000',
  turnId: 'turn-1',
  executionCallId: 'call-1',
  callId: 'binding-1',
  invocationDigest: 'd'.repeat(64),
  bindingGeneration: '1',
  captureId: 'capture-equivalence',
  revision: 1,
} as const;

// 【補足】メモリ上の耐久リソースストア（DurableToolResultResourceStore 相当）の簡易実装。
// 同じ resourceId に異なる内容を公開しようとしたら衝突エラーにし、同一内容の再公開は許す（冪等）。
// 読み書きとも Buffer をコピーして、呼び出し側の変更が保存内容に影響しないようにしている。
function memoryResources() {
  const bytes = new Map<string, Buffer>();
  return {
    bytes,
    async publish(kind: string, body: Buffer, resourceId = randomUUID()) {
      const ref: ManagedSessionDurableRef = {
        resourceId,
        kind,
        schemaVersion: 1,
        byteLength: body.byteLength,
        digest: createHash('sha256').update(body).digest('hex'),
      };
      const prior = bytes.get(resourceId);
      if (prior && !prior.equals(body)) {
        throw new Error('resource identity conflicts');
      }
      bytes.set(resourceId, Buffer.from(body));
      return ref;
    },
    async read(ref: ManagedSessionDurableRef) {
      const body = bytes.get(ref.resourceId);
      if (!body) throw new Error('resource unavailable');
      return Buffer.from(body);
    },
  };
}

interface Captured {
  readonly manifest: ToolResultManifest;
  readonly manifestRef: ManagedSessionDurableRef;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly segmentCount: number;
  readonly pageCount: number;
}

// 【補足】指定のチャンク列を、指定オプションの LocalShellStreamCapture に流して完了させるヘルパー。
// 手順: 書き込み → 両ストリーム finish → 終了コード 0 を設定 → finalize('success') →
// 最終マニフェストを読み、readRange で stdout / stderr の全体を再構成する。
// さらにマニフェスト内のページ数・セグメント数を数えて返す（粒度が実際に違うことの確認用）。
// 第 4 引数の `async () => {}` は書き込み権の確認関数 assertWritable（ここでは常に許可）。
async function capture(
  chunks: ReadonlyArray<{ stream: 'stdout' | 'stderr'; bytes: Buffer }>,
  options: LocalShellStreamCaptureOptions,
): Promise<Captured> {
  const resources = memoryResources();
  const segmentStore = new ResourceToolResultSegmentStore(resources);
  const sink = new LocalShellStreamCapture(
    segmentStore,
    resources,
    IDENTITY,
    async () => {},
    options,
  );
  sink.setStarted(42);
  for (const chunk of chunks) {
    await sink.write(chunk.stream, chunk.bytes);
  }
  await sink.finish('stdout', true);
  await sink.finish('stderr', true);
  sink.setProcessResult({ exitCode: 0, signal: null });
  const envelope = await sink.finalize(
    'success',
    [{ text: 'done' }],
    undefined,
  );
  const manifestRef = envelope.capture!.manifest!;
  const manifest = parseToolResultManifestBytes(
    await resources.read(manifestRef),
  );
  const read = async (streamId: 'stdout' | 'stderr') => {
    const entry = manifest.contents.find((c) => c.streamId === streamId)!;
    const result = await segmentStore.readRange({
      manifestRef,
      expectedIdentity: { ...IDENTITY, revision: manifest.revision },
      streamId,
      offset: 0,
      length: entry.byteLength,
    });
    if (result.status !== 'ok') throw new Error('readRange refused');
    return result.result;
  };
  let segmentCount = 0;
  let pageCount = 0;
  for (const entry of manifest.contents) {
    if ('pages' in entry.body) {
      pageCount += entry.body.pages.length;
      segmentCount += entry.body.pages.reduce((n, p) => n + p.segmentCount, 0);
    }
  }
  return {
    manifest,
    manifestRef,
    stdout: await read('stdout'),
    stderr: await read('stderr'),
    segmentCount,
    pageCount,
  };
}

// 【補足】比較用に、マニフェストからストリームのバイト数・ダイジェスト・状態だけを抜き出す
// （ページ参照などの粒度依存の情報は比較対象から外す）。
function streamSummary(manifest: ToolResultManifest, streamId: string) {
  const entry = manifest.contents.find((c) => c.streamId === streamId)!;
  return {
    byteLength: entry.byteLength,
    digest: entry.digest,
    state: entry.state,
  };
}

// 【補足】約 3MiB の stdout と、UTF-8 文字を途中で分割した stderr を交互に書き（末尾に 0 バイトの書き込みも含む）、
// ハーネス設定とワーカー設定で、ストリーム要約・実行ステータス・再構成バイト列が一致することを検証する。
it('worker and Harness captures produce identical content for the same bytes', async () => {
  // ~3 MiB of deterministic stdout crosses several 1 MiB Harness segments and
  // many 128 KiB worker segments; stderr is smaller; a multi-byte UTF-8 char is
  // split across two chunks to prove byte-level (not character-level) capture.
  // 約 3 MiB の決定的な stdout は、ハーネスの 1 MiB セグメントを複数、ワーカーの 128 KiB セグメントを
  // 多数またぐ。stderr はもっと小さい。マルチバイトの UTF-8 文字を 2 つのチャンクにまたがって分割し、
  // 文字単位ではなくバイト単位でキャプチャしていることを証明する。
  const big = Buffer.alloc(3 * 1024 * 1024 + 17);
  for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 7) & 0xff;
  const euro = Buffer.from('€', 'utf8'); // 3 bytes （3 バイト）
  const stderr = Buffer.concat([Buffer.from('warn: '), euro.subarray(0, 1)]);
  const stderrTail = Buffer.concat([euro.subarray(1), Buffer.from('\n')]);
  const chunks = [
    { stream: 'stdout' as const, bytes: big.subarray(0, 1024 * 1024) },
    { stream: 'stderr' as const, bytes: stderr },
    {
      stream: 'stdout' as const,
      bytes: big.subarray(1024 * 1024, 2 * 1024 * 1024 + 5),
    },
    { stream: 'stderr' as const, bytes: stderrTail },
    { stream: 'stdout' as const, bytes: big.subarray(2 * 1024 * 1024 + 5) },
    { stream: 'stdout' as const, bytes: Buffer.alloc(0) },
  ];
  const expectedStdout = big;
  const expectedStderr = Buffer.concat([stderr, stderrTail]);

  const harness = await capture(chunks, {});
  const worker = await capture(chunks, {
    segmentBytes: BACKGROUND_SEGMENT_BYTES,
    segmentsPerPage: BACKGROUND_SEGMENTS_PER_PAGE,
    revisionPerSegment: true,
  });

  // Same final content per stream, regardless of segment/page granularity.
  // セグメント/ページの粒度にかかわらず、ストリームごとの最終内容は同じ。
  for (const streamId of ['stdout', 'stderr']) {
    expect(streamSummary(worker.manifest, streamId)).toEqual(
      streamSummary(harness.manifest, streamId),
    );
  }
  expect(worker.manifest.executionStatus).toBe(
    harness.manifest.executionStatus,
  );
  expect(worker.manifest.executionStatus).toBe('success');

  // Reconstructable bytes are exactly the input, and equal across both lanes.
  // 再構成できるバイト列は入力と完全に一致し、2 つの系統（ハーネス／ワーカー）の間でも等しい。
  expect(harness.stdout.equals(expectedStdout)).toBe(true);
  expect(worker.stdout.equals(expectedStdout)).toBe(true);
  expect(harness.stderr.equals(expectedStderr)).toBe(true);
  expect(worker.stderr.equals(expectedStderr)).toBe(true);
  expect(worker.stdout.equals(harness.stdout)).toBe(true);
  expect(worker.stderr.equals(harness.stderr)).toBe(true);

  // The granularity genuinely differs (the worker segments more finely), so
  // the equivalence above is not a trivial same-configuration comparison.
  // 粒度は本当に異なる（ワーカーの方が細かくセグメント化する）ので、上の等価性は同じ設定同士の
  // 自明な比較ではない。
  expect(worker.segmentCount).toBeGreaterThan(harness.segmentCount);
});

// 【補足】境界的なケース: stdout は 1 セグメントに満たない短い出力、stderr は空。この場合も両設定で
// 要約と内容が一致し、stderr は 0 バイトとして扱われることを検証する。
it('equivalence holds for an empty stream and a single partial segment', async () => {
  const chunks = [
    { stream: 'stdout' as const, bytes: Buffer.from('only a little\n') },
  ];
  const harness = await capture(chunks, {});
  const worker = await capture(chunks, {
    segmentBytes: BACKGROUND_SEGMENT_BYTES,
    segmentsPerPage: BACKGROUND_SEGMENTS_PER_PAGE,
    revisionPerSegment: true,
  });
  for (const streamId of ['stdout', 'stderr']) {
    expect(streamSummary(worker.manifest, streamId)).toEqual(
      streamSummary(harness.manifest, streamId),
    );
  }
  expect(worker.stdout.equals(harness.stdout)).toBe(true);
  expect(worker.stdout.toString()).toBe('only a little\n');
  expect(worker.stderr.byteLength).toBe(0);
});
