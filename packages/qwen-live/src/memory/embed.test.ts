/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_MEMORY_CONFIG } from './config.js';
import {
  EmbeddingBackfiller,
  EmbeddingClient,
  normalizeVector,
  searchVectors,
} from './embed.js';

// 【補足】このファイルの役割: 記憶検索のベクトル検索部分（memory/embed.ts）のテスト。
// - EmbeddingClient: OpenAI 互換 /embeddings API でテキストをベクトル化する（クエリ用 LRU キャッシュ付き）
// - searchVectors(): 保存済みベクトルとのコサイン類似度で上位を返す
// - EmbeddingBackfiller: 会話セグメントのベクトルを裏で順に作って保存するキュー
// 埋め込み API が失敗しても全文検索（FTS）だけで検索を続けられるよう、失敗は例外ではなく null で返す設計。
// テストでは fetch を vi.fn で差し替え、実際の HTTP 通信なしに応答・失敗・無応答を再現する。

// 【補足】OpenAI 互換の埋め込み API 応答（{ data: [{ index, embedding }] }）を模した Response を作るヘルパー。
function response(vectors: number[][]): Response {
  return new Response(
    JSON.stringify({
      data: vectors.map((embedding, index) => ({ index, embedding })),
    }),
    { status: 200 },
  );
}

describe('EmbeddingClient', () => {
  // 【補足】作成したクライアントを記録し、afterEach で close() する（タイマーや保留中リクエストを残さない）。
  // フェイクタイマーを使ったテストの後始末として、本物のタイマーに戻す。
  const clients: EmbeddingClient[] = [];
  afterEach(() => {
    for (const client of clients.splice(0)) client.close();
    vi.useRealTimers();
  });
  function create(
    fetcher: typeof fetch,
    config = DEFAULT_MEMORY_CONFIG.retrieve,
  ): EmbeddingClient {
    const client = new EmbeddingClient({
      config,
      connection: { baseUrl: 'https://example.invalid/v1', apiKey: 'test-key' },
      fetch: fetcher,
    });
    clients.push(client);
    return client;
  }

  // 【補足】3 つのことを確認する:
  // 1. ベクトルは長さ 1 に正規化される（[3, 4] → [0.6, 0.8]）
  // 2. クエリは空白を正規化してからキャッシュする（' a  b ' と 'a b' は同じキー → 2 回目は API を呼ばない）
  // 3. キャッシュ容量（cacheSize: 1）を超えると古いものから捨てる LRU（Least Recently Used）方式
  //    → 'other' を入れると 'a b' が追い出され、再度 API が呼ばれる（合計 3 回）
  // 最後に、送信されたリクエスト本文が { model, input: [正規化済みテキスト] } であることを確認する。
  it('normalizes vectors and caches whitespace-normalized queries with bounded LRU', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => response([[3, 4]]));
    const client = create(fetcher, {
      ...DEFAULT_MEMORY_CONFIG.retrieve,
      cacheSize: 1,
    });
    expect((await client.embedQuery(' a  b '))?.[0]).toBeCloseTo(0.6);
    expect((await client.embedQuery('a b'))?.[1]).toBeCloseTo(0.8);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await client.embedQuery('other');
    await client.embedQuery('a b');
    expect(fetcher).toHaveBeenCalledTimes(3);
    const request = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
    expect(request).toEqual({ model: 'text-embedding-v4', input: ['a b'] });
  });

  // 【補足】無駄な API 呼び出しをしないケースを確認する:
  // ベクトル検索が無効（useVector: false）、API キーが無い（available が false）、クエリが空白だけ。
  // いずれも null（文書の場合は要素ごとに null）を返し、fetch は一度も呼ばれない。
  it('makes no requests when disabled, blank or missing credentials', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const disabled = create(fetcher, {
      ...DEFAULT_MEMORY_CONFIG.retrieve,
      useVector: false,
    });
    expect(await disabled.embedQuery('query')).toBeNull();
    expect(await disabled.embedDocuments(['text'])).toEqual([null]);
    await disabled.warmUp();
    const missing = new EmbeddingClient({
      connection: { baseUrl: 'https://example.invalid/v1' },
      fetch: fetcher,
    });
    clients.push(missing);
    expect(missing.available).toBe(false);
    expect(await missing.embedQuery('query')).toBeNull();
    expect(await create(fetcher).embedQuery('   ')).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });

  // 【補足】失敗時は例外を投げず null で「機能を落として続行（degrade）」することを確認する。
  // 順に: 429 エラー / ゼロベクトル（正規化できない）/ 壊れた JSON / 1 件のクエリに 2 本のベクトル（件数不一致）。
  // normalizeVector も NaN や無限大を含むベクトルを null にする。
  it('degrades on HTTP errors or malformed vectors instead of throwing', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response('private error details', { status: 429 }),
      )
      .mockResolvedValueOnce(response([[0, 0]]))
      .mockResolvedValueOnce(new Response('{bad json'))
      .mockResolvedValueOnce(
        response([
          [1, 0],
          [0, 1],
        ]),
      );
    const client = create(fetcher);
    for (let index = 0; index < 4; index++)
      expect(await client.embedQuery(`q${index}`)).toBeNull();
    expect(normalizeVector([Number.NaN])).toBeNull();
    expect(normalizeVector([Number.POSITIVE_INFINITY])).toBeNull();
  });

  // 【補足】fetch が永遠に応答しなくても、クエリ用タイムアウト（既定 timeoutMs = 400ms）で
  // null を返し、AbortSignal（中断シグナル）で通信も中断することを確認する。
  // 会話中の検索は応答速度が重要なので、遅い埋め込み API に足を引っ張られないための仕組み。
  // vi.useFakeTimers() と advanceTimersByTimeAsync() で、実際に待たずに時間を進めている。
  it('applies a hard query deadline even to an unresponsive transport', async () => {
    vi.useFakeTimers();
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(() => new Promise<Response>(() => {}));
    const client = create(fetcher);
    const pending = client.embedQuery('query');
    await vi.advanceTimersByTimeAsync(400);
    expect(await pending).toBeNull();
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  // 【補足】文書（セグメント）の埋め込みは裏で行うので、より長いタイムアウト（backfillTimeoutMs = 10 秒）を使う。
  // 500ms 経過しても中断されていないことを確認する（クエリ用の 400ms なら中断済みのはず）。
  // また、API 応答の data は順不同で返ることがあるので index で並べ直し、
  // 空文字の文書は API に送らず null を入れて元の位置関係を保つことを確認する。
  it('gives document backfill the longer budget and reorders results by index', async () => {
    vi.useFakeTimers();
    let resolve: (value: Response) => void = () => {};
    const fetcher = vi.fn<typeof fetch>().mockImplementation(
      () =>
        new Promise<Response>((done) => {
          resolve = done;
        }),
    );
    const client = create(fetcher);
    const pending = client.embedDocuments(['first', '', 'second']);
    await vi.advanceTimersByTimeAsync(500);
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    resolve(
      new Response(
        JSON.stringify({
          data: [
            { index: 1, embedding: [0, 1] },
            { index: 0, embedding: [1, 0] },
          ],
        }),
      ),
    );
    const vectors = await pending;
    expect(vectors.map((vector) => (vector ? [...vector] : null))).toEqual([
      [1, 0],
      null,
      [0, 1],
    ]);
  });

  // 【補足】warmUp()（起動時に接続を温めておく呼び出し）は同時に何度呼んでも 1 回しか通信しない。
  // close() すると保留中の処理が中断されて Promise が解決し、以後は利用不可（available=false）で
  // 新しいクエリも通信せず null を返すことを確認する（終了後に遅れて結果がキャッシュへ入るのも防ぐ）。
  it('warmup runs once and close cancels pending work without repopulating the cache', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(() => new Promise<Response>(() => {}));
    const client = create(fetcher);
    const first = client.warmUp();
    const second = client.warmUp();
    expect(fetcher).toHaveBeenCalledTimes(1);
    client.close();
    await Promise.all([first, second]);
    expect(client.available).toBe(false);
    expect(await client.embedQuery('later')).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  // 【補足】searchVectors(保存済み, クエリ, 最小類似度, 件数上限) の確認。
  // refId 2 は類似度 0（最小値 0.4 未満）で除外、refId 3 は次元数が違う（モデル変更前の古いベクトル等）ので除外。
  it('filters dimension mismatches and weak semantic matches', () => {
    expect(
      searchVectors(
        [
          { refId: 1, vector: new Float32Array([1, 0]) },
          { refId: 2, vector: new Float32Array([0, 1]) },
          { refId: 3, vector: new Float32Array([1]) },
        ],
        new Float32Array([1, 0]),
        0.4,
        50,
      ),
    ).toEqual([{ refId: 1, similarity: 1 }]);
  });

  // 【補足】EmbeddingBackfiller（ベクトルを裏で作って write コールバックで保存するキュー）の確認:
  // 1. 先入れ先出し（FIFO）で処理し、同じ ID の重複登録は false を返して無視する
  // 2. drain() は全件処理が終わるまで待つ（ここでは 1 件目の応答を release で手動解決している）
  // 3. close() 後に遅れて API 応答が届いても write を呼ばない（終了済みの DB に書き込まないため）
  it('backfills FIFO, deduplicates queued ids and suppresses late writes after close', async () => {
    let release: (value: Response) => void = () => {};
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            release = resolve;
          }),
      )
      .mockResolvedValue(response([[1, 0]]));
    const client = create(fetcher);
    const write = vi.fn();
    const worker = new EmbeddingBackfiller(client, write);
    expect(worker.enqueue(1, 'one')).toBe(true);
    expect(worker.enqueue(1, 'duplicate')).toBe(false);
    expect(worker.enqueue(2, 'two')).toBe(true);
    release(response([[1, 0]]));
    expect(await worker.drain()).toBe(true);
    expect(write.mock.calls.map((call) => call[0])).toEqual([1, 2]);
    const delayedFetch = vi.fn<typeof fetch>().mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    const delayed = new EmbeddingBackfiller(create(delayedFetch), write);
    delayed.enqueue(3, 'three');
    delayed.close();
    release(response([[1, 0]]));
    await delayed.drain();
    expect(write.mock.calls.map((call) => call[0])).toEqual([1, 2]);
    worker.close();
  });
});
