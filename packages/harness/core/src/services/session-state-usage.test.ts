/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import type { SessionStateKeyProvider } from './session-state-crypto.js';
import { SessionStateStore } from './session-state-store.js';
import {
  SESSION_USAGE_SEGMENT_KEY,
  attachRequestUsageBilling,
  bindSessionCreditsPersistence,
  clearSessionCredits,
  flushSessionUsage,
  getRequestUsageBilling,
  getSessionCreditsSnapshot,
  getRequestCredits,
  linkRequestMeteringId,
  loadLatestSessionUsage,
  loadSessionCreditsSnapshot,
  recordCompletedRequest,
  recordSessionUsage,
  recordSessionUsageInMemory,
} from './session-state-usage.js';

// 【補足】このファイルの役割: session-state-usage.ts の単体テスト。
// このモジュールは LLM 呼び出しごとのトークン使用量（usage）とクレジット（課金額）を
// 1. メモリ上に集計し（recordSessionUsageInMemory / recordCompletedRequest）、
// 2. まとめてセッション状態ファイルの暗号化セグメント 's0' に書き出し（flushSessionUsage）、
// 3. セッション再開時に読み戻す（loadLatestSessionUsage / bindSessionCreditsPersistence）。
// 'latest'（直近 1 リクエストの使用量）は再開後のコンテキスト長計算の基準（anchor）に、
// 'total' は累計表示に使われる。ここでは集計値・重複排除・失敗時の再試行・
// ディスク上に中身が漏れないことなどを検証する。
//
// 【補足】テスト用の固定鍵プロバイダー（環境に依存しない 32 バイト鍵を返す）。
class StaticSessionStateKeyProvider implements SessionStateKeyProvider {
  async getMasterKey(): Promise<Buffer> {
    return Buffer.alloc(32, 9);
  }
}

describe('session state usage', () => {
  // 【補足】tempDir は一時的な設定ホーム。実ユーザーのディレクトリを汚さないため毎回作り直す。
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'test-session-state-usage-'),
    );
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  // 【補足】同じセッションを指す新しいストアを作る。別インスタンスで読み直すと
  // 「ディスクに保存された内容」だけを検証できる。
  function createStore(): SessionStateStore {
    return new SessionStateStore({
      projectRoot: '/workspace/demo',
      sessionId: 'session-private',
      configHomeDir: tempDir,
      keyProvider: new StaticSessionStateKeyProvider(),
    });
  }

  // 【補足】2 回の使用量を記録したとき、's0' には直近値 latest（150/30/7）と累計 total（250/50/7）
  // だけが保存され、旧形式の cumulative は持たないことを確認する。
  // 【推測】会話ログ（transcript）から usage を取り除いても、再開時のトークン数計算に必要な
  // 最小限の基準値だけを残す設計。
  it('stores only the latest usage anchor needed after transcript redaction', async () => {
    const firstUsage = cloneUsage();
    firstUsage.input_tokens = 100;
    firstUsage.output_tokens = 20;
    const secondUsage = cloneUsage();
    secondUsage.input_tokens = 150;
    secondUsage.output_tokens = 30;
    secondUsage.cache_read_input_tokens = 7;

    const store = createStore();
    await recordSessionUsage(
      store,
      firstUsage,
      new Date('2026-04-24T00:00:00.000Z'),
    );
    await recordSessionUsage(
      store,
      secondUsage,
      new Date('2026-04-24T00:00:01.000Z'),
    );

    const latest = await loadLatestSessionUsage(createStore());
    expect(latest?.input_tokens).toBe(150);
    expect(latest?.output_tokens).toBe(30);

    const segment = await createStore().getSegment(SESSION_USAGE_SEGMENT_KEY);
    expect(segment).toMatchObject({
      updatedAt: '2026-04-24T00:00:01.000Z',
      latest: {
        input_tokens: 150,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 7,
        output_tokens: 30,
      },
      total: {
        input_tokens: 250,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 7,
        output_tokens: 50,
      },
    });
    expect(segment).not.toHaveProperty('cumulative');
  });

  // 【補足】latest に紐づくリクエスト ID（request_id）が保存・読み戻しで保持され、
  // メモリ記録 → flush 後は新しい ID に更新されることを確認する。
  // 再開時に「どの応答の使用量か」を照合するために使われる。
  it('preserves the latest response ID through private usage persistence', async () => {
    const store = createStore();
    const usage = {
      ...cloneUsage(),
      input_tokens: 100,
      output_tokens: 20,
      request_id: 'request-before-flush',
    };
    await recordSessionUsage(store, usage);
    expect((await loadLatestSessionUsage(store))?.request_id).toBe(
      'request-before-flush',
    );
    recordSessionUsageInMemory(store, {
      ...usage,
      request_id: 'request-after-flush',
    });
    await flushSessionUsage(store);
    expect((await loadLatestSessionUsage(createStore()))?.request_id).toBe(
      'request-after-flush',
    );
  });

  // 【補足】暗号化有効時は、ファイル本文に 'usage' や 'input_tokens' などのフィールド名すら
  // 平文で出ないこと（セグメントキーは 's0' という意味の分からない短い名前）。
  // 旧形式の暗号化フィールド名（ciphertext 等）も使わないことを確認する。
  it('does not expose metering field names on disk', async () => {
    const usage = cloneUsage();
    usage.input_tokens = 100;
    usage.output_tokens = 20;

    const store = createStore();
    await recordSessionUsage(store, usage);

    const raw = await fs.readFile(store.getSessionStatePath(), 'utf8');
    expect(raw).toContain(SESSION_USAGE_SEGMENT_KEY);
    expect(raw).not.toContain('usage');
    expect(raw).not.toContain('input_tokens');
    expect(raw).not.toContain('encryptedSegments');
    expect(raw).not.toContain('ciphertext');
    expect(raw).not.toContain('"alg"');
    expect(raw).not.toContain('"kid"');
    expect(raw).not.toContain('"aad"');
  });

  // 【補足】暗号化を無効にした場合は平文で保存されるが、保存対象はトークン数カウンター等に
  // 限られ、service_tier や request_id などの余計なフィールドは書き出さないことを確認する。
  it('can expose metering fields on disk when private segment encryption is disabled', async () => {
    const usage = cloneUsage();
    usage.input_tokens = 100;
    usage.output_tokens = 20;

    const store = new SessionStateStore({
      projectRoot: '/workspace/demo',
      sessionId: 'session-private',
      configHomeDir: tempDir,
      keyProvider: new StaticSessionStateKeyProvider(),
      encryptPrivateSegments: false,
    });
    await recordSessionUsage(store, usage);

    const raw = await fs.readFile(store.getSessionStatePath(), 'utf8');
    expect(raw).toContain(SESSION_USAGE_SEGMENT_KEY);
    expect(raw).toContain('input_tokens');
    expect(raw).toContain('output_tokens');
    expect(raw).toContain('total');
    expect(raw).not.toContain('service_tier');
    expect(raw).not.toContain('server_tool_use');
    expect(raw).not.toContain('inference_geo');
    expect(raw).not.toContain('iterations');
    expect(raw).not.toContain('speed');
    expect(raw).not.toContain('request_id');
    expect(raw).toContain('"items": {}');
  });

  // 【補足】メモリに 3 回記録してから 1 回だけ flush した場合、latest は最後の 1 件、
  // total は 3 件の合計になること。毎リクエストでディスクに書かずにまとめて書く設計の確認。
  it('multi-record + flush persists latest as last event and total as sum', async () => {
    const store = createStore();

    const usage1 = cloneUsage();
    usage1.input_tokens = 100;
    usage1.output_tokens = 20;

    const usage2 = cloneUsage();
    usage2.input_tokens = 200;
    usage2.output_tokens = 40;

    const usage3 = cloneUsage();
    usage3.input_tokens = 300;
    usage3.output_tokens = 60;
    usage3.cache_read_input_tokens = 5;

    recordSessionUsageInMemory(store, usage1);
    recordSessionUsageInMemory(store, usage2);
    recordSessionUsageInMemory(store, usage3);

    await flushSessionUsage(store, new Date('2026-05-01T00:00:00.000Z'));

    const segment = await createStore().getSegment(SESSION_USAGE_SEGMENT_KEY);
    expect(segment).toMatchObject({
      updatedAt: '2026-05-01T00:00:00.000Z',
      latest: {
        input_tokens: 300,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 5,
        output_tokens: 60,
      },
      total: {
        input_tokens: 600,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 5,
        output_tokens: 120,
      },
    });
  });

  // 【補足】未保存の変更がない（clean）状態で再度 flush しても store.update が呼ばれない
  // （無駄なディスク書き込みをしない）ことを vi.spyOn で確認する。
  it('idempotent flush does not write when cache is clean', async () => {
    const store = createStore();

    const usage = cloneUsage();
    usage.input_tokens = 50;
    usage.output_tokens = 10;

    recordSessionUsageInMemory(store, usage);
    await flushSessionUsage(store);

    const updateSpy = vi.spyOn(store, 'update');
    await flushSessionUsage(store);
    expect(updateSpy).not.toHaveBeenCalled();
    updateSpy.mockRestore();
  });

  // 【補足】latest は「最後のリクエスト単体の値」であり、未保存分の合計（差分の累積）ではないこと。
  // 合計を返してしまうと再開時のコンテキスト長が過大に見積もられる。
  it('loadLatestSessionUsage returns last individual usage after flush (not cumulative delta)', async () => {
    const store = createStore();

    const usage1 = cloneUsage();
    usage1.input_tokens = 100;
    usage1.output_tokens = 20;

    const usage2 = cloneUsage();
    usage2.input_tokens = 150;
    usage2.output_tokens = 30;
    usage2.cache_read_input_tokens = 7;

    recordSessionUsageInMemory(store, usage1);
    recordSessionUsageInMemory(store, usage2);
    await flushSessionUsage(store);

    const latest = await loadLatestSessionUsage(createStore());
    expect(latest?.input_tokens).toBe(150);
    expect(latest?.output_tokens).toBe(30);
    expect(latest?.cache_read_input_tokens).toBe(7);
  });

  // 【補足】flush の書き込みが失敗（例: ディスクフル）しても、メモリ上の未保存累計は捨てずに保持され、
  // 次のターンの flush で合わせて書き込まれる（100+200+50=350）ことを確認する。
  // mockRejectedValueOnce で 1 回だけ update を失敗させている。
  it('flush failure preserves totalDelta for retry on next turn', async () => {
    const store = createStore();

    const usage1 = cloneUsage();
    usage1.input_tokens = 100;
    usage1.output_tokens = 20;

    const usage2 = cloneUsage();
    usage2.input_tokens = 200;
    usage2.output_tokens = 40;

    recordSessionUsageInMemory(store, usage1);
    recordSessionUsageInMemory(store, usage2);

    const updateSpy = vi.spyOn(store, 'update');
    updateSpy.mockRejectedValueOnce(new Error('disk full'));

    await expect(flushSessionUsage(store)).rejects.toThrow('disk full');

    updateSpy.mockRestore();

    const usage3 = cloneUsage();
    usage3.input_tokens = 50;
    usage3.output_tokens = 10;

    recordSessionUsageInMemory(store, usage3);
    await flushSessionUsage(store, new Date('2026-05-01T01:00:00.000Z'));

    const segment = await createStore().getSegment(SESSION_USAGE_SEGMENT_KEY);
    expect(segment).toMatchObject({
      latest: {
        input_tokens: 50,
        output_tokens: 10,
      },
      total: {
        input_tokens: 350,
        output_tokens: 70,
      },
    });
  });

  // 【補足】既にディスクに保存済みの total（500/100）に、新しい差分（80/15）が加算されること。
  // 上書きしてしまうと再開前の累計が失われる。
  it('flushSessionUsage accumulates onto existing persisted total', async () => {
    const store = createStore();

    const preExisting = cloneUsage();
    preExisting.input_tokens = 500;
    preExisting.output_tokens = 100;
    await recordSessionUsage(store, preExisting);

    const delta = cloneUsage();
    delta.input_tokens = 80;
    delta.output_tokens = 15;

    recordSessionUsageInMemory(store, delta);
    await flushSessionUsage(store, new Date('2026-05-02T00:00:00.000Z'));

    const segment = await createStore().getSegment(SESSION_USAGE_SEGMENT_KEY);
    expect(segment).toMatchObject({
      latest: {
        input_tokens: 80,
        output_tokens: 15,
      },
      total: {
        input_tokens: 580,
        output_tokens: 115,
      },
    });
  });

  // 【補足】一度も記録していないストアの flush は何も書かない（早期 return の高速経路）。
  it('empty cache fast-path does not call store.update', async () => {
    const store = createStore();
    const updateSpy = vi.spyOn(store, 'update');

    await flushSessionUsage(store);

    expect(updateSpy).not.toHaveBeenCalled();
    updateSpy.mockRestore();
  });

  // 【補足】クレジット集計の規則を検証する。
  // - 同じ requestId の 2 回目は false を返し、金額（100）も加算しない（重複排除）。
  // - billable: false のリクエストは記録自体は成功（true）するが、クレジットは 0 として扱う。
  //   「課金対象か」はサーバーが返す billable が最終判断（authoritative）であるため。
  // - getRequestCredits() はセッション ID ごとに分離され、他セッションや未知 ID では undefined。
  it('uses billable as the authoritative credits gate and deduplicates request IDs', () => {
    const sessionId = 'credits-billable';
    clearSessionCredits(sessionId);

    expect(
      recordCompletedRequest({
        sessionId,
        requestId: 'request-1',
        model: 'qwen3-coder-plus',
        usage: {
          billable: true,
          credits: 1.25,
        },
      }),
    ).toBe(true);
    expect(
      recordCompletedRequest({
        sessionId,
        requestId: 'request-1',
        model: 'qwen3-coder-plus',
        usage: {
          billable: true,
          credits: 100,
        },
      }),
    ).toBe(false);
    expect(
      recordCompletedRequest({
        sessionId,
        requestId: 'request-2',
        model: 'qwen3-coder-plus',
        usage: {
          billable: false,
          credits: 9,
        },
      }),
    ).toBe(true);

    expect(getSessionCreditsSnapshot(sessionId)).toEqual({
      observed: true,
      totalCredits: 1.25,
      byModel: {
        'qwen3-coder-plus': { credits: 1.25 },
      },
    });
    expect(getRequestCredits(sessionId, 'request-1')).toBe(1.25);
    expect(getRequestCredits(sessionId, 'request-2')).toBe(0);
    expect(getRequestCredits(sessionId, 'unknown')).toBeUndefined();
    expect(getRequestCredits('other-session', 'request-1')).toBeUndefined();
  });

  // 【補足】論理リクエスト ID と物理リクエスト ID の対応付けを検証する。
  // キューイングやリトライで実際に送信されたリクエスト（物理 ID）が変わることがあるため、
  // linkRequestMeteringId() で「論理 ID → 最終的に確定した物理 ID」を結び、
  // どちらの ID からでも同じ課金情報（credits / original_credits / billable）を引けるようにする。
  // attachRequestUsageBilling() はその情報を usage オブジェクトに書き込む。
  // NaN や Infinity のような有限でない金額は保存せず捨てることも確認している。
  it('retains full request billing and follows the settled physical request id', () => {
    const sessionId = 'credits-transcript';
    clearSessionCredits(sessionId);

    recordCompletedRequest({
      sessionId,
      requestId: 'physical-2',
      model: 'qwen3-coder-plus',
      usage: {
        billable: true,
        credits: 1.25,
        originalCredits: 2.5,
      },
    });
    linkRequestMeteringId(sessionId, 'logical', 'physical-2');

    expect(getRequestUsageBilling(sessionId, 'logical')).toEqual({
      credits: 1.25,
      original_credits: 2.5,
      billable: true,
    });
    expect(getRequestUsageBilling(sessionId, 'physical-2')).toEqual({
      credits: 1.25,
      original_credits: 2.5,
      billable: true,
    });
    expect(getRequestUsageBilling(sessionId, 'unknown')).toBeUndefined();
    expect(getRequestUsageBilling('other-session', 'logical')).toBeUndefined();

    const usage = cloneUsage();
    attachRequestUsageBilling(usage, sessionId, 'logical');
    expect(usage.credits).toBe(1.25);
    expect(usage.original_credits).toBe(2.5);
    expect(usage.billable).toBe(true);

    recordCompletedRequest({
      sessionId,
      requestId: 'non-finite',
      model: 'qwen3-coder-plus',
      usage: {
        billable: false,
        credits: Number.NaN,
        originalCredits: Number.POSITIVE_INFINITY,
      },
    });
    expect(getRequestUsageBilling(sessionId, 'non-finite')).toEqual({
      billable: false,
    });
  });

  // 【補足】billable と credits の両方がそろっていない不完全な課金情報は、
  // クレジット合計に推測で加算しない（false を返し observed も false のまま）。
  // ただし受け取った個々のフィールドはリクエスト単位の課金情報としては保持される。
  it('does not estimate incomplete billing usage', () => {
    const sessionId = 'credits-incomplete';
    clearSessionCredits(sessionId);

    expect(
      recordCompletedRequest({
        sessionId,
        requestId: 'missing-billable',
        model: 'qwen3-coder-plus',
        usage: {
          credits: 1,
        },
      }),
    ).toBe(false);
    expect(
      recordCompletedRequest({
        sessionId,
        requestId: 'missing-credits',
        model: 'qwen3-coder-plus',
        usage: {
          billable: true,
        },
      }),
    ).toBe(false);
    expect(
      recordCompletedRequest({
        sessionId,
        requestId: 'original-only',
        model: 'qwen3-coder-plus',
        usage: {
          originalCredits: 2,
        },
      }),
    ).toBe(false);

    expect(getRequestUsageBilling(sessionId, 'missing-billable')).toEqual({
      credits: 1,
    });
    expect(getRequestUsageBilling(sessionId, 'missing-credits')).toEqual({
      billable: true,
    });
    expect(getRequestUsageBilling(sessionId, 'original-only')).toEqual({
      original_credits: 2,
    });
    expect(getSessionCreditsSnapshot(sessionId)).toEqual({
      observed: false,
      totalCredits: 0,
      byModel: {},
    });
  });

  // 【補足】リトライで別 ID になった各試行は、それぞれ完全な課金情報があれば別々に計上される
  // （0.4 + 0.6 = 1）。失敗した試行でも実際に課金されていれば数える必要があるため。
  it('counts retry attempts independently only when each has complete billing usage', () => {
    const sessionId = 'credits-retry';
    clearSessionCredits(sessionId);

    recordCompletedRequest({
      sessionId,
      requestId: 'attempt-1',
      model: 'qwen3-coder-plus',
      usage: {
        billable: true,
        credits: 0.4,
      },
    });
    recordCompletedRequest({
      sessionId,
      requestId: 'attempt-2',
      model: 'qwen3-coder-plus',
      usage: {
        billable: true,
        credits: 0.6,
      },
    });

    expect(getSessionCreditsSnapshot(sessionId).totalCredits).toBe(1);
  });

  // 【補足】bindSessionCreditsPersistence() でストアに結びつけ、記録→flush→解除した後、
  // メモリを消して新しいストアで再バインドすると、ディスクの 's0' からクレジットが
  // 復元（hydrate）されることを確認する。セッション再開（/resume）時の動作に相当する。
  it('persists and hydrates session credits through the encrypted s0 segment', async () => {
    const sessionId = 'session-private';
    clearSessionCredits(sessionId);
    const store = createStore();
    const dispose = await bindSessionCreditsPersistence(sessionId, store);

    recordCompletedRequest({
      sessionId,
      requestId: 'persisted-request',
      model: 'qwen3-coder-plus',
      usage: {
        billable: true,
        credits: 2.125,
      },
    });
    await flushSessionUsage(store);
    await dispose();

    clearSessionCredits(sessionId);
    const resumedStore = createStore();
    const disposeResumed = await bindSessionCreditsPersistence(
      sessionId,
      resumedStore,
    );

    expect(getSessionCreditsSnapshot(sessionId)).toEqual({
      observed: true,
      totalCredits: 2.125,
      byModel: {
        'qwen3-coder-plus': { credits: 2.125 },
      },
    });
    await disposeResumed();
  });

  // 【補足】loadSessionCreditsSnapshot() は保存済みクレジットを読むだけの関数で、
  // 1. ストアが null なら「未観測・0」を返す。
  // 2. 's0' にクレジットがあれば historyIncomplete も含めてそのまま返す。
  // 3. メモリ上のグローバル集計（getSessionCreditsSnapshot）は変更しない。
  // 【推測】セッション一覧表示など、現在のセッションに影響を与えずに過去セッションを覗く用途。
  it('loads persisted session credits read-only via loadSessionCreditsSnapshot without mutating memory', async () => {
    const sessionId = 'credits-readonly-load';
    clearSessionCredits(sessionId);

    expect(await loadSessionCreditsSnapshot(null)).toEqual({
      observed: false,
      totalCredits: 0,
      byModel: {},
    });

    const store = createStore();
    await store.setSegment(SESSION_USAGE_SEGMENT_KEY, {
      updatedAt: '2026-11-17T00:00:00.000Z',
      historyIncomplete: true,
      total: {
        input_tokens: 1,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: 1,
      },
      credits: {
        total: 0.75,
        byModel: { 'qwen3-coder-plus': { credits: 0.75 } },
      },
    });

    expect(await loadSessionCreditsSnapshot(store)).toEqual({
      observed: true,
      historyIncomplete: true,
      totalCredits: 0.75,
      byModel: { 'qwen3-coder-plus': { credits: 0.75 } },
    });
    expect(getSessionCreditsSnapshot(sessionId)).toEqual({
      observed: false,
      totalCredits: 0,
      byModel: {},
    });
  });

});
