/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isToolResultManifestChainLink,
  isToolResultManifestSuccessor,
  isToolResultPageAt,
  MANAGED_TOOL_RESULT_KINDS,
  type ToolResultSegmentReceipt,
  type ToolResultStoreOutcome,
} from './managed-tool-result.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';
import type { ManagedSessionResourceStore } from './managed-session-storage.js';
import type { ToolResultSegmentStore } from './managed-tool-result-store.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import { LocalShellStreamCapture } from './local-shell-stream-capture.js';

// 【補足】このファイルの役割: local-shell-stream-capture.ts の LocalShellStreamCapture（バックグラウンド Shell /
// Monitor の出力を、実行中も読めるよう「セグメント → ページ → マニフェスト改訂」として逐次公開する sink）の
// 単体テスト。セグメントストアはメモリ上のテストダブル、リソースストアは実ファイルの
// LocalManagedSessionResourceStore を包んだラッパーを使い、公開の保留・拒否・失敗を自在に注入する。
// 主な検証項目:
//   - マニフェスト改訂番号が 1 ずつ進み、各改訂が前の版の正当な後継（successor / chain link）であること
//   - ページのカーソル（firstOrdinal / offset）の連続性、終了時の seal 済み記述子
//   - 並行するフラッシュ・改訂の直列化（途中に割り込んだセグメントは新ページへ）
//   - ストレージ失敗・サイズ上限の「ラッチ」（一度壊れたら以後は劣化状態を正直に報告する）と、失われた
//     バイトが公開物に混入しないこと
//   - revisionPerSegment（ワーカー系統）での「開いたページを育てる」挙動

// 【補足】テスト用のセッションキーと、afterEach で削除する一時ディレクトリの集合。
const sessionKey = {
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  sessionId: '550e8400-e29b-41d4-a716-446655440000',
};

const temporaryDirectories = new Set<string>();
afterEach(async () => {
  for (const directory of temporaryDirectories) {
    await fs.rm(directory, { recursive: true, force: true });
  }
  temporaryDirectories.clear();
});

// 【補足】テスト装置（rig）の状態と操作。
//   captured: テスト対象のキャプチャ。segments / sealed / pages / manifests: ストアに渡された内容の記録。
//   failManifestPublishesAfter: マニフェスト公開がこの回数を超えたら失敗させる。
//   refuseSegments: 以後のセグメント公開と seal を常に conflict で拒否する。
//   refusePagePublishes: ページ公開を指定回数だけ失敗させる。
//   refuseSegmentCalls: セグメント公開を指定回数だけ conflict で拒否する（一時的な競合の再現）。
//   hold/release...: 最初の stderr ページ公開／最初のマニフェスト公開を途中で止め、解放するまで待たせる
//   （...Seen は「止めた地点に到達した」ことを知らせる Promise）。並行処理の競合を決定的に再現するため。
interface Rig {
  captured: LocalShellStreamCapture;
  readonly segments: Array<{
    ordinal: number;
    streamId: string;
    bytes: Buffer;
  }>;
  readonly sealed: Array<{ streamId: string; segmentCount: number }>;
  readonly pages: Buffer[];
  readonly manifests: Array<Record<string, unknown>>;
  readonly resources: LocalManagedSessionResourceStore;
  failManifestPublishesAfter: number;
  refuseSegments: boolean;
  refusePagePublishes: number;
  refuseSegmentCalls: number;
  holdFirstStderrPage(): void;
  readonly firstStderrPageSeen: Promise<void>;
  releaseFirstStderrPage(): void;
  holdFirstManifestPublish(): void;
  readonly firstManifestPublishSeen: Promise<void>;
  releaseFirstManifestPublish(): void;
}

const IDENTITY = {
  tenantId: sessionKey.tenantId,
  sessionId: sessionKey.sessionId,
  turnId: 'turn-1',
  executionCallId: 'call-1',
  callId: 'binding-1',
  invocationDigest: 'd'.repeat(64),
  bindingGeneration: '1',
  captureId: 'capture-1',
  revision: 1,
} as const;

// 【補足】テスト装置を組み立てる。手順:
//   1. 実ファイルの LocalManagedSessionResourceStore（real）を作る。
//   2. 保留用の Promise を用意する。resolve 関数を外側の変数に取り出しておき、後から手動で解決する
//      （Java の CountDownLatch のような「ゲート」として使う）。
//   3. resources: real を包み、マニフェスト/ページ公開の失敗注入・保留・記録を行うラッパー。
//   4. store: セグメントストアのテストダブル。実データは保存せず、受け取ったセグメントを記録して
//      ok レシートを返す（拒否フラグが立っていれば conflict を返す）。prefix / readRange は固定値。
//   5. これらを使って LocalShellStreamCapture を生成する（既定は 1 ページ 512 セグメント）。
// captured は生成前に参照されないので、一旦 `null as unknown as ...` で型を満たしておく。
async function rig(
  options: { segmentsPerPage?: number; revisionPerSegment?: boolean } = {},
): Promise<Rig> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-shell-stream-'));
  temporaryDirectories.add(root);
  const real = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey,
  });
  const pages: Buffer[] = [];
  const manifests: Array<Record<string, unknown>> = [];
  let holdStderrPage = false;
  let markFirstStderrPageSeen: () => void = () => undefined;
  let releaseFirstStderrPage: () => void = () => undefined;
  const firstStderrPageSeen = new Promise<void>((resolve) => {
    markFirstStderrPageSeen = resolve;
  });
  const firstStderrPageReleased = new Promise<void>((resolve) => {
    releaseFirstStderrPage = resolve;
  });
  let holdManifestPublish = false;
  let markFirstManifestPublishSeen: () => void = () => undefined;
  let releaseFirstManifestPublish: () => void = () => undefined;
  const firstManifestPublishSeen = new Promise<void>((resolve) => {
    markFirstManifestPublishSeen = resolve;
  });
  const firstManifestPublishReleased = new Promise<void>((resolve) => {
    releaseFirstManifestPublish = resolve;
  });
  const rigState: Rig = {
    captured: null as unknown as LocalShellStreamCapture,
    segments: [],
    sealed: [],
    pages,
    manifests,
    resources: real,
    failManifestPublishesAfter: Number.POSITIVE_INFINITY,
    refuseSegments: false,
    refusePagePublishes: 0,
    refuseSegmentCalls: 0,
    holdFirstStderrPage: () => {
      holdStderrPage = true;
    },
    firstStderrPageSeen,
    releaseFirstStderrPage: () => {
      releaseFirstStderrPage();
    },
    holdFirstManifestPublish: () => {
      holdManifestPublish = true;
    },
    firstManifestPublishSeen,
    releaseFirstManifestPublish: () => {
      releaseFirstManifestPublish();
    },
  };
  let manifestPublishes = 0;
  const resources: ManagedSessionResourceStore = {
    publish: (kind: string, bytes: Buffer) => {
      if (
        kind === MANAGED_TOOL_RESULT_KINDS.manifest &&
        ++manifestPublishes > rigState.failManifestPublishesAfter
      ) {
        return Promise.reject(new Error('writable store is gone'));
      }
      const persist = () => {
        if (
          kind === MANAGED_TOOL_RESULT_KINDS.page &&
          rigState.refusePagePublishes > 0
        ) {
          rigState.refusePagePublishes -= 1;
          return Promise.reject(new Error('writable store is gone'));
        }
        return real.publish(kind, bytes).then((ref) => {
          if (kind === MANAGED_TOOL_RESULT_KINDS.page) pages.push(bytes);
          if (kind === MANAGED_TOOL_RESULT_KINDS.manifest) {
            manifests.push(
              JSON.parse(bytes.toString()) as Record<string, unknown>,
            );
          }
          return ref;
        });
      };
      if (
        kind === MANAGED_TOOL_RESULT_KINDS.page &&
        holdStderrPage &&
        bytes.includes('"streamId":"stderr"')
      ) {
        holdStderrPage = false;
        markFirstStderrPageSeen();
        return firstStderrPageReleased.then(persist);
      }
      if (kind === MANAGED_TOOL_RESULT_KINDS.manifest && holdManifestPublish) {
        holdManifestPublish = false;
        markFirstManifestPublishSeen();
        return firstManifestPublishReleased.then(persist);
      }
      return persist();
    },
    read: (ref: ManagedSessionDurableRef) => real.read(ref),
  };
  const store: ToolResultSegmentStore = {
    publish: (request: unknown) => {
      const typed = request as {
        captureId: string;
        streamId: 'stdout' | 'stderr';
        ordinal: number;
        bytes: Buffer;
      };
      if (rigState.refuseSegments || rigState.refuseSegmentCalls > 0) {
        if (rigState.refuseSegmentCalls > 0) rigState.refuseSegmentCalls -= 1;
        return Promise.resolve<
          ToolResultStoreOutcome<ToolResultSegmentReceipt>
        >({ status: 'refused', code: 'managed_tool_result_conflict' });
      }
      rigState.segments.push({
        ordinal: typed.ordinal,
        streamId: typed.streamId,
        // The class hands a subarray view of its reused buffer; a real store
        // persists bytes, so the double copies before remembering.
        // クラスは再利用するバッファの subarray ビューを渡してくる。本物のストアはバイト列を永続化するので、
        // このテストダブルも記録する前にコピーする（コピーしないと後の書き込みで内容が変わってしまう）。
        bytes: Buffer.from(typed.bytes),
      });
      return Promise.resolve<ToolResultStoreOutcome<ToolResultSegmentReceipt>>({
        status: 'ok',
        result: {
          ordinal: typed.ordinal,
          byteLength: typed.bytes.byteLength,
          digest: createHash('sha256').update(typed.bytes).digest('hex'),
        },
      });
    },
    seal: (request: unknown) => {
      const typed = request as {
        streamId: 'stdout' | 'stderr';
        segmentCount: number;
        byteLength: number;
        digest: string;
      };
      if (rigState.refuseSegments) {
        return Promise.resolve({
          status: 'refused' as const,
          code: 'managed_tool_result_conflict' as const,
        });
      }
      rigState.sealed.push({
        streamId: typed.streamId,
        segmentCount: typed.segmentCount,
      });
      return Promise.resolve({
        status: 'ok' as const,
        result: {
          segmentCount: typed.segmentCount,
          byteLength: typed.byteLength,
          digest: typed.digest,
        },
      });
    },
    prefix: () =>
      Promise.resolve({
        status: 'ok' as const,
        result: {
          segmentCount: 0,
          byteLength: 0,
          digest: '0'.repeat(64),
          sealed: false,
        },
      }),
    readRange: () =>
      Promise.resolve({
        status: 'ok' as const,
        result: Buffer.alloc(0),
      }),
    close: () => Promise.resolve(),
  };
  rigState.captured = new LocalShellStreamCapture(
    store,
    resources,
    IDENTITY,
    async () => {},
    {
      segmentsPerPage: options.segmentsPerPage ?? 512,
      revisionPerSegment: options.revisionPerSegment,
    },
  );
  return rigState;
}

describe('LocalShellStreamCapture', () => {
  // 【補足】open() が最初のマニフェスト（改訂 1）を公開すること、その内容が「実行状態 unknown・
  // キャプチャ pending・両ストリーム open」であることを検証する。実行中から読み手が参照できる起点になる。
  it('publishes the open manifest as revision 1 with open streams', async () => {
    const r = await rig();
    const ref = await r.captured.open();
    const manifest = JSON.parse((await r.resources.read(ref)).toString()) as {
      revision: number;
      executionStatus: string;
      captureStatus: string;
      contents: Array<{ state: string }>;
    };
    expect(manifest.revision).toBe(1);
    expect(manifest.executionStatus).toBe('unknown');
    expect(manifest.captureStatus).toBe('pending');
    expect(manifest.contents.map((each) => each.state)).toEqual([
      'open',
      'open',
    ]);
    expect(r.manifests).toHaveLength(1);
  });

  // 【補足】1 ページ 2 セグメントの設定で 2MiB を書くと、2 セグメント → 1 ページが公開され、
  // マニフェストは 1（open）→ 2（ページ公開）→ 3（確定）と 1 ずつ進み、各版が前の版の後継であることを検証する。
  // 最終版は success / complete / exitCode 0 で、stdout は 2 セグメント、stderr は 0 セグメントで seal される。
  it('publishes each page with the next revision and never rewinds', async () => {
    const r = await rig({ segmentsPerPage: 2 });
    await r.captured.open();
    r.captured.setStarted(1);
    await r.captured.write('stdout', Buffer.alloc(2 * 1024 * 1024, 7));
    expect(r.segments).toHaveLength(2);
    expect(r.pages).toHaveLength(1);
    await r.captured.finish('stdout', true);
    await r.captured.finish('stderr', true);
    const final = await r.captured.finalize('success', [], undefined, {
      exitCode: 0,
      signalName: null,
    });
    expect(final.executionStatus).toBe('success');
    expect(final.capture).toMatchObject({
      captureStatus: 'complete',
      deliveryStatus: 'pending',
    });
    expect(r.manifests.map((each) => each['revision'])).toEqual([1, 2, 3]);
    for (let index = 1; index < r.manifests.length; index++) {
      expect(
        isToolResultManifestSuccessor(
          r.manifests[index - 1],
          r.manifests[index],
        ),
      ).toBe(true);
    }
    expect(r.manifests.at(-1)).toMatchObject({
      executionStatus: 'success',
      captureStatus: 'complete',
      exitCode: 0,
      signal: null,
    });
    expect(r.sealed).toEqual([
      { streamId: 'stdout', segmentCount: 2 },
      { streamId: 'stderr', segmentCount: 0 },
    ]);
    expect(
      r.segments.reduce(
        (length, segment) => length + segment.bytes.byteLength,
        0,
      ),
    ).toBe(2 * 1024 * 1024);
  });

  it('seals the tail page before publishing its revision', async () => {
    // A tail flush that closes the page at end time must publish the sealed
    // descriptor: the descriptor of an ended stream may never change again.
    // 終了時にページを閉じる末尾フラッシュは、seal 済みの記述子を公開しなければならない:
    // 終了したストリームの記述子は二度と変わってはならないため。
    // 【補足】1MiB + 16 バイト（境界を少し越える）を書いて finish('stdout') した直後の版で、stdout が
    // sealed・欠落範囲なしになっていること、以降の版もすべて正当な後継であることを検証する。
    const r = await rig({ segmentsPerPage: 2 });
    await r.captured.open();
    r.captured.setStarted(1);
    await r.captured.write('stdout', Buffer.alloc(1024 * 1024 + 16, 3));
    await r.captured.finish('stdout', true);
    const atEnd = r.manifests.at(-1)!;
    const stdout = (atEnd['contents'] as Array<Record<string, unknown>>)[0]!;
    expect(stdout['state']).toBe('sealed');
    expect(stdout['missingRanges']).toEqual([]);
    await r.captured.finish('stderr', true);
    const final = await r.captured.finalize('success', [], undefined, {
      exitCode: 0,
      signalName: null,
    });
    expect(final.capture).toMatchObject({ captureStatus: 'complete' });
    for (let index = 1; index < r.manifests.length; index++) {
      expect(
        isToolResultManifestSuccessor(
          r.manifests[index - 1],
          r.manifests[index],
        ),
      ).toBe(true);
    }
  });

  it('freezes the revision at its own flush boundary while a mid-flush segment opens its own next page', async () => {
    // A manifest revision flushes both streams, so the reviser's await can
    // straddle an append on the flushed stream's own queue. The segment
    // arriving in that window must begin a fresh pending page — folding it
    // into the in-flight page would count it into accounting the page does
    // not carry; the frozen descriptor never has to learn that broken.
    // マニフェスト改訂は両ストリームをフラッシュするので、改訂側の await が、フラッシュされるストリーム自身の
    // キューでの追記と時間的に重なることがある。その隙間に届いたセグメントは新しい保留ページを始めなければ
    // ならない — 処理中のページに混ぜると、そのページが持たない集計（バイト数・ダイジェスト）に数えてしまう。
    // 凍結された記述子は、そのような壊れ方を後から知る必要が決して無いようにする。
    // 【補足】手順: stdout・stderr に 1MiB ずつ書く → 最初の stderr ページ公開を保留 → finish('stdout') が
    // 改訂のために stderr をフラッシュし、保留地点で止まる → その間に stderr へ 1MiB 追記 → 保留解除。
    // 結果: 最初の stderr ページはセグメント 2 だけを含み、追記分（3）は次のページに入り、壊れた扱いにならない。
    const r = await rig({ segmentsPerPage: 10 });
    await r.captured.open();
    r.captured.setStarted(1);
    const mib = (fill: number) => Buffer.alloc(1024 * 1024, fill);
    const digest = (fill: number) =>
      createHash('sha256').update(mib(fill)).digest('hex');
    await r.captured.write('stdout', mib(1));
    await r.captured.write('stderr', mib(2));
    r.holdFirstStderrPage();
    const finishingOut = r.captured.finish('stdout', true);
    // finish('stdout') revises the manifest, which flushes stderr's first
    // pending page; the hold stops at the flush's own publish await.
    // finish('stdout') はマニフェストを改訂し、その際に stderr の最初の保留ページをフラッシュする。
    // 保留はそのフラッシュ自身の公開 await の地点で止まる。
    await r.firstStderrPageSeen;
    await r.captured.write('stderr', mib(3));
    r.releaseFirstStderrPage();
    await finishingOut;
    const firstStderrPage = r.pages
      .map(
        (page) =>
          JSON.parse(page.toString()) as {
            streamId: string;
            segments: Array<{ digest: string }>;
          },
      )
      .find((page) => page.streamId === 'stderr')!;
    expect(firstStderrPage.streamId).toBe('stderr');
    expect(firstStderrPage.segments.map((segment) => segment.digest)).toEqual([
      digest(2),
    ]);
    // F4 R1/R2: the straddled segment opens its own next page instead of
    // poisoning the revision flushed behind it — no latch, no storage_failed.
    // F4 R1/R2: 時間的に重なったセグメントは、背後でフラッシュされた改訂を汚染せず、自分用の次のページを開く
    // — ラッチ（故障状態の固定）も storage_failed も起きない。
    expect(r.captured.brokenReason).toBeNull();
    await r.captured.finish('stderr', true);
    const final = await r.captured.finalize('success', [], undefined, {
      exitCode: 0,
      signalName: null,
    });
    expect(final.capture).toMatchObject({
      captureStatus: 'complete',
      captureReason: null,
    });
    const stderrSegments = r.pages
      .map(
        (page) =>
          JSON.parse(page.toString()) as {
            streamId: string;
            segments: Array<{ digest: string }>;
          },
      )
      .filter((page) => page.streamId === 'stderr')
      .flatMap((page) => page.segments.map((segment) => segment.digest));
    expect(stderrSegments).toEqual([digest(2), digest(3)]);
  });

  it('serializes overlapping publishes so revision numbers walk exactly one step each (F4 R2)', async () => {
    // A manifest held at its own publish proves the single-flight slot:
    // the sibling publish's work lands its number exactly one step later,
    // never sharing the stale counter a non-serialized chain would leak.
    // 自身の公開地点で保留されたマニフェストが、同時に 1 つしか走らない枠（single-flight slot）の存在を示す:
    // 兄弟の公開処理は番号をちょうど 1 つ後に付ける。直列化されていないチェーンなら漏れてしまう古いカウンタを
    // 共有することは決して無い。
    // 【補足】stdout と stderr の finish を同時に始め、最初のマニフェスト公開を保留してから解放する。
    // 記録された改訂番号が 1, 2, 3, ... と欠番・重複なく並ぶことを検証する。
    const r = await rig({ segmentsPerPage: 1 });
    await r.captured.open();
    r.captured.setStarted(1);
    await r.captured.write('stdout', Buffer.alloc(64 * 1024, 1));
    await r.captured.write('stderr', Buffer.alloc(64 * 1024, 2));
    r.holdFirstManifestPublish();
    const finishingStdOut = r.captured.finish('stdout', false);
    const finishingStdErr = r.captured.finish('stderr', false);
    await r.firstManifestPublishSeen;
    r.releaseFirstManifestPublish();
    await Promise.all([finishingStdOut, finishingStdErr]);
    const revisions = r.manifests.map(
      (manifest) => manifest['revision'] as number,
    );
    expect(revisions).toEqual(revisions.map((_, index) => index + 1));
  });

  // 【補足】1 ページ 2 セグメントで 5MiB を書くと 3 ページ（2・2・1 セグメント）になり、各ページの
  // firstOrdinal（0, 2, 4）と offset（0, 2MiB, 4MiB）が連続していること、最終マニフェストの各ページ枠に
  // 正しく対応すること（isToolResultPageAt）、セグメント番号に欠番・重複が無く合計が 5MiB であることを検証する。
  it('continues the page cursor and links every page to its manifest slot', async () => {
    const r = await rig({ segmentsPerPage: 2 });
    await r.captured.open();
    r.captured.setStarted(1);
    await r.captured.write('stdout', Buffer.alloc(5 * 1024 * 1024, 9));
    await r.captured.finish('stdout', true);
    await r.captured.finish('stderr', true);
    await r.captured.finalize('success', [], undefined, {
      exitCode: 0,
      signalName: null,
    });
    expect(r.pages).toHaveLength(3);
    const parsed = r.pages.map(
      (bytes) =>
        JSON.parse(bytes.toString()) as {
          firstOrdinal: number;
          offset: number;
          segments: Array<{ byteLength: number }>;
        },
    );
    expect(parsed.map((page) => page.firstOrdinal)).toEqual([0, 2, 4]);
    expect(parsed.map((page) => page.offset)).toEqual([
      0,
      2 * 1024 * 1024,
      4 * 1024 * 1024,
    ]);
    const finalManifest = r.manifests.at(-1)!;
    r.pages.forEach((bytes, index) => {
      expect(
        isToolResultPageAt(
          finalManifest,
          0,
          index,
          JSON.parse(bytes.toString()),
        ),
      ).toBe(true);
    });
    // The same cursor space answers continuity: no gap, no overlap.
    // 同じカーソル空間で連続性も確認できる: 隙間も重なりも無い。
    const ordinals = parsed.flatMap((page) =>
      page.segments.map((segment, index) => ({
        ordinal: page.firstOrdinal + index,
        byteLength: segment.byteLength,
      })),
    );
    expect(ordinals.map((entry) => entry.ordinal)).toEqual([0, 1, 2, 3, 4]);
    expect(
      ordinals.reduce((length, entry) => length + entry.byteLength, 0),
    ).toBe(5 * 1024 * 1024);
  });

  it('flushes a healthy sibling at its own boundary when a revision arrives mid-flush', async () => {
    // Round-17 P2: stderr's page flush is held mid-publish with its batch
    // already spliced and its counters already advanced; a queue of
    // further stderr bytes parks behind it; then stdout's own revision
    // builds the manifest. The manifest's per-stream flush must run on
    // stderr's own boundary chain — freezing the live digest/byte length
    // against pages the held flush has not committed yet throws the
    // manifest validator, latches storage_failed through no storage
    // failure, and silently drops the queued tail.
    // Round-17 P2: stderr のページフラッシュが公開の途中で保留される。その時点でバッチは既に切り出され、
    // カウンタも既に進んでいる。さらに後続の stderr バイトのキューがその後ろで待つ。そこへ stdout 自身の改訂が
    // マニフェストを構築する。マニフェストのストリームごとのフラッシュは、stderr 自身の境界チェーン上で
    // 実行されなければならない — 保留中のフラッシュがまだコミットしていないページに対して、生きている
    // ダイジェスト/バイト長を凍結すると、マニフェスト検証で例外になり、ストレージ障害が無いのに storage_failed が
    // ラッチされ、キューにある末尾が黙って捨てられてしまう。
    const r = await rig({ segmentsPerPage: 1 });
    await r.captured.open();
    r.captured.setStarted(1);
    const mib = (fill: number) => Buffer.alloc(1024 * 1024, fill);
    r.holdFirstStderrPage();
    const held = r.captured.write('stderr', mib(2));
    await r.firstStderrPageSeen;
    const queued = r.captured.write('stderr', mib(3));
    const sibling = r.captured.write('stdout', mib(1));
    // The sibling reaches its manifest build right after its own page
    // lands; from there the cross-stream consult is pure microtasks, so
    // one turn is every world it can take: the boundary chain parks it
    // behind the held flush, while without it the empty-pending branch
    // freezes live counters, the manifest validator throws and the
    // capture latches storage_failed through no storage failure.
    // 兄弟（stdout）は自身のページが公開された直後にマニフェスト構築に到達する。そこから先のストリーム横断の
    // 参照は純粋なマイクロタスクだけなので、1 ターン待てば起こり得るすべての状況を網羅できる: 境界チェーンが
    // あれば保留中のフラッシュの後ろで待たされ、無ければ「保留が空」の分岐が生きたカウンタを凍結し、
    // マニフェスト検証が例外を投げ、ストレージ障害が無いのにキャプチャが storage_failed をラッチする。
    // 【補足】vi.waitFor は条件が満たされるまで繰り返し評価して待つ。setImmediate を 1 回待つことで、
    // 溜まったマイクロタスクをすべて実行させてから保留を解放している。
    await vi.waitFor(() => {
      expect(
        r.pages.filter(
          (page) =>
            (JSON.parse(page.toString()) as { streamId: string }).streamId ===
            'stdout',
        ),
      ).toHaveLength(1);
    });
    await new Promise((resolve) => setImmediate(resolve));
    r.releaseFirstStderrPage();
    await Promise.all([held, queued, sibling]);
    // No latch and no drop: the sibling's revision froze stderr at its
    // own completed boundary, and the queued segment got its own page.
    // ラッチも欠落も無い: 兄弟の改訂は stderr をそれ自身の完了済み境界で凍結し、キューにあったセグメントは
    // 自分用のページを得た。
    expect(r.captured.brokenReason).toBeNull();
    await r.captured.finish('stdout', true);
    await r.captured.finish('stderr', true);
    const final = await r.captured.finalize('success', [], undefined, {
      exitCode: 0,
      signalName: null,
    });
    expect(final.capture).toMatchObject({
      captureStatus: 'complete',
      captureReason: null,
    });
    const digest = (fill: number) =>
      createHash('sha256').update(mib(fill)).digest('hex');
    const stderrSegments = r.pages
      .map(
        (page) =>
          JSON.parse(page.toString()) as {
            streamId: string;
            segments: Array<{ digest: string }>;
          },
      )
      .filter((page) => page.streamId === 'stderr')
      .flatMap((page) => page.segments.map((segment) => segment.digest));
    expect(stderrSegments).toEqual([digest(2), digest(3)]);
    expect(
      r.segments.reduce(
        (length, segment) => length + segment.bytes.byteLength,
        0,
      ),
    ).toBe(3 * 1024 * 1024);
    const settled = r.manifests.at(-1)!;
    const stderr = (settled['contents'] as Array<Record<string, unknown>>).find(
      (each) => each['streamId'] === 'stderr',
    )!;
    expect(stderr['byteLength']).toBe(2 * 1024 * 1024);
    for (let index = 1; index < r.manifests.length; index++) {
      expect(
        isToolResultManifestSuccessor(
          r.manifests[index - 1],
          r.manifests[index],
        ),
      ).toBe(true);
    }
  });

  // 【補足】4MiB（2 ページ）を正常に公開した後でセグメント保存が拒否されるようになった場合を検証する。
  //   - キャプチャは storage_failed をラッチし、最終結果は partial / storage_failed になる。
  //   - 最後から 2 番目の版が「劣化の告知」（unknown / partial / storage_failed）、最後の版が確定版
  //     （error / SIGKILL）で、確定版は pending 時代の最後の版からの正当なチェーンの続き（chain link）である。
  //   - 失われた 1MiB はどのセグメントにもページにも入っていない。
  it('succeeds the pending chain after a late storage failure', async () => {
    const r = await rig({ segmentsPerPage: 2 });
    await r.captured.open();
    r.captured.setStarted(1);
    await r.captured.write('stdout', Buffer.alloc(4 * 1024 * 1024, 5));
    expect(r.pages).toHaveLength(2);
    const pendingLast = r.manifests.at(-1)!;
    expect(pendingLast['captureStatus']).toBe('pending');
    r.refuseSegments = true;
    const lost = Buffer.alloc(1024 * 1024, 6);
    await r.captured.write('stdout', lost);
    const final = await r.captured.finalize(
      'error',
      [],
      { message: 'gone.' },
      {
        exitCode: null,
        signalName: 'SIGKILL',
      },
    );
    expect(r.captured.brokenReason).toEqual({ reason: 'storage_failed' });
    expect(final.capture).toMatchObject({
      captureStatus: 'partial',
      captureReason: 'storage_failed',
    });
    // The latch announces itself as its own revision between the pending
    // chain and the settled one, so the manifest never reads healthy-open
    // over a blind stream.
    // ラッチは pending のチェーンと確定版の間に、自分自身の改訂として告知される。これにより、見えなくなった
    // ストリームの上でマニフェストが「健全・open」と読まれることが決して無い。
    const announced = r.manifests.at(-2)!;
    expect(announced['executionStatus']).toBe('unknown');
    expect(announced['captureStatus']).toBe('partial');
    expect(announced['captureReason']).toBe('storage_failed');
    const settled = r.manifests.at(-1)!;
    expect(settled['executionStatus']).toBe('error');
    expect(settled['signal']).toBe('SIGKILL');
    expect(isToolResultManifestChainLink(pendingLast, settled)).toBe(true);
    // Byte-level: the lost tail never entered any published page or segment.
    // バイト単位の確認: 失われた末尾は、公開されたどのページ・セグメントにも入っていない。
    const lostDigest = createHash('sha256').update(lost).digest('hex');
    expect(
      r.segments.some(
        (segment) =>
          createHash('sha256').update(segment.bytes).digest('hex') ===
          lostDigest,
      ),
    ).toBe(false);
    expect(
      JSON.stringify(r.pages.map((bytes) => bytes.toString())),
    ).not.toContain(lostDigest);
  });

  // 【補足】確定（finalize）時のマニフェスト公開が失敗した場合を検証する。結果エンベロープは
  // unavailable / storage_failed / manifest: null に劣化し、公開済みの最後の版（pending のまま）は
  // そのまま残る（巻き戻しも、偽の終端状態の記録もしない）。
  it('degrades the settle envelope when its revision cannot be written', async () => {
    const r = await rig();
    await r.captured.open();
    r.captured.setStarted(1);
    await r.captured.write('stderr', Buffer.from('boom'));
    const lastPublished = r.manifests.at(-1)!;
    r.failManifestPublishesAfter = r.manifests.length;
    const final = await r.captured.finalize('error', [], undefined, {
      exitCode: 7,
      signalName: null,
    });
    expect(r.captured.brokenReason).toEqual({ reason: 'storage_failed' });
    expect(final.capture).toMatchObject({
      captureStatus: 'unavailable',
      captureReason: 'storage_failed',
      manifest: null,
    });
    // The last published revision stands — nothing rewinds and nothing fake
    // terminal was committed.
    // 最後に公開された改訂がそのまま有効 — 何も巻き戻らず、偽の終端状態も何もコミットされていない。
    expect(r.manifests.at(-1)).toEqual(lastPublished);
    expect(lastPublished['captureStatus']).toBe('pending');
  });

  // 【補足】最初からセグメント保存が拒否される場合、storage_failed がラッチされ、1 バイトも保存されていない
  // ので最終状態は（partial ではなく）unavailable になることを検証する。最終マニフェストは error / SIGKILL /
  // storage_failed を記録し、両ストリームとも 0 バイト、失われたデータのダイジェストはどこにも現れない。
  it('latches a storage failure and never admits the lost bytes', async () => {
    const r = await rig();
    await r.captured.open();
    r.refuseSegments = true;
    r.captured.setStarted(1);
    const lost = Buffer.alloc(1_100_000, 1);
    await r.captured.write('stdout', lost);
    const final = await r.captured.finalize(
      'error',
      [],
      { message: 'gone.' },
      { exitCode: null, signalName: 'SIGKILL' },
    );
    expect(r.captured.brokenReason).toEqual({ reason: 'storage_failed' });
    // Nothing was ever stored: both streams are incomplete at zero bytes,
    // which the contract calls unavailable, never partial.
    // 何も保存されなかった: 両ストリームとも 0 バイトで不完全。契約上これは unavailable と呼び、partial ではない。
    expect(final.capture?.captureStatus).toBe('unavailable');
    const last = r.manifests.at(-1)!;
    expect(last['executionStatus']).toBe('error');
    expect(last['signal']).toBe('SIGKILL');
    expect(last['captureReason']).toBe('storage_failed');
    expect(last['captureStatus']).toBe('unavailable');
    expect(r.segments).toHaveLength(0);
    expect(
      JSON.stringify(r.pages.map((bytes) => bytes.toString())),
    ).not.toContain(createHash('sha256').update(lost).digest('hex'));
    expect(
      (last['contents'] as Array<Record<string, unknown>>).map(
        (entry) => entry['byteLength'],
      ),
    ).toEqual([0, 0]);
  });

  it('announces the degradation the moment a page publish refuses, ahead of finalize', async () => {
    // One refused page publish blinds the whole capture: the manifest must
    // name that now, not at the next writable publish, or a reader keeps
    // seeing a healthy open capture over a stream that went blind mid-run.
    // ページ公開が 1 回拒否されるだけでキャプチャ全体が見えなくなる: マニフェストはそれを次の書き込み可能な
    // 公開時ではなく「今」示さなければならない。そうしないと、読み手は実行途中で見えなくなったストリームの上に
    // 健全な open のキャプチャを見続けることになる。
    // 【補足】finalize を待たず、finish の時点で告知版（unknown / partial / storage_failed）が公開されること、
    // その後の確定は別の改訂（3）として success を記録することを検証する。
    const r = await rig({ segmentsPerPage: 1 });
    await r.captured.open();
    r.captured.setStarted(1);
    expect(r.manifests).toHaveLength(1);
    r.refusePagePublishes = 1;
    await r.captured.write('stdout', Buffer.alloc(1024 * 1024, 3));
    expect(r.captured.brokenReason).toEqual({ reason: 'storage_failed' });
    // The announcement rides its owner's queue, ahead of finalize.
    // 告知は所有ストリームのキューに乗って、finalize より先に行われる。
    await r.captured.finish('stdout', false);
    expect(r.manifests).toHaveLength(2);
    const announced = r.manifests.at(-1)!;
    expect(announced['executionStatus']).toBe('unknown');
    expect(announced['captureStatus']).toBe('partial');
    expect(announced['captureReason']).toBe('storage_failed');

    const final = await r.captured.finalize('success', [], undefined, {
      exitCode: 0,
      signalName: null,
    });
    expect(final.capture?.captureStatus).toBe('partial');
    // The announced revision is never the settled envelope's manifest: the
    // settle publish writes its own revision and owns that ref.
    // 告知用の改訂が確定エンベロープのマニフェストになることは無い: 確定時の公開は自分自身の改訂を書き、
    // その参照を所有する。
    const settled = r.manifests.at(-1)!;
    expect(settled['executionStatus']).toBe('success');
    expect(settled['revision']).toBe(3);
  });

  // 【補足】セグメント公開が 1 回だけ conflict を返す（一時的な競合）場合、内部で再試行（最大 3 回）して
  // 成功し、ラッチせずに complete で終わることを検証する（withConflictRetry の動作確認）。
  it('retries a transient conflict before it ever latches', async () => {
    const r = await rig({ segmentsPerPage: 1 });
    await r.captured.open();
    r.captured.setStarted(1);
    r.refuseSegmentCalls = 1;
    await r.captured.write('stdout', Buffer.alloc(1024 * 1024, 7));
    expect(r.captured.brokenReason).toBeNull();
    expect(r.segments).toHaveLength(1);
    await r.captured.finish('stdout', true);
    await r.captured.finish('stderr', true);
    const final = await r.captured.finalize('success', [], undefined, {
      exitCode: 0,
      signalName: null,
    });
    expect(final.capture?.captureStatus).toBe('complete');
  });

  // 【補足】revisionPerSegment=true（ワーカー系統）で、短い出力ごとに flushPartial() する場合を検証する。
  // フラッシュごとに新ページを使うのではなく、開いている最後のページに 1 セグメントずつ足して公開し直すので、
  // 5 回のフラッシュでページは [3, 2] セグメントの 2 枚だけ。マニフェストは open + 5 + 確定 の 7 版で、
  // すべて正当な後継かつチェーンの続きであり、最終的なバイト数・ダイジェストが書いた内容と一致する。
  it('grows the open page with each partial flush instead of spending a page per flush', async () => {
    const r = await rig({ segmentsPerPage: 3, revisionPerSegment: true });
    await r.captured.open();
    r.captured.setStarted(1);
    const written: Buffer[] = [];
    for (let tick = 0; tick < 5; tick++) {
      const chunk = Buffer.from(`tick ${tick}\n`);
      written.push(chunk);
      await r.captured.write('stdout', chunk);
      await r.captured.flushPartial('stdout');
    }
    await r.captured.finish('stdout', true);
    await r.captured.finish('stderr', true);
    const final = await r.captured.finalize('success', [], undefined, {
      exitCode: 0,
      signalName: null,
    });
    expect(final.capture?.captureStatus).toBe('complete');
    // The open revision, one per flushed segment, and the settle; every step
    // a valid successor.
    // open 時の改訂、フラッシュしたセグメントごとに 1 つ、そして確定。どの段階も正当な後継である。
    expect(r.manifests).toHaveLength(1 + 5 + 1);
    for (let index = 1; index < r.manifests.length; index++) {
      expect(
        isToolResultManifestSuccessor(
          r.manifests[index - 1],
          r.manifests[index],
        ),
      ).toBe(true);
      expect(
        isToolResultManifestChainLink(
          r.manifests[index - 1],
          r.manifests[index],
        ),
      ).toBe(true);
    }
    const stdout = (
      r.manifests.at(-1)!['contents'] as Array<{
        byteLength: number;
        digest: string;
        body: { pages: Array<{ segmentCount: number; byteLength: number }> };
      }>
    )[0]!;
    expect(stdout.body.pages.map((page) => page.segmentCount)).toEqual([3, 2]);
    const bytes = Buffer.concat(written);
    expect(stdout.byteLength).toBe(bytes.byteLength);
    expect(stdout.digest).toBe(
      createHash('sha256').update(bytes).digest('hex'),
    );
  });

  // 【補足】flushPartial() 中のセグメント公開が 3 回連続で拒否される（再試行の上限を超える）場合、
  // flushPartial は例外を投げずに完了し、storage_failed をラッチすることを検証する。ストリームが
  // 詰まらない（wedge しない）ので後続の write や finalize も進み、最終結果に storage_failed が記録される。
  it('latches a failed partial flush instead of wedging the stream', async () => {
    const r = await rig({ segmentsPerPage: 1 });
    await r.captured.open();
    r.captured.setStarted(1);
    await r.captured.write('stdout', Buffer.from('lost\n'));
    r.refuseSegmentCalls = 3;
    await expect(r.captured.flushPartial('stdout')).resolves.toBeUndefined();
    expect(r.captured.brokenReason).toEqual({ reason: 'storage_failed' });
    await r.captured.write('stdout', Buffer.from('later\n'));
    const final = await r.captured.finalize('success', [], undefined, {
      exitCode: 0,
      signalName: null,
    });
    expect(final.capture?.captureReason).toBe('storage_failed');
    expect(r.manifests.at(-1)!['captureReason']).toBe('storage_failed');
  });

  it('latches size_limit when the page bound exhausts and never escapes the flush', async () => {
    // The original crash: a page-per-flush capture exhausted the 64-page
    // bound after about a minute of one-line-per-second output, and the
    // size_limit error escaped the worker process. The flush must latch
    // the capture broken instead, and the settle must degrade honestly.
    // 元々のクラッシュ: フラッシュごとに 1 ページ使うキャプチャが、1 秒 1 行の出力を約 1 分続けると
    // 64 ページの上限を使い切り、size_limit エラーがワーカープロセスの外へ漏れた。フラッシュは代わりに
    // キャプチャを故障状態としてラッチし、確定時は正直に劣化を報告しなければならない。
    // 【補足】1 ページ 1 セグメントで 70 回フラッシュし、size_limit がラッチされること、マニフェストは
    // open + 64 版で止まること、確定結果は unavailable / size_limit / manifest: null になることを検証する。
    const r = await rig({ segmentsPerPage: 1 });
    await r.captured.open();
    r.captured.setStarted(1);
    for (let tick = 0; tick < 70; tick++) {
      await r.captured.write('stdout', Buffer.from(`line ${tick}\n`));
      await expect(r.captured.flushPartial('stdout')).resolves.toBeUndefined();
    }
    expect(r.captured.brokenReason).toEqual({ reason: 'size_limit' });
    // The open revision plus one per admitted page; the refused flushes
    // and the best-effort degradation announcement add no manifests.
    // open 時の改訂に、受け付けられたページごとに 1 つを足したもの。拒否されたフラッシュと、ベストエフォートの
    // 劣化告知はマニフェストを増やさない。
    expect(r.manifests).toHaveLength(1 + 64);
    await r.captured.write('stdout', Buffer.from('later\n'));
    await expect(r.captured.flushPartial('stdout')).resolves.toBeUndefined();
    const final = await r.captured.finalize('success', [], undefined, {
      exitCode: 0,
      signalName: null,
    });
    expect(final.capture?.captureStatus).toBe('unavailable');
    expect(final.capture?.captureReason).toBe('size_limit');
    expect(final.capture?.manifest).toBeNull();
  });

  it('survives a long one-line-per-second run in the worker lane mode', async () => {
    // revisionPerSegment grows the open page up to segmentsPerPage, so a
    // 300-tick run (the real-daemon witness fixture) spends two pages, not
    // 300, and settles complete far below the 64-page bound.
    // revisionPerSegment は開いたページを segmentsPerPage まで育てるので、300 ティックの実行（実デーモンでの
    // 検証用フィクスチャ）は 300 ページではなく 2 ページしか使わず、64 ページの上限よりはるかに少ない量で
    // complete として確定する。
    // 【補足】ページ構成が [256, 44] セグメントになることまで確認している。
    const r = await rig({ segmentsPerPage: 256, revisionPerSegment: true });
    await r.captured.open();
    r.captured.setStarted(1);
    for (let tick = 0; tick < 300; tick++) {
      await r.captured.write('stdout', Buffer.from(`line ${tick}\n`));
      await r.captured.flushPartial('stdout');
    }
    expect(r.captured.brokenReason).toBeNull();
    await r.captured.finish('stdout', true);
    await r.captured.finish('stderr', true);
    const final = await r.captured.finalize('success', [], undefined, {
      exitCode: 0,
      signalName: null,
    });
    expect(final.capture?.captureStatus).toBe('complete');
    const stdout = (
      r.manifests.at(-1)!['contents'] as Array<{
        body: { pages: Array<{ segmentCount: number }> };
      }>
    )[0]!;
    expect(stdout.body.pages.map((page) => page.segmentCount)).toEqual([
      256, 44,
    ]);
  });

  // 【補足】finalize の第 4 引数（終了情報）を省略しても、事前に setProcessResult() で設定した終了コード（7）が
  // 最終マニフェストに記録されることを検証する。open() を呼ばずに使う経路の確認も兼ねる【推測】。
  it('settles exit evidence set through the process result', async () => {
    const r = await rig();
    r.captured.setStarted(1);
    r.captured.setProcessResult({ exitCode: 7, signal: null });
    await r.captured.write('stderr', Buffer.from('boom'));
    await r.captured.finish('stderr', true);
    const final = await r.captured.finalize('error', [], undefined);
    expect(final.executionStatus).toBe('error');
    expect(r.manifests.at(-1)).toMatchObject({
      executionStatus: 'error',
      exitCode: 7,
    });
  });
});
