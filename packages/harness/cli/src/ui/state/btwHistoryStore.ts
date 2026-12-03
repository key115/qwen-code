/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Session-scoped store for /btw side questions.
 *
 * The store owns every side-question request: it starts `runSideQuestion`,
 * accumulates streamed text and retry state, and records a finished answer
 * exactly once. `BtwDialog` only renders store state, so a panel that another
 * dialog replaces neither cancels nor duplicates its request, and reopening
 * `/btw` shows the text that streamed in while the panel was gone.
 *
 * History is transient. It never enters the transcript and is dropped when
 * the session id changes (/clear, /new, resume, branch).
 */
// /btw の補足質問をセッション単位で管理するストア。
// 各質問の runSideQuestion を開始し、逐次受信したテキストと再試行の状態を保持し、完了した回答を一度だけ記録する。
// BtwDialog は状態を表示するだけなので、別のダイアログに切り替えても要求をキャンセルしたり重複させたりせず、/btw を開き直すと閉じていた間のテキストも表示できる。
// 履歴は一時的なもので会話記録には含めず、/clear、/new、再開、分岐などでセッション ID が変わると破棄する。
//
// 【補足】このファイルの役割: `/btw <質問>`（by the way、メインの会話を止めずに横道の質問をする機能）の
// 状態をアプリ全体で 1 つ持つシングルトン（末尾の btwHistoryStore）を定義する。
// 主な利用箇所:
//  - ui/commands/btwCommand.tsx: bindSession() でセッションを紐付け、ask() で質問を開始する。
//    引数なしの /btw では getReopenTargetId() で再表示する要求を選ぶ。
//  - ui/components/BtwDialog.tsx: useSyncExternalStore(store.subscribe, store.getSnapshot) で状態を表示し、
//    Esc で abort()、x キーで removeExchanges() を呼ぶ。
// LLM への実際の問い合わせは @qwen-code/core の runSideQuestion（packages/harness/core/src/core/side-question.ts）が行い、
// このストアはその進捗イベント（ストリーミング差分・再試行通知）を受けて表示用の状態に変換する。
//
// 【補足】状態の更新はすべて commit() で snapshot オブジェクトを丸ごと新しくする「イミュータブル更新」で行う。
// React は参照が変わったかどうかで再描画を判断するため、中身を書き換えるだけでは画面が更新されない。

import { randomUUID } from 'node:crypto';
import {
  isAbortError,
  runSideQuestion,
  type QueryEvent,
  type SideQuestionParams,
  type SideQuestionResult,
} from '@qwen-code/core';

/** Answered exchanges kept per session, and settled requests kept for display. */
// セッションごとに保持する回答済みのやり取りと、表示のために残す終了済みの要求。
// 【補足】回答済みのやり取り（exchanges）と終了済みの要求（requests）の両方に使う上限件数。
export const BTW_HISTORY_LIMIT = 20;

// 【補足】回答が得られた 1 往復（質問と回答）。次の質問を投げるときに history としてモデルへ渡される。
export interface BtwExchange {
  readonly id: string;
  readonly question: string;
  readonly response: string;
}

// 【補足】API エラーで再試行を待っている間の情報。attempt は何回目の試行か、
// status は HTTP ステータス（不明なら null）。
export interface BtwRetryState {
  readonly attempt: number;
  readonly maxRetries: number;
  readonly status: number | null;
  /** Absolute time of the next attempt, so a panel mounted mid-wait counts down correctly. */
  // 次回の試行の絶対時刻。
  // 待機中にパネルを開いても正しい残り時間を表示できる。
  readonly retryAt: number;
}

// 【補足】要求の終わり方を表す判別可能なユニオン型（kind で区別）。
// - answered: 通常の回答。exchanges に追加され、次回以降の質問の文脈になる。
// - synthetic: API エラー等をもとに core 側が合成したメッセージ（side-question.ts の synthetic フラグ）。
//   表示はするが exchanges には入れない（モデルの本当の回答ではないため）。
// - empty: 回答テキストが空だった。
// - failed: 例外で失敗した（error に理由）。
// - cancelled: ユーザー操作やセッション切り替えで取り消された。
export type BtwOutcome =
  | { readonly kind: 'answered'; readonly response: string }
  | { readonly kind: 'synthetic'; readonly response: string }
  | { readonly kind: 'empty' }
  | { readonly kind: 'failed'; readonly error: string }
  | { readonly kind: 'cancelled' };

// 【補足】1 回の /btw 質問の実行状態。streamingText は受信途中の回答で、終了時に空文字へ戻す
// （終了後の表示は outcome 側の response を使う）。
export interface BtwRequest {
  readonly id: string;
  readonly question: string;
  readonly streamingText: string;
  readonly retry: BtwRetryState | null;
  /** `null` while the request is running. */
  // 要求の実行中は null。
  readonly outcome: BtwOutcome | null;
}

export interface BtwSnapshot {
  /** Answered exchanges in completion order. The id matches the request id. */
  // 回答済みのやり取りを完了順に保持する。
  // ID は要求 ID と一致する。
  readonly exchanges: readonly BtwExchange[];
  /** Requests in submission order: every running one plus recent settled ones. */
  // 要求を送信順に保持する。
  // 実行中の全件と最近終了した要求を含む。
  readonly requests: readonly BtwRequest[];
}

// 【補足】Omit<T, K> は型 T から K のプロパティを除いた型を作るユーティリティ型。
// question / history / signal / onEvent はこのストアが自分で埋めるので、呼び出し側（btwCommand.tsx）は
// それ以外（設定やモデル情報など）だけを渡せばよい。
export type BtwAskParams = Omit<
  SideQuestionParams,
  'question' | 'history' | 'signal' | 'onEvent'
>;

// 【補足】runSideQuestion と同じ形の関数型。コンストラクタで差し替えられるようにして、
// テストでは偽の実装（モック）を注入できるようにしている。
type SideQuestionRunner = (
  params: SideQuestionParams,
) => Promise<SideQuestionResult>;

const FAILED_RESPONSE_FALLBACK = 'Failed to get response';

export class BtwHistoryStore {
  private snapshot: BtwSnapshot = { exchanges: [], requests: [] };
  private sessionId: string | undefined;
  private readonly listeners = new Set<() => void>();
  // 【補足】要求 ID → 中断用の AbortController。abort() や reset() で signal を中断状態にすると、
  // runSideQuestion 側の通信が止まる。要求が終了したら forget() で削除する。
  private readonly controllers = new Map<string, AbortController>();
  /** Offset in `streamingText` where the request's current model call began. */
  // streamingText 内で、この要求の現在のモデル呼び出しが始まった位置。
  private readonly requestTextStart = new Map<string, number>();

  // 【補足】コンストラクタ引数に private readonly を付けると、そのままフィールドとして宣言・代入される
  // （TypeScript の parameter properties）。now も差し替え可能にしてテストで時刻を固定できる。
  constructor(
    private readonly runner: SideQuestionRunner = runSideQuestion,
    private readonly now: () => number = Date.now,
  ) {}

  // 【補足】subscribe / getSnapshot はメソッドではなくアロー関数のフィールドにしている。
  // useSyncExternalStore(store.subscribe, store.getSnapshot) のように this なしで渡しても
  // this が失われないようにするため。
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): BtwSnapshot => this.snapshot;

  /**
   * Associates the store with the active session. Switching to a different
   * session cancels running requests and drops history.
   */
  // ストアを有効なセッションに関連付ける。
  // 別のセッションに切り替えると実行中の要求を取り消し、履歴を破棄する。
  bindSession(sessionId: string | undefined): void {
    // 【補足】初回の紐付け（previous が undefined）では何も破棄しない。
    // 既に別セッションに紐付いていたときだけ reset() する。
    if (sessionId === undefined || sessionId === this.sessionId) return;
    const previous = this.sessionId;
    this.sessionId = sessionId;
    if (previous !== undefined) {
      this.reset();
    }
  }

  /** The newest running request, else the newest answered exchange. */
  // 実行中の最新の要求、なければ最新の回答済みのやり取り。
  getReopenTargetId(): string | undefined {
    const running = this.snapshot.requests.findLast(
      (request) => request.outcome === null,
    );
    return running?.id ?? this.snapshot.exchanges.at(-1)?.id;
  }

  // 【補足】新しい補足質問を開始し、その要求 ID を即座に返す（回答の完了は待たない）。
  // 手順:
  //  1. ID と AbortController を用意し、実行中（outcome: null）の要求を requests に追加して通知する。
  //  2. これまでの回答済みやり取りを history として runner（runSideQuestion）を呼ぶ。
  //     進捗イベントは onEvent → handleEvent() で状態に反映される。
  //  3. runner が同期的に例外を投げても、Promise.reject に包んで同じ経路で処理する。
  //  4. 完了したら settle() で結果を記録する。中断済みまたは中断エラーなら cancelled、
  //     それ以外の例外は failed とする。
  // `void pending.then(...)` の void は「この Promise を待たないのは意図的」という明示（未処理 Promise の lint 警告対策）。
  ask(question: string, params: BtwAskParams): string {
    const id = randomUUID();
    const controller = new AbortController();
    this.controllers.set(id, controller);
    this.requestTextStart.set(id, 0);

    const history = this.snapshot.exchanges.map((exchange) => ({
      question: exchange.question,
      response: exchange.response,
    }));
    this.commit({
      ...this.snapshot,
      requests: [
        ...this.snapshot.requests,
        { id, question, streamingText: '', retry: null, outcome: null },
      ],
    });

    let pending: Promise<SideQuestionResult>;
    try {
      pending = this.runner({
        ...params,
        question,
        history,
        signal: controller.signal,
        onEvent: (event) => this.handleEvent(id, event),
      });
    } catch (error) {
      pending = Promise.reject(error);
    }

    void pending.then(
      (result) => this.settle(id, outcomeFromResult(result)),
      (error: unknown) =>
        this.settle(
          id,
          controller.signal.aborted || isAbortError(error)
            ? { kind: 'cancelled' }
            : { kind: 'failed', error: describeError(error) },
        ),
    );

    return id;
  }

  /** Cancels a running request. Settled requests and unknown ids are ignored. */
  // 実行中の要求を取り消す。
  // 終了済みの要求や未知の ID は無視する。
  abort(id: string): void {
    const request = this.findRequest(id);
    if (!request || request.outcome !== null) return;
    this.controllers.get(id)?.abort();
    this.forget(id);
    this.updateRequest(id, {
      outcome: { kind: 'cancelled' },
      streamingText: '',
      retry: null,
    });
  }

  // 【補足】指定 ID の回答済みやり取りを履歴から消す（BtwDialog で x キーを押したとき）。
  // 1 件も消えなければ通知しない。
  removeExchanges(ids: readonly string[]): void {
    if (ids.length === 0) return;
    const removed = new Set(ids);
    const exchanges = this.snapshot.exchanges.filter(
      (exchange) => !removed.has(exchange.id),
    );
    if (exchanges.length === this.snapshot.exchanges.length) return;
    this.commit({ ...this.snapshot, exchanges });
  }

  // 【補足】実行中の要求をすべて中断し、履歴も要求も空にする（セッション切り替え時に bindSession から呼ばれる）。
  reset(): void {
    for (const controller of this.controllers.values()) {
      controller.abort();
    }
    this.controllers.clear();
    this.requestTextStart.clear();
    this.commit({ exchanges: [], requests: [] });
  }

  // 【補足】runSideQuestion から届く進捗イベントを要求の状態に反映する。終了済みの要求へのイベントは無視する。
  // - request_start: モデル呼び出しの開始。現在の streamingText の長さを「この呼び出しの開始位置」として記録し、
  //   再試行待ち表示があれば消す。
  // - result_text_reset: 今回の呼び出しで受け取ったテキストを捨て、開始位置より前の部分だけに戻す。
  // - stream_event: テキスト差分（content_block_delta / text_delta）を末尾に追加する。
  // - system（subtype が api_retry）: 再試行待ちの情報を記録し、今回の呼び出し分のテキストを捨てる。
  private handleEvent(id: string, event: QueryEvent): void {
    const request = this.findRequest(id);
    if (!request || request.outcome !== null) return;

    switch (event.type) {
      case 'request_start':
        this.requestTextStart.set(id, request.streamingText.length);
        if (request.retry) {
          this.updateRequest(id, { retry: null });
        }
        return;
      case 'result_text_reset':
        this.updateRequest(id, {
          streamingText: this.textBeforeCurrentCall(id, request),
        });
        return;
      case 'stream_event': {
        const delta = extractTextDelta(event.event);
        if (!delta) return;
        this.updateRequest(id, {
          streamingText: request.streamingText + delta,
          retry: null,
        });
        return;
      }
      case 'system': {
        if (event.subtype !== 'api_retry') return;
        const retry = readRetryEvent(event, this.now());
        if (!retry) return;
        // A retried call streams its answer again from the start.
        // 再試行した呼び出しは回答を先頭から送り直す。
        this.updateRequest(id, {
          streamingText: this.textBeforeCurrentCall(id, request),
          retry,
        });
        return;
      }
      default:
        return;
    }
  }

  // 【補足】要求を終了状態にする。answered のときだけ exchanges に追加し、古いものから
  // BTW_HISTORY_LIMIT 件を超えた分を捨てる。abort() で先に cancelled になった要求に、
  // 後から runner の結果が届いた場合は、outcome が null でないので何もしない（二重記録の防止）。
  private settle(id: string, outcome: BtwOutcome): void {
    this.forget(id);
    const request = this.findRequest(id);
    if (!request || request.outcome !== null) return;

    const exchanges =
      outcome.kind === 'answered'
        ? [
            ...this.snapshot.exchanges,
            { id, question: request.question, response: outcome.response },
          ].slice(-BTW_HISTORY_LIMIT)
        : this.snapshot.exchanges;

    this.commit({
      exchanges,
      requests: pruneSettledRequests(
        this.snapshot.requests.map((entry) =>
          entry.id === id
            ? { ...entry, outcome, streamingText: '', retry: null }
            : entry,
        ),
      ),
    });
  }

  private textBeforeCurrentCall(id: string, request: BtwRequest): string {
    const start = this.requestTextStart.get(id) ?? 0;
    return request.streamingText.slice(0, start);
  }

  private findRequest(id: string): BtwRequest | undefined {
    return this.snapshot.requests.find((request) => request.id === id);
  }

  private updateRequest(id: string, patch: Partial<BtwRequest>): void {
    this.commit({
      ...this.snapshot,
      requests: this.snapshot.requests.map((request) =>
        request.id === id ? { ...request, ...patch } : request,
      ),
    });
  }

  private forget(id: string): void {
    this.controllers.delete(id);
    this.requestTextStart.delete(id);
  }

  // 【補足】スナップショットを差し替えて全リスナーに通知する。[...this.listeners] とコピーしてから回すのは、
  // 通知中にリスナーが登録解除しても反復が乱れないようにするため。
  private commit(next: BtwSnapshot): void {
    this.snapshot = next;
    for (const listener of [...this.listeners]) {
      listener();
    }
  }
}

// 【補足】runner の結果を BtwOutcome に変換する。空白だけの回答は empty、
// core が合成したメッセージ（synthetic）は answered と区別する。
function outcomeFromResult(result: SideQuestionResult): BtwOutcome {
  const response = result.textContent.trim();
  if (!response) return { kind: 'empty' };
  return result.synthetic
    ? { kind: 'synthetic', response }
    : { kind: 'answered', response };
}

function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return message.trim() || FAILED_RESPONSE_FALLBACK;
}

// 【補足】Anthropic 形式のストリーミングイベントからテキスト差分だけを取り出す。
// 例: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'こん' } } → 'こん'。
// 思考（thinking_delta）やツール呼び出しの差分は undefined を返して無視する。
function extractTextDelta(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { type, delta } = raw as {
    type?: unknown;
    delta?: { type?: unknown; text?: unknown };
  };
  if (
    type === 'content_block_delta' &&
    delta?.type === 'text_delta' &&
    typeof delta.text === 'string'
  ) {
    return delta.text;
  }
  return undefined;
}

// 【補足】api_retry システムイベントから再試行情報を読み取る。必須の数値項目が欠けていれば null。
// retry_delay_ms は相対時間なので、now を足して絶対時刻 retryAt に変換しておく。
function readRetryEvent(event: object, now: number): BtwRetryState | null {
  const { attempt, max_retries, retry_delay_ms, error_status } = event as {
    attempt?: unknown;
    max_retries?: unknown;
    retry_delay_ms?: unknown;
    error_status?: unknown;
  };
  if (
    typeof attempt !== 'number' ||
    typeof max_retries !== 'number' ||
    typeof retry_delay_ms !== 'number'
  ) {
    return null;
  }
  return {
    attempt,
    maxRetries: max_retries,
    status: typeof error_status === 'number' ? error_status : null,
    retryAt: now + retry_delay_ms,
  };
}

/** Keeps every running request and the newest settled ones. */
// 実行中のすべての要求と、終了済み要求のうち新しいものを保持する。
function pruneSettledRequests(
  requests: readonly BtwRequest[],
): readonly BtwRequest[] {
  // 【補足】末尾（新しい方）から走査し、実行中の要求は常に残し、終了済みは BTW_HISTORY_LIMIT 件まで残す。
  // 逆順に集めたので最後に reverse() で送信順に戻す。
  let settledBudget = BTW_HISTORY_LIMIT;
  const kept: BtwRequest[] = [];
  for (let index = requests.length - 1; index >= 0; index -= 1) {
    const request = requests[index];
    if (request.outcome === null) {
      kept.push(request);
    } else if (settledBudget > 0) {
      kept.push(request);
      settledBudget -= 1;
    }
  }
  return kept.reverse();
}

// 【補足】アプリ全体で共有する唯一のインスタンス。ダイアログが閉じても状態がここに残るため、
// 実行中の質問は継続し、/btw を開き直すと続きを表示できる。
export const btwHistoryStore = new BtwHistoryStore();
