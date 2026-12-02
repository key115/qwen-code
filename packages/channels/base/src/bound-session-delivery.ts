/**
 * Delivery failures for prompts injected into PR-bound sessions the channel
 * does not own. The cases drive different adapter behavior: a gone session
 * falls back to the normal channel path; a full queue or a temporarily
 * unavailable session/workspace is backpressure that defers the event
 * without consuming the failure budget.
 *
 * 日本語
 * チャネルが所有していない、PR に紐付いた（PR-bound）セッションへ注入したプロンプトの配信失敗を表すエラー群。
 * ケースごとにアダプターの振る舞いが変わる: セッションが消えていれば通常のチャネル経路にフォールバックし、
 * キューが満杯、またはセッション/ワークスペースが一時的に使えない場合はバックプレッシャー（backpressure）として扱い、
 * 失敗回数の予算（failure budget）を消費せずにイベントを後回しにする。
 */

// 【補足】このファイルの役割: デーモン（qwen serve）側の既存セッションへプロンプトを送る際の失敗種別を
// エラークラスで区別する。送る側は packages/cli/src/commands/channel/daemon-worker.ts で HTTP 応答
// （404/429/503 等）をこれらのエラーに変換して throw し、受ける側は
// packages/channels/github/src/GithubAdapter.ts が `instanceof` で種別を判定して
// 「フォールバック」「延期（再試行回数を消費しない）」「通常の失敗」を振り分ける。
// Java の独自例外クラス（extends Exception）と同じ発想で、`name` を明示するのはスタックトレースや
// ログで種別を識別しやすくするため。
//
// 【補足】`constructor(readonly sessionId: string)` は TypeScript の「パラメータプロパティ」構文で、
// 引数宣言と同時に読み取り専用フィールドを定義・代入する（Java ならフィールド宣言＋コンストラクタ内代入に相当）。

// 【補足】バインド先セッションが既に存在しない（デーモン側で 404 等）。アダプターは通常のチャネル経路に戻す。

export class BoundSessionGoneError extends Error {
  constructor(readonly sessionId: string) {
    super(`Bound session ${sessionId} no longer exists`);
    this.name = 'BoundSessionGoneError';
  }
}

// 【補足】バインド先セッションのプロンプトキューが満杯。後で再試行すべきバックプレッシャーとして扱う。
export class BoundSessionQueueFullError extends Error {
  constructor(readonly sessionId: string) {
    super(`Prompt queue of bound session ${sessionId} is full`);
    this.name = 'BoundSessionQueueFullError';
  }
}

/**
 * The session or its owning workspace is temporarily unavailable (workspace
 * draining/restarting, session limit reached, restore in progress). Like a
 * full queue this is retry-later backpressure, not a delivery failure: the
 * daemon even sends Retry-After for it. Burning the attempt budget on these
 * steady-state conditions would silently lose the event after three polls.
 *
 * 日本語
 * セッション、またはそれを所有するワークスペースが一時的に利用できない状態（ワークスペースのドレイン中/再起動中、
 * セッション数上限に到達、復元処理中など）。キュー満杯と同様に「後で再試行」のバックプレッシャーであって配信失敗ではない。
 * 実際デーモンはこの場合に Retry-After ヘッダーまで返す。こうした定常的に起こりうる状態で試行回数の予算を
 * 消費してしまうと、3 回ポーリングした後にイベントが黙って失われてしまう。
 *
 * 【補足】`detail` は任意引数（`?`）。指定されたときだけメッセージ末尾に `: 詳細` を付ける。
 */
export class BoundSessionUnavailableError extends Error {
  constructor(
    readonly sessionId: string,
    detail?: string,
  ) {
    super(
      `Bound session ${sessionId} is temporarily unavailable${detail ? `: ${detail}` : ''}`,
    );
    this.name = 'BoundSessionUnavailableError';
  }
}
