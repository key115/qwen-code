/**
 * @license
 * Copyright 2026 Alibaba Group Holding Limited
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DEFAULT_MEMORY_CONFIG,
  type MemoryConfig,
  type MemoryConnection,
  type MemoryLogger,
  validateMemoryBaseUrl,
} from './config.js';
import type { StoredVector } from './store.js';

// 【補足】このファイルの役割: 記憶検索の「ベクトル検索」部分を担う。
// - EmbeddingClient: OpenAI 互換の `/embeddings` API（既定は DashScope の text-embedding-v4）を呼び、
//   テキストを正規化済みベクトル（Float32Array）に変換する。検索クエリ用の LRU キャッシュ付き。
// - searchVectors(): 保存済みベクトルとクエリのコサイン類似度を計算して上位を返す（総当たり）。
// - EmbeddingBackfiller: 会話セグメントのベクトルを裏で 1 件ずつ作って DB に保存するキュー。
// 主な利用者: memory/service.ts（クライアントとバックフィラーの生成）、memory/retrieval.ts（クエリ埋め込みと検索）、
// memory/session.ts（画面観察のベクトル化）。
// 設計上、埋め込み API の失敗はすべて null を返して握りつぶす（全文検索 FTS だけで検索を続行できるため）。

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】ベクトルを長さ 1 に正規化（L2 正規化）する。正規化しておくと、2 ベクトルの内積がそのまま
// コサイン類似度になるので、searchVectors() は掛け算と足し算だけで類似度を出せる。
// 空・次元が大きすぎる・NaN/Infinity を含む・ゼロベクトルの場合は null（使えないベクトル）。
export function normalizeVector(
  values: readonly number[],
): Float32Array | null {
  if (
    !values.length ||
    values.length > 65536 ||
    values.some((value) => !Number.isFinite(value))
  )
    return null;
  const norm = Math.sqrt(
    values.reduce((total, value) => total + value * value, 0),
  );
  if (!Number.isFinite(norm) || norm <= 0) return null;
  return Float32Array.from(values, (value) => value / norm);
}

// 【補足】埋め込み API クライアント。MemoryService（service.ts）が 1 つだけ生成し、全セッションで共有する。
// - cache: 正規化したクエリ文字列 → ベクトル の LRU キャッシュ（Map の挿入順を利用）
// - pending: 実行中リクエストの AbortController 集合。close() で一斉に中断するため
// - warmup: 初回接続の遅延を隠すための予熱リクエスト（1 回だけ）
export class EmbeddingClient {
  readonly model: string;
  readonly minSim: number;
  readonly vecLimit: number;
  private readonly config: MemoryConfig['retrieve'];
  private readonly connection: MemoryConnection;
  private readonly log: MemoryLogger;
  private readonly fetcher: typeof globalThis.fetch;
  private readonly cache = new Map<string, Float32Array>();
  private readonly pending = new Set<AbortController>();
  private closed = false;
  private warmup?: Promise<void>;

  constructor(options: {
    config?: MemoryConfig['retrieve'];
    connection: MemoryConnection;
    log?: MemoryLogger;
    fetch?: typeof globalThis.fetch;
  }) {
    this.config = options.config ?? DEFAULT_MEMORY_CONFIG.retrieve;
    this.model = this.config.model;
    this.minSim = this.config.minSim;
    this.vecLimit = this.config.vecLimit;
    this.connection = { ...options.connection };
    if (this.connection.baseUrl)
      this.connection.baseUrl = validateMemoryBaseUrl(this.connection.baseUrl);
    this.log = options.log ?? (() => {});
    this.fetcher = options.fetch ?? globalThis.fetch;
  }

  // 【補足】ベクトル検索が使えるか。設定で無効、API キーやベース URL が無い、close 済みなら false。
  // false のときは呼び出し側が全文検索（FTS）だけにフォールバックする。
  get available(): boolean {
    return (
      !this.closed &&
      this.config.useVector &&
      Boolean(this.connection.apiKey && this.connection.baseUrl)
    );
  }

  // 【補足】使えない理由（ログ・診断用の短いコード）。使える場合は空文字。
  get unavailableReason(): string {
    if (this.closed) return 'closed';
    if (!this.config.useVector) return 'disabled';
    if (!this.connection.apiKey) return 'missing_api_key';
    if (!this.connection.baseUrl) return 'missing_endpoint';
    return '';
  }

  // 【補足】検索クエリ 1 件をベクトル化する（retrieval.ts の addVectorCandidates() から呼ばれる）。
  // 会話中の検索は応答遅延に直結するので、短いタイムアウト（retrieve.timeoutMs、既定 400ms）を使い、
  // 間に合わなければ null を返してベクトル検索を諦める。
  // キャッシュの LRU（Least Recently Used）: ヒット時に delete → set で Map の末尾（最新）へ移し、
  // 上限超過時は Map の先頭（最も古く使われたもの）から削除する。
  async embedQuery(text: string): Promise<Float32Array | null> {
    const key = text.replace(/\s+/gu, ' ').trim();
    if (!key || !this.available) return null;
    const cached = this.cache.get(key);
    if (cached) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      this.log('memory.embed.cache_hit');
      return cached;
    }
    const vector = (await this.request([key], this.config.timeoutMs))?.[0];
    if (!vector || this.closed) return null;
    this.cache.set(key, vector);
    while (this.cache.size > this.config.cacheSize)
      this.cache.delete(this.cache.keys().next().value!);
    return vector;
  }

  // 【補足】保存用の文書（会話セグメント・画面観察）を複数まとめてベクトル化する。
  // 戻り値は入力と同じ長さ・同じ順序の配列で、空文字や失敗した要素は null。
  // 裏処理なので長めのタイムアウト（retrieve.backfillTimeoutMs、既定 10 秒）を使う。
  async embedDocuments(
    texts: readonly string[],
  ): Promise<Array<Float32Array | null>> {
    if (!this.available || !texts.length) return texts.map(() => null);
    const cleaned = texts.map((text) => text.replace(/\s+/gu, ' ').trim());
    const result: Array<Float32Array | null> = texts.map(() => null);
    const nonempty = cleaned.flatMap((text, index) =>
      text ? [{ text, index }] : [],
    );
    // DashScope accepts at most ten texts in one embeddings request.
    // DashScope は 1 回の embeddings リクエストで最大 10 テキストまでしか受け付けない。
    // 【補足】そのため 10 件ずつのバッチに分けて順番に（並列ではなく）送る。entry.index で元の位置に戻す。
    for (let start = 0; start < nonempty.length && !this.closed; start += 10) {
      const batch = nonempty.slice(start, start + 10);
      const vectors = await this.request(
        batch.map((entry) => entry.text),
        this.config.backfillTimeoutMs,
      );
      if (vectors)
        batch.forEach((entry, index) => {
          result[entry.index] = vectors[index] ?? null;
        });
    }
    return result;
  }

  // 【補足】セッション開始時（service.ts の attach()）にダミーテキスト「预热」（中国語で「予熱」）を 1 回送り、
  // TCP/TLS 接続を確立しておく。最初の検索が 400ms のタイムアウトに引っかかるのを避けるため。
  // `??=` により 2 回目以降は同じ Promise を返す（予熱は 1 回だけ）。
  warmUp(): Promise<void> {
    if (!this.available) return Promise.resolve();
    this.warmup ??= this.request(['预热'], this.config.backfillTimeoutMs).then(
      () => {},
    );
    return this.warmup;
  }

  // 【補足】`POST {baseUrl}/embeddings` を実際に呼ぶ共通処理。成功時は texts と同じ順序のベクトル配列、
  // 失敗・タイムアウト・不正レスポンス・close 済みのときは null。
  // 手順:
  // 1. AbortController を作り、timeoutMs 後に abort() するタイマーを仕掛ける
  //    （unref() は「このタイマーだけのために Node.js プロセスを終了させずに待たない」指定）
  // 2. abort されたら reject する Promise（aborted）を作り、fetch・json() と Promise.race で競わせる。
  //    注入された fetch（テスト用）が signal を無視しても確実にタイムアウトさせるため
  // 3. レスポンスを検証: data 配列の長さ一致、各要素の index が範囲内・重複なし、embedding が数値配列
  // 4. 各ベクトルを normalizeVector() で正規化し、index の位置に格納
  // 5. finally でタイマー・リスナー・pending 登録を必ず片付ける（リーク防止）
  private async request(
    texts: string[],
    timeoutMs: number,
  ): Promise<Float32Array[] | null> {
    if (!this.available) return null;
    const controller = new AbortController();
    this.pending.add(controller);
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    timeout.unref?.();
    let abortHandler: () => void = () => {};
    const aborted = new Promise<never>((_resolve, reject) => {
      abortHandler = () => reject(new Error('Memory embedding cancelled'));
      controller.signal.addEventListener('abort', abortHandler, { once: true });
    });
    try {
      const response = await Promise.race([
        this.fetcher(`${this.connection.baseUrl}/embeddings`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.connection.apiKey}`,
          },
          body: JSON.stringify({ model: this.model, input: texts }),
          signal: controller.signal,
        }),
        aborted,
      ]);
      if (!response.ok) {
        this.log('memory.embed.failed', { status: response.status });
        return null;
      }
      const data: unknown = await Promise.race([response.json(), aborted]);
      if (
        !isRecord(data) ||
        !Array.isArray(data['data']) ||
        data['data'].length !== texts.length
      ) {
        this.log('memory.embed.failed', { reason: 'invalid_response' });
        return null;
      }
      const vectors: Array<Float32Array | undefined> = Array.from({
        length: texts.length,
      });
      for (const item of data['data']) {
        if (
          !isRecord(item) ||
          !Number.isInteger(item['index']) ||
          typeof item['index'] !== 'number' ||
          item['index'] < 0 ||
          item['index'] >= texts.length ||
          vectors[item['index']] ||
          !Array.isArray(item['embedding']) ||
          !item['embedding'].every((value) => typeof value === 'number')
        )
          return null;
        const vector = normalizeVector(item['embedding'] as number[]);
        if (!vector) return null;
        vectors[item['index']] = vector;
      }
      if (this.closed || controller.signal.aborted) return null;
      return vectors as Float32Array[];
    } catch {
      if (!this.closed)
        this.log(
          controller.signal.aborted
            ? 'memory.embed.timeout'
            : 'memory.embed.failed',
          { count: texts.length },
        );
      return null;
    } finally {
      clearTimeout(timeout);
      controller.signal.removeEventListener('abort', abortHandler);
      this.pending.delete(controller);
    }
  }

  // 【補足】MemoryService.close() から呼ばれる。実行中のリクエストを全て中断し、以後は available=false になる。
  close(): void {
    this.closed = true;
    for (const controller of this.pending) controller.abort();
    this.cache.clear();
  }
}

// 【補足】総当たりのベクトル検索。全保存ベクトルとクエリの内積（＝正規化済みなのでコサイン類似度）を計算し、
// minSim（既定 0.4）以上のものを類似度の高い順（同点は refId 昇順で安定化）に最大 limit 件返す。
// 次元が違うベクトル（モデル変更前の古いデータ等）はスキップする。
// 専用のベクトル DB を使わないのは、1 ユーザーの記憶ライブラリ程度の件数なら総当たりで十分速いため【推測】。
export function searchVectors(
  vectors: readonly StoredVector[],
  query: Float32Array,
  minSim: number,
  limit: number,
): Array<{ refId: number; similarity: number }> {
  return vectors
    .flatMap(({ refId, vector }) => {
      if (vector.length !== query.length) return [];
      let similarity = 0;
      for (let index = 0; index < query.length; index++)
        similarity += query[index]! * vector[index]!;
      return Number.isFinite(similarity) && similarity >= minSim
        ? [{ refId, similarity }]
        : [];
    })
    .sort(
      (left, right) =>
        right.similarity - left.similarity || left.refId - right.refId,
    )
    .slice(0, Math.max(1, limit));
}

// 【補足】会話セグメントのベクトルを裏で作る直列キュー（ライブラリごとに 1 つ、service.ts が生成）。
// - enqueue(): session.ts の writeSegment() が新しいセグメントを保存した直後、および
//   service.ts の attach() が「まだベクトルが無い既存セグメント」を拾って投入する。
// - write コールバック: 得たベクトルを MemoryStore.writeVector() で DB に保存する。
// 会話の記録処理（同期的な SQLite 書き込み）を API 待ちでブロックしないための仕組み。
// - queued: 同じセグメント ID の二重投入を防ぐ集合。maxQueue を超えたら捨てる（次回 attach 時に再度拾われる）。
export class EmbeddingBackfiller {
  private readonly queue: Array<{ id: number; text: string }> = [];
  private readonly queued = new Set<number>();
  private running?: Promise<void>;
  private closed = false;

  constructor(
    private readonly client: EmbeddingClient,
    private readonly write: (
      id: number,
      vector: Float32Array,
      model: string,
    ) => void,
    private readonly log: MemoryLogger = () => {},
    private readonly maxQueue = 4096,
  ) {}

  enqueue(id: number, text: string): boolean {
    if (this.closed || !this.client.available || this.queued.has(id))
      return false;
    if (this.queue.length >= this.maxQueue) {
      this.log('memory.embed.missing', { reason: 'queue_full' });
      return false;
    }
    this.queue.push({ id, text });
    this.queued.add(id);
    // 【補足】処理ループが動いていなければ起動する（動いていれば追加分も同じループが拾う）。
    this.running ??= this.run();
    return true;
  }

  // 【補足】キューが空になるか close されるまで 1 件ずつ埋め込み → 保存を繰り返す。
  // 失敗した件はログに残すだけで再試行しない（DB にベクトルが無いままなので、次の attach() で再投入される）。
  private async run(): Promise<void> {
    while (this.queue.length && !this.closed) {
      const entry = this.queue.shift()!;
      try {
        const vector = (await this.client.embedDocuments([entry.text]))[0];
        if (vector && !this.closed)
          this.write(entry.id, vector, this.client.model);
        else if (!this.closed)
          this.log('memory.embed.missing', { segmentId: entry.id });
      } catch {
        this.log('memory.embed.failed', { segmentId: entry.id });
      } finally {
        this.queued.delete(entry.id);
      }
    }
    this.running = undefined;
  }

  // 【補足】キューの処理完了を最大 timeoutMs だけ待つ。完了したら true、時間切れなら false。
  // 【補足】現状、本番コードからの呼び出しは無くテスト（embed.test.ts 等）で裏処理の完了を待つのに使われている。
  async drain(timeoutMs = 5000): Promise<boolean> {
    if (!this.running) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.running.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  close(): void {
    this.closed = true;
    this.queue.length = 0;
    this.queued.clear();
  }
}
