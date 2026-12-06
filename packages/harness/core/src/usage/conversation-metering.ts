/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';

// 【補足】このファイルの役割: 会話（業務セッション）ごとの LLM 利用量（費用クレジットと入力トークン数）を計測・集計する。
// 「どの会話の費用か（帰属: attribution）」を AsyncLocalStorage（Java の ThreadLocal に近い、非同期処理用の文脈保持）
// で運び、withConversationMetering で包んだストリーム処理の中で記録された費用だけを、その会話に計上する。
// 主な利用箇所:
// - event-bus/llm/inference-round.ts: モデル呼び出しのストリームを withConversationMetering で包む
// - services/session-state-usage.ts: 応答の利用量を受け取ったときに recordScopedCredits を呼ぶ
// - event-bus/query/query-stream.ts: getConversationMetering(...).snapshot() で集計結果を読み出す
// 【補足】このファイルの中国語コメントには、直下に日本語訳を付けている。

// 【補足】外部に返す集計結果。credits は費用合計、contentLength はメイン会話の直近の入力トークン数。
export interface ConversationUsage {
  readonly credits?: number;
  readonly contentLength?: number;
}

// 【補足】計測の帰属情報（AsyncLocalStorage に入れる値）。
// - owner: 実行時オブジェクト（ランタイム）。同じ sessionId でも別インスタンスなら別集計にするためのキー
// - businessId: 業務上の会話 ID。これが無いと記録しない
// - role: メイン会話か、サブエージェントか。role が無い呼び出し（内部的な補助リクエスト等）は計上しない
interface MeteringScope {
  readonly owner: object;
  readonly sessionId: string;
  readonly businessId?: string;
  readonly role?: 'main' | 'subagent';
}

// 【補足】1 会話分の内部状態。requests は requestId → 費用 の Map（同じリクエストを二重計上しないため）。
interface UsageState {
  requests: Map<string, number>;
  contentLength?: number;
}

// 【補足】ランタイム（owner）ごとに 1 つ作られる集計器。sessions は sessionId → (businessId → UsageState) の二段 Map。
class ConversationMetering {
  private readonly sessions = new Map<string, Map<string, UsageState>>();

  // 【補足】指定した sessionId / businessId の状態を取得し、無ければ作って返す（get-or-create）。
  // `(session = new Map())` は代入式の値をそのまま引数に使う書き方。
  ensure(
    sessionId: string,
    businessId: string,
  ): UsageState {
    let session = this.sessions.get(sessionId);
    if (!session)
      this.sessions.set(
        sessionId,
        (session = new Map()),
      );

    let state = session.get(businessId);
    if (!state)
      session.set(
        businessId,
        (state = { requests: new Map() }),
      );

    return state;
  }

  // 【補足】セッション内の全会話について、[businessId, 集計結果] の配列を返す。
  // credits は記録済みリクエストの費用合計。値が無い項目はスプレッド `...{}` でプロパティごと省く。
  snapshot(sessionId: string): Array<[string, ConversationUsage]> {
    return [...(this.sessions.get(sessionId) ?? [])].map(([id, state]) => [
      id,
      {
        ...(state.requests.size
          ? { credits: [...state.requests.values()].reduce((a, b) => a + b, 0) }
          : {}),
        ...(state.contentLength !== undefined
          ? { contentLength: state.contentLength }
          : {}),
      },
    ]);
  }

  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }
}

// 【補足】owners はランタイムオブジェクト → 集計器 の WeakMap。キーのオブジェクトが不要になれば
// GC で自動的に消えるので、ランタイム破棄時に明示的な削除が要らない（Java の WeakHashMap に相当）。
// scope は「現在の非同期処理がどの会話に帰属するか」を保持する AsyncLocalStorage。
const owners = new WeakMap<object, ConversationMetering>();
const scope = new AsyncLocalStorage<MeteringScope>();

// （日本語訳）キャンセル用コールバックは別の非同期コンテキストで実行されることがあるため、
// バインド時点の会話の計量帰属（どの会話の費用か）を保持しておく。
// 【補足】現在の帰属情報を捕まえ、後で callback が呼ばれたときにその帰属の中で実行する関数を返す。
/** 取消回调可能在其他异步上下文里执行，绑定时保留原会话的计量归属。 */
export function bindConversationMetering<T>(callback: () => T): () => T {
  const current = scope.getStore();
  return current ? () => scope.run(
    current,
    callback
  ) : callback;
}

// （日本語訳）ランタイムオブジェクトごとに計量状態を分離し、同名 session を持つ別の実行インスタンス同士が
// 互いの状態を上書きしないようにする。
/** 按运行时对象隔离计量状态，避免同名 session 的不同运行实例互相覆盖。 */
export function getConversationMetering(owner: object): ConversationMetering {
  let meter = owners.get(owner);
  if (!meter)
    owners.set(
      owner,
      (meter = new ConversationMetering()),
    );

  return meter;
}

// （日本語訳）ストリームを読み取る・閉じるたびに元の帰属に入り直し、ストリーミング実行中の費用が
// 別の会話に計上されないようにする。
// 【補足】async function* は非同期ジェネレーター（for await で 1 件ずつ読める列）。処理の流れ:
// 1. create() を帰属情報付きで呼んで内側のイテレーターを作る。
// 2. next() のたびに scope.run(attribution, ...) で帰属を再設定してから 1 件読み、外へ yield する。
//    （ジェネレーターの再開は呼び出し側の非同期文脈で行われるため、毎回入り直さないと帰属が失われる）
// 3. 呼び出し側が途中で読むのをやめた場合（finished=false）、finally で内側の return() を呼び、
//    内側のストリームの後片付けも同じ帰属の中で行う。
/** 每次读取或关闭流时重新进入原归属，避免流式执行期间的费用记到其他会话。 */
export async function* withConversationMetering<T, R>(
  attribution: MeteringScope,
  create: () => AsyncGenerator<T, R>,
): AsyncGenerator<T, R> {
  const iterator = scope.run(
    attribution,
    create
  );
  let finished = false;

  try {
    while (true) {
      const next = await scope.run(
        attribution,
        () => iterator.next()
      );
      if (next.done) {
        finished = true;
        return next.value;
      }
      yield next.value;
    }
  } finally {
    if (!finished)
      await scope.run(
        attribution,
        () => iterator.return(undefined as R)
      );
  }
}

// 【補足】現在の帰属に対して、1 リクエスト分の費用を記録する。
// 帰属が無い・role が無い・businessId が無い・sessionId が一致しない場合は何もしない
// （別会話や計測対象外のリクエストに費用を付けないため）。
export function recordScopedCredits(
  sessionId: string,
  requestId: string,
  credits: number,
): void {
  const current = scope.getStore();
  if (!current?.role || !current.businessId || current.sessionId !== sessionId)
    return;
  const state = getConversationMetering(current.owner).ensure(
    sessionId,
    current.businessId,
  );

  // 同一个请求只累计一次费用；主代理和子代理的费用归入原业务会话。
  // （日本語訳）同じリクエストの費用は 1 回だけ計上する。メインエージェントとサブエージェントの費用は、
  // 元の業務会話にまとめて計上する。
  if (!state.requests.has(requestId))
    state.requests.set(
      requestId,
      credits,
    );
}

// 【補足】メイン会話（role === 'main'）の入力トークン数を記録する。不正値（非数値・無限大・負数）は無視する。
export function recordScopedInputTokens(tokens: number | undefined): void {
  const current = scope.getStore();
  if (
    current?.role !== 'main' ||
    !current.businessId ||
    typeof tokens !== 'number' ||
    !Number.isFinite(tokens) ||
    tokens < 0
  )
    return;
  // contentLength 取主代理最近一次有效输入 token 数，不累加子代理的上下文。
  // （日本語訳）contentLength にはメインエージェントの直近の有効な入力トークン数を入れ、
  // サブエージェントのコンテキスト分は加算しない。
  // 【補足】累積ではなく上書き。現在のコンテキストウィンドウの使用量の目安として使われる【推測】。
  getConversationMetering(current.owner).ensure(
    current.sessionId,
    current.businessId,
  ).contentLength = tokens;
}
