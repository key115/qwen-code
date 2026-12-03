/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CHECKPOINT_HISTORY_KIND,
  CHECKPOINT_HISTORY_PAGE_BYTES,
  ManagedCheckpointHistory,
  checkpointHistoryPage,
  readHarnessCheckpoint,
} from './managed-checkpoint-history.js';
import { createHttpManagedSessionStores } from './http-managed-session-store.js';
import {
  createInitialHarnessCheckpoint,
  encodeHarnessCheckpointV1,
  parseHarnessCheckpointV1,
  type HarnessCheckpointV1,
  type HarnessRuntimeBinding,
  type HarnessToolItem,
} from './managed-harness-checkpoint.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';
import type { ManagedSessionResourceStore } from './managed-session-storage.js';

// 【補足】このファイルの役割: managed-checkpoint-history.ts（ハーネスチェックポイントの肥大化を防ぐため、
// 完了済みの古いツール項目を 32 件単位の「履歴ページ」に切り出して連結リストで保存する仕組み）のテスト。
// 検証する主な性質:
// - 長大な履歴でもルート（アクティブなチェックポイント）とコミット時の送信リソース数が有界であること
// - 実行中・未消費のツール呼び出しはページ化せずルートに残すこと
// - アーカイブ済み部分（コミット済みの先頭部分）の改ざん・破損・別セッションのページを拒否すること
// - ページ化しない小さなチェックポイントは従来のインライン v1 形式のまま読めること（後方互換）

// 【補足】全テストで使う固定のセッションキー（テナント / ワークスペース / セッション）とダミーのダイジェスト。

const key = {
  tenantId: 'tenant',
  workspaceId: 'workspace',
  sessionId: 'session',
};
const digest = 'a'.repeat(64);

// 【補足】テスト用の組み立て関数。
// - HTTP 版リソースストア（createHttpManagedSessionStores）を、通信できない fetchFn で生成する。
//   publish はローカルでステージするだけなので通信不要。commitResources / releaseCommitted は
//   公開 API の型に無い内部メソッドのため、交差型（&）で型を広げてアクセスしている。
// - resources: publish 時に HTTP ストアの ref を得つつ、バイト列を saved（Map）にも保存し、
//   read は saved から返す（リモートサーバーの代わり）。
// - grow(count): ツール項目と対応するランタイムバインディングを count 件まで増やし、
//   新しいチェックポイントを prepare → publish → commitResources → remember まで行う
//   （本番の managed-session-authority.ts の保存手順を簡略化した模倣【推測】）。
//   その過程で、1 回のコミットで送るリソース数（census）とルートのバイト数の最大値を記録する。
async function fixture() {
  const stores = createHttpManagedSessionStores({
    baseUrl: 'http://127.0.0.1:1',
    sessionKey: key,
    writerId: 'writer',
    fetchFn: async () => {
      // 【補足】このテストでは HTTP 通信が起きないことの保証も兼ねる（呼ばれたら失敗する）。
      throw new Error('This unit fixture has no remote server.');
    },
  });
  const http = stores.resourceStore as ManagedSessionResourceStore & {
    commitResources(
      refs: readonly ManagedSessionDurableRef[],
    ): Promise<Array<ManagedSessionDurableRef & { bytesBase64?: string }>>;
    releaseCommitted(refs: readonly ManagedSessionDurableRef[]): void;
  };
  const saved = new Map<string, Buffer>();
  const resources: ManagedSessionResourceStore = {
    publish: async (kind, bytes) => {
      const ref = await http.publish(kind, bytes);
      saved.set(ref.resourceId, Buffer.from(bytes));
      return ref;
    },
    read: async (ref) => {
      const bytes = saved.get(ref.resourceId);
      if (!bytes) throw new Error('Missing fixture resource.');
      return Buffer.from(bytes);
    },
  };
  const routeRef = await resources.publish('managed-route', Buffer.from('{}'));
  const initial = createInitialHarnessCheckpoint({
    sessionKey: key,
    checkpointId: 'checkpoint-0',
    coveredSequence: 0,
    activationId: 'activation',
    turnId: 'turn',
    promptId: 'prompt',
    definitionRevision: 'definition',
    configRevision: 'config',
    inputDigest: digest,
    previousCheckpointId: null,
  });
  const items: HarnessToolItem[] = [];
  const bindings: HarnessRuntimeBinding[] = [];
  const codec = new ManagedCheckpointHistory(resources);
  let currentRef: ManagedSessionDurableRef | undefined;
  let current = initial;
  let maximumCensus = 0;
  let maximumRoot = 0;
  async function grow(count: number) {
    while (items.length < count) {
      const index = items.length;
      const outcomeRef = await resources.publish(
        'managed-tool-outcome',
        Buffer.from(JSON.stringify({ result: index })),
      );
      items.push({
        functionCallId: `call-${index}`,
        toolName: 'read_file',
        executionCallId: `execution-${index}`,
        modelMessageId: `model-${index}`,
        partIndex: 0,
        ordinal: index,
        inputDigest: digest,
        outcomeSource: 'runtime',
        state: 'settled',
        outcomeRef,
        consumed: true,
      });
      bindings.push({
        executionCallId: `execution-${index}`,
        invocationBindingId: `binding-${index}`,
        capabilityVersion: 'capability',
        policyVersion: 'policy',
        mediaVersion: null,
        state: 'committed',
        progressCursor: null,
      });
    }
    current = {
      ...initial,
      identity: {
        ...initial.identity,
        checkpointId: `checkpoint-${count}`,
        coveredSequence: count,
        previousCheckpointId: current.identity.checkpointId,
      },
      resume: { ...initial.resume, throughSequence: count },
      continuation: { phase: 'results_ready', pendingEventIds: [] },
      attempt: {
        attemptId: 'attempt',
        routeRef,
        capabilityRef: null,
        samplingRef: null,
        outputState: 'output_committed',
        usageRef: null,
        budgetConsumed: 0,
      },
      tools: { batchId: 'batch', items: [...items] },
      runtime: { bindings: [...bindings] },
    };
    const prepared = await codec.prepare(current, currentRef);
    const ref = await resources.publish('managed-checkpoint', prepared.bytes);
    const census = await http.commitResources([ref]);
    maximumCensus = Math.max(maximumCensus, census.length);
    maximumRoot = Math.max(maximumRoot, prepared.bytes.byteLength);
    http.releaseCommitted(census);
    codec.remember(ref, prepared);
    currentRef = ref;
    return { ref, prepared, census };
  }
  return {
    resources,
    saved,
    codec,
    grow,
    items,
    bindings,
    initial,
    routeRef,
    current: () => current,
    currentRef: () => currentRef!,
    maxima: () => ({ census: maximumCensus, root: maximumRoot }),
  };
}

describe('Managed checkpoint history', () => {
  // 【補足】32 件ずつ 2560 件までツール項目を増やしても:
  // - 論理的なチェックポイント（全項目インライン）は 1MiB を超え、従来の v1 パーサーでは扱えない大きさになる
  // - それでも 1 回のコミットで送るリソース数は 40 未満、ルートは 64KiB 未満に収まる（増分的に送るだけ）
  // - ルートには直近 32 件だけが残り、2528 件（= 79 ページ × 32 件）が履歴ページに移る
  // - 各ページは CHECKPOINT_HISTORY_PAGE_BYTES（48KiB）以下
  // - キャッシュを持たない新しいインスタンス（cold）で読み直しても、元の論理チェックポイントと一致する
  // 第 3 引数の 30_000 はテストのタイムアウト（ミリ秒）。
  it('retains histories beyond both old limits with bounded physical roots and incremental census', async () => {
    const f = await fixture();
    for (let count = 32; count <= 2560; count += 32) await f.grow(count);
    const logical = f.current();
    expect(encodeHarnessCheckpointV1(logical).byteLength).toBeGreaterThan(
      1024 * 1024,
    );
    expect(() =>
      parseHarnessCheckpointV1(encodeHarnessCheckpointV1(logical)),
    ).toThrow();
    expect(f.maxima().census).toBeLessThan(40);
    expect(f.maxima().root).toBeLessThan(64 * 1024);
    const root = JSON.parse(f.saved.get(f.currentRef().resourceId)!.toString());
    expect(root.tools.items).toHaveLength(32);
    expect(root.history.toolCount).toBe(2528);
    const pages = [...f.saved.values()].filter((bytes) =>
      bytes.includes(
        Buffer.from('"storageProfile":"managed-checkpoint-history/1"'),
      ),
    );
    expect(pages).toHaveLength(79);
    expect(
      pages.every((bytes) => bytes.length <= CHECKPOINT_HISTORY_PAGE_BYTES),
    ).toBe(true);
    const cold = new ManagedCheckpointHistory(f.resources);
    const restored = await cold.read(f.currentRef());
    expect(restored.checkpoint).toEqual(logical);
    expect(restored.checkpoint.tools?.items[0]).toEqual(f.items[0]);
    for (const tool of restored.checkpoint.tools!.items) {
      expect(await f.resources.read(tool.outcomeRef!)).toEqual(
        f.saved.get(tool.outcomeRef!.resourceId),
      );
    }
  }, 30_000);

  // 【補足】実行中（in_progress）や、結果が出たがまだモデルに渡していない（consumed: false）呼び出しは
  // ページへ移さずルートの末尾にそのまま残し、読み戻したときに元の実行対応（execution mapping）が
  // 復元されることを確認する。再開時にこれらの呼び出しを続きから処理するために必要。
  it('keeps pending and unconsumed calls inline and restores their original execution mapping', async () => {
    const f = await fixture();
    for (let count = 32; count <= 192; count += 32) await f.grow(count);
    const prior = f.current();
    const item: HarnessToolItem = {
      ...f.items[0],
      functionCallId: 'pending-call',
      executionCallId: 'pending-execution',
      modelMessageId: 'pending-model',
      ordinal: 192,
      state: 'in_progress',
      consumed: false,
      outcomeRef: null,
    };
    const binding: HarnessRuntimeBinding = {
      ...f.bindings[0],
      executionCallId: item.executionCallId,
      invocationBindingId: 'pending-binding',
      state: 'dispatch',
    };
    const pending: HarnessCheckpointV1 = {
      ...prior,
      continuation: { phase: 'await_runtime', pendingEventIds: [] },
      tools: { ...prior.tools!, items: [...prior.tools!.items, item] },
      runtime: { bindings: [...prior.runtime!.bindings, binding] },
    };
    const prepared = await f.codec.prepare(pending, f.currentRef());
    expect(JSON.parse(prepared.bytes.toString()).tools.items.at(-1)).toEqual(
      item,
    );
    const ref = await f.resources.publish('managed-checkpoint', prepared.bytes);
    expect(await readHarnessCheckpoint(f.resources, ref)).toEqual(pending);
    const unconsumed: HarnessCheckpointV1 = {
      ...pending,
      continuation: { phase: 'results_ready', pendingEventIds: [] },
      tools: {
        ...pending.tools!,
        items: [
          ...prior.tools!.items,
          { ...item, state: 'settled', outcomeRef: f.items[0].outcomeRef },
        ],
      },
      runtime: {
        bindings: [
          ...prior.runtime!.bindings,
          { ...binding, state: 'settled' },
        ],
      },
    };
    const settled = await f.codec.prepare(unconsumed, f.currentRef());
    expect(
      JSON.parse(settled.bytes.toString()).tools.items.at(-1).consumed,
    ).toBe(false);
  });

  // 【補足】アーカイブ済みの先頭部分（committed prefix）を書き換えたチェックポイントの prepare は拒否され、
  // しかも新しいページを publish する前に拒否されること（saved の件数が変わらない）を確認する。
  it('refuses historical-prefix substitution before publishing another page', async () => {
    const f = await fixture();
    await f.grow(32);
    await f.grow(64);
    const prior = f.current();
    const count = f.saved.size;
    await expect(
      f.codec.prepare(
        {
          ...prior,
          tools: {
            ...prior.tools!,
            items: [
              { ...prior.tools!.items[0], toolName: 'substitution' },
              ...prior.tools!.items.slice(1),
            ],
          },
        },
        f.currentRef(),
      ),
    ).rejects.toThrow('committed prefix');
    expect(f.saved.size).toBe(count);
  });

  // 【補足】ランタイムのバインディング群が無い（runtime: null）オーケストレーション由来の結果でも
  // ページ化でき、同じ内容で再度 prepare すると既存の履歴ページ参照を再利用する（重複 publish しない）ことを確認する。
  it('reuses paged orchestration receipts without a Runtime binding group', async () => {
    const f = await fixture();
    await f.grow(64);
    const logical: HarnessCheckpointV1 = {
      ...f.current(),
      runtime: null,
      tools: {
        ...f.current().tools!,
        items: f.items.map((item) => ({
          ...item,
          outcomeSource: 'orchestration',
        })),
      },
    };
    const prepared = await f.codec.prepare(logical);
    const ref = await f.resources.publish('managed-checkpoint', prepared.bytes);
    f.codec.remember(ref, prepared);
    const next = await f.codec.prepare(logical, ref);
    expect(next.history?.ref).toEqual(prepared.history?.ref);
    expect(await readHarnessCheckpoint(f.resources, ref)).toEqual(logical);
  });

  // 【補足】prepare しただけでコミット（remember）していない履歴は採用されず、
  // read は直前にコミットしたチェックポイントを返し続けることを確認する（コミット前の状態の漏れ防止）。
  it('does not adopt a prepared but uncommitted history root', async () => {
    const f = await fixture();
    await f.grow(32);
    const ref = f.currentRef();
    const prior = f.current();
    const proposed = {
      ...prior,
      tools: {
        ...prior.tools!,
        items: [
          ...prior.tools!.items,
          ...prior.tools!.items.map((item, i) => ({
            ...item,
            functionCallId: `next-call-${i}`,
            executionCallId: `next-execution-${i}`,
            ordinal: i + 32,
          })),
        ],
      },
    };
    const staged = await f.codec.prepare(proposed, ref);
    expect(staged.history).toBeDefined();
    expect((await f.codec.read(ref)).checkpoint).toEqual(prior);
  });

  // 【補足】安全性と後方互換の検証:
  // 1. 32 件ではページ化されず、従来の parseHarnessCheckpointV1 で読める（インライン v1 互換）
  // 2. 64 件でページ化されたルートは v1 パーサーでは読めない（形式が異なる）
  // 3. ページの中身を壊すとダイジェスト（SHA-256）不一致で読み込みが失敗する
  // 4. 別テナントのセッションキーを持つページを差し込んだルートは 'another Session' で拒否される
  // 5. 未消費（consumed: false）の項目を含むページはページとして不正
  // 最後に、ページ参照のダイジェストが元バイト列の SHA-256 と一致することも確認する。
  it('blocks corrupt or cross-scope pages and preserves inline v1 compatibility', async () => {
    const f = await fixture();
    const inline = await f.grow(32);
    expect(parseHarnessCheckpointV1(inline.prepared.bytes)).toEqual(
      f.current(),
    );
    const paged = await f.grow(64);
    expect(() => parseHarnessCheckpointV1(paged.prepared.bytes)).toThrow();
    const root = JSON.parse(paged.prepared.bytes.toString());
    const pageRef = root.history.ref as ManagedSessionDurableRef;
    const original = f.saved.get(pageRef.resourceId)!;
    f.saved.set(pageRef.resourceId, Buffer.from('corrupt'));
    await expect(readHarnessCheckpoint(f.resources, paged.ref)).rejects.toThrow(
      'digest',
    );
    const page = JSON.parse(original.toString());
    page.sessionKey.tenantId = 'another-tenant';
    root.history.ref = await f.resources.publish(
      CHECKPOINT_HISTORY_KIND,
      Buffer.from(JSON.stringify(page)),
    );
    const forged = await f.resources.publish(
      'managed-checkpoint',
      Buffer.from(JSON.stringify(root)),
    );
    await expect(readHarnessCheckpoint(f.resources, forged)).rejects.toThrow(
      'another Session',
    );
    page.items[0].consumed = false;
    expect(() =>
      checkpointHistoryPage(Buffer.from(JSON.stringify(page))),
    ).toThrow('unconsumed');
    expect(createHash('sha256').update(original).digest('hex')).toBe(
      pageRef.digest,
    );
  });
});
