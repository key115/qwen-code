/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AcpSessionBridge } from './acp-session-bridge.js';
import type { Response } from 'express';
import { ArtifactLibraryStream } from './server/artifact-library-stream.js';

// 【補足】このファイルの役割: 「btw（by the way）」= 実行中のセッションに対する
// サイド質問（本筋の会話を汚さずに別途 LLM に質問する機能）の回答を、SSE で
// ストリーミング配信するための状態管理。
// - 呼び出し元: packages/cli/src/serve/routes/session.ts の
//   `POST /session/:id/btw/stream`（開始・再接続）と
//   `DELETE /session/:id/btw/stream/:requestId`（キャンセル）
// - 実際の生成は AcpSessionBridge.generateSessionBtwStream()（ACP 子プロセス側）が行う
// - 生成は HTTP 接続とは独立して進み、クライアントは同じ requestId で再接続（resume）して
//   最新のスナップショットから受信を再開できる
// 回答は差分ではなく「その時点の全文」のスナップショットとして配信するので、
// 途中から購読しても最新状態が分かる。

// 【補足】完了・失敗後にリクエストを保持する時間（再接続して結果を受け取るための猶予）。
const RETENTION_MS = 60_000;
// 【補足】ブリッジ（ランタイム）ごとに同時に保持できるリクエスト数の上限。
const MAX_REQUESTS = 32;
// 【補足】回答の最大サイズ（UTF-8 で 1 MiB）。超えたら失敗扱い。
const MAX_ANSWER_BYTES = 1024 * 1024;

// 【補足】クライアントに送るスナップショット。'answer' は生成途中、'done' は完了、
// 'error' は失敗・キャンセル・タイムアウト。'answer' 以外は終端状態。
type BtwSnapshot =
  | { type: 'answer' | 'done'; requestId: string; answer: string }
  | { type: 'error'; requestId: string; code: string; message: string };

// 【補足】HTTP ステータスとエラーコードを持つ例外。routes/session.ts が catch して
// そのまま `res.status(error.status).json(...)` に変換する（409/410/429 など）。
export class BtwStreamError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

// 【補足】サイド質問 1 件分の状態。生成ループ（run）と、複数の購読者（subscribe）を
// 「revision（版番号）+ listeners（起床用コールバック）」で結びつける。
// - abort: 生成の中断用（キャンセル・タイムアウト・失敗時）
// - listeners: 状態更新を待っている購読者を起こすためのコールバック集合
// - revision: 更新のたびに増える版番号。購読者は自分が最後に見た版と比べて新着を判定する
// - timer: 実行中は 5 分の生成タイムアウト、終端後は RETENTION_MS 後の破棄タイマー
// question が undefined なのは、存在しないリクエストをキャンセルした場合に作られる
// 「キャンセル済みの墓標（tombstone）」エントリー。
class BtwStreamRequest {
  private readonly abort = new AbortController();
  private readonly listeners = new Set<() => void>();
  private revision = 0;
  private snapshot: BtwSnapshot;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    readonly question: string | undefined,
    requestId: string,
    private readonly expire: () => void,
  ) {
    this.snapshot = { type: 'answer', requestId, answer: '' };
  }

  // 【補足】スナップショットを更新して購読者を起こす。既に終端状態なら何もしない
  // （終端は確定したら変わらない）。終端に遷移したら、生成タイムアウトを解除して
  // 保持期限タイマーに付け替える。unref() でこのタイマーがプロセス終了を妨げないようにする。
  private update(snapshot: BtwSnapshot): void {
    if (this.snapshot.type !== 'answer') return;
    this.snapshot = snapshot;
    this.revision++;
    if (snapshot.type !== 'answer') {
      clearTimeout(this.timer);
      this.timer = setTimeout(this.expire, RETENTION_MS);
      this.timer.unref();
    }
    for (const wake of this.listeners) wake();
  }

  get terminal(): boolean {
    return this.snapshot.type !== 'answer';
  }

  dispose(): void {
    clearTimeout(this.timer);
  }

  cancel(): void {
    this.update({
      type: 'error',
      requestId: this.snapshot.requestId,
      code: 'btw_cancelled',
      message: 'Side question cancelled',
    });
    this.abort.abort();
  }

  // 【補足】生成ループ本体。BtwStreamRequests.open() から投げっぱなし（void）で起動される。
  // ブリッジの非同期イテレータ（for await）からイベントを受け取り:
  //   - delta: テキスト片を追記（1 MiB 超で失敗）し、全文スナップショットを更新
  //   - reset: 生成のやり直し。回答を空に戻す
  //   - done: 前後の空白を除いた最終回答で完了
  // 5 分（300_000ms）でタイムアウト。done 前にストリームが終わった場合や例外時は
  // 'btw_failed' にする（詳細は外に出さない）。
  // `generateSessionBtwStream!` の `!` は「undefined ではない」と TypeScript に伝える
  // 非 null アサーション。呼び出し元のルートで存在確認済み（無ければ 501）。
  async run(bridge: AcpSessionBridge, sessionId: string, clientId?: string) {
    this.timer = setTimeout(() => {
      this.update({
        type: 'error',
        requestId: this.snapshot.requestId,
        code: 'btw_timeout',
        message: 'Side question timed out',
      });
      this.abort.abort();
    }, 300_000);
    this.timer.unref();
    let answer = '';
    let bytes = 0;
    try {
      for await (const event of bridge.generateSessionBtwStream!(
        sessionId,
        this.question!,
        this.abort.signal,
        clientId !== undefined ? { clientId } : undefined,
      )) {
        if (this.abort.signal.aborted) return;
        if (event.type === 'delta') {
          bytes += Buffer.byteLength(event.text, 'utf8');
          if (bytes > MAX_ANSWER_BYTES) {
            throw new Error('Side question answer exceeds 1 MiB');
          }
          answer += event.text;
          this.update({
            type: 'answer',
            requestId: this.snapshot.requestId,
            answer,
          });
        } else if (event.type === 'reset') {
          answer = '';
          bytes = 0;
          this.update({
            type: 'answer',
            requestId: this.snapshot.requestId,
            answer,
          });
        } else if (event.type === 'done') {
          this.update({
            type: 'done',
            requestId: this.snapshot.requestId,
            answer: answer.trim(),
          });
          return;
        }
      }
      throw new Error('Side question stream ended before completion');
    } catch {
      this.update({
        type: 'error',
        requestId: this.snapshot.requestId,
        code: 'btw_failed',
        message: 'Side question failed',
      });
      this.abort.abort();
    }
  }

  // 【補足】購読用の非同期ジェネレータ（`async *` で定義し、yield で値を順に返す）。
  // 版番号が変わるたびに最新スナップショットを 1 つ yield し、終端なら終了する。
  // 新着が無い間は Promise で待機し、update() か接続の abort で起こされる。
  // 待機に入る直前にも状態を再確認して、更新の取りこぼし（lost wakeup）を防ぐ。
  // 途中の版は飛ばされうるが、毎回「全文」を送るので問題ない。
  async *subscribe(signal: AbortSignal): AsyncGenerator<BtwSnapshot> {
    let revision = -1;
    while (!signal.aborted) {
      if (revision !== this.revision) {
        revision = this.revision;
        const snapshot = this.snapshot;
        yield snapshot;
        if (snapshot.type !== 'answer') return;
      }
      if (signal.aborted) return;
      await new Promise<void>((resolve) => {
        const wake = () => {
          this.listeners.delete(wake);
          signal.removeEventListener('abort', wake);
          resolve();
        };
        this.listeners.add(wake);
        signal.addEventListener('abort', wake, { once: true });
        if (signal.aborted || revision !== this.revision) wake();
      });
    }
  }
}

// 【補足】全サイド質問リクエストの登録簿。routes/session.ts で 1 インスタンス作られる。
// キーは「ブリッジ（WeakMap）→ (sessionId, clientId, requestId) の JSON 文字列」の 2 段。
// ブリッジ（ワークスペースのランタイム）が破棄されれば WeakMap により自動で消える。
export class BtwStreamRequests {
  private readonly runtimes = new WeakMap<
    AcpSessionBridge,
    Map<string, BtwStreamRequest>
  >();

  private requests(bridge: AcpSessionBridge): Map<string, BtwStreamRequest> {
    let requests = this.runtimes.get(bridge);
    if (!requests) {
      requests = new Map();
      this.runtimes.set(bridge, requests);
    }
    return requests;
  }

  private key(
    sessionId: string,
    clientId: string | undefined,
    requestId: string,
  ) {
    return JSON.stringify([sessionId, clientId ?? null, requestId]);
  }

  has(
    bridge: AcpSessionBridge,
    sessionId: string,
    clientId: string | undefined,
    requestId: string,
  ): boolean {
    return (
      this.runtimes
        .get(bridge)
        ?.has(this.key(sessionId, clientId, requestId)) ?? false
    );
  }

  /**
   * The terminal outcomes of `open`, decidable without creating anything:
   * a duplicate requestId with a different question (409) and an unknown
   * resume (410). Callers that gate admission before `open` run this FIRST
   * so saturation cannot replace a terminal refusal with a retryable 503
   * (issue #17554 review R1-5). `open` re-runs it; both are synchronous, so
   * the decision cannot drift between the two calls.
   *
   * 日本語
   * 何も作らずに判定できる `open` の終端結果: 同じ requestId で異なる質問（409）と、
   * 存在しないものへの再開（410）。`open` の前に受け入れ制御（admission）を行う
   * 呼び出し側は、これを「先に」実行すること。そうしないと、飽和状態のときに終端の
   * 拒否が再試行可能な 503 にすり替わってしまう（issue #17554 レビュー R1-5）。
   * `open` もこれを再実行するが、どちらも同期処理なので 2 回の呼び出しの間で判定が
   * ずれることはない。
   */
  precheck(
    bridge: AcpSessionBridge,
    sessionId: string,
    clientId: string | undefined,
    requestId: string,
    question: string,
    resume: boolean,
  ): void {
    const existing = this.runtimes
      .get(bridge)
      ?.get(this.key(sessionId, clientId, requestId));
    if (
      existing &&
      existing.question !== undefined &&
      existing.question !== question
    ) {
      throw new BtwStreamError(
        409,
        'btw_request_conflict',
        'This request ID belongs to a different question',
      );
    }
    if (resume && !existing) {
      throw new BtwStreamError(410, 'btw_expired', 'Side question has expired');
    }
  }

  // 【補足】リクエストを開く。既存なら（再接続・重複 POST）同じものを返し、生成は
  // 二重に起動しない（冪等）。新規なら作成して生成ループを投げっぱなしで開始する。
  open(
    bridge: AcpSessionBridge,
    sessionId: string,
    clientId: string | undefined,
    requestId: string,
    question: string,
    resume: boolean,
  ): BtwStreamRequest {
    this.precheck(bridge, sessionId, clientId, requestId, question, resume);
    const requests = this.requests(bridge);
    const key = this.key(sessionId, clientId, requestId);
    const existing = requests.get(key);
    if (existing) return existing;
    const request = this.create(requests, key, question, requestId);
    void request.run(bridge, sessionId, clientId);
    return request;
  }

  // 【補足】キャンセル。まだ存在しないリクエスト ID でも、question 無しのエントリーを
  // 作ってキャンセル済みにしておく。こうすると、キャンセルが開始より先に届いた場合でも、
  // 後から来た同じ requestId の POST は既存（キャンセル済み）エントリーを受け取り、
  // 生成が始まらない。
  cancel(
    bridge: AcpSessionBridge,
    sessionId: string,
    clientId: string | undefined,
    requestId: string,
  ): void {
    const requests = this.requests(bridge);
    const key = this.key(sessionId, clientId, requestId);
    const request =
      requests.get(key) ?? this.create(requests, key, undefined, requestId);
    request.cancel();
  }

  // 【補足】新しいリクエストを作って登録する。上限に達していたら、最も古い終端済み
  // リクエスト（Map は挿入順を保つので最初に見つかったもの）を追い出す。終端済みが
  // 1 つも無ければ（全部実行中なら）429 で拒否する。
  // expire コールバックは保持期限が切れたときに自分を Map から削除する。
  private create(
    requests: Map<string, BtwStreamRequest>,
    key: string,
    question: string | undefined,
    requestId: string,
  ): BtwStreamRequest {
    if (requests.size >= MAX_REQUESTS) {
      const oldestTerminal = [...requests].find(
        ([, request]) => request.terminal,
      );
      if (!oldestTerminal) {
        throw new BtwStreamError(429, 'btw_limit', 'Too many side questions');
      }
      oldestTerminal[1].dispose();
      requests.delete(oldestTerminal[0]);
    }
    const request = new BtwStreamRequest(question, requestId, () => {
      requests.delete(key);
    });
    requests.set(key, request);
    return request;
  }
}

// 【補足】1 つの HTTP 応答に対して、リクエストのスナップショットを SSE イベントとして
// 書き出す（イベント名はスナップショットの type）。クライアントが切断すると 'close'
// イベントで connection を abort し、購読ループを抜ける。生成自体はこの接続とは
// 独立して続くので、クライアントは後で同じ requestId で再接続できる。
export async function streamBtwSnapshots(
  res: Response,
  request: BtwStreamRequest,
): Promise<void> {
  const connection = new AbortController();
  const onClose = () => connection.abort();
  res.once('close', onClose);
  const stream = new ArtifactLibraryStream(res);
  try {
    for await (const snapshot of request.subscribe(connection.signal)) {
      await stream.send(snapshot.type, snapshot);
    }
  } catch {
    // A failed connection can reattach to the same generation.
    // （失敗した接続も、同じ生成処理に再接続できる。なのでここでは握りつぶす）
  } finally {
    connection.abort();
    res.off('close', onClose);
    stream.end();
  }
}
