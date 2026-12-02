/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 実験機能「Todo Stop Guard」の状態機械（state machine）。
// TODO リスト（todo_write ツール）に未完了項目が残っているのにモデルが応答を終えようとしたとき、
// 自動で「続けて」とターンを継続させるかどうかを判定する。継続は最大 TODO_STOP_GUARD_MAX_ATTEMPTS 回。
// このクラスは判定と状態保持だけを行い、実際の継続プロンプト送信や Stop フック連携は
// Session.ts（#todoStopGuardStopPolicy など）が担う。
// 有効化条件（Session.ts のコンストラクタ）: 設定 experimental.todoStopGuard が true、
// bare モード / セーフモードでない、かつ tools.todoWrite.enabled が true。
// 主な状態:
//   - armed: 信頼できる TodoWriteTool の結果で未完了 TODO を観測し、ガードが「装填」された状態。
//   - suspended: ユーザーのキャンセル・エラー・プランモード等でガードを止めた状態（通常プロンプト開始まで）。
//   - retryPaused / awaitingQueuedPrompt: リトライ中 / キュー済みプロンプト待ちのため一時的に判定しない状態。
//   - attempts: 確定済みの継続回数。exhaustionReported: 上限到達を通知済みか。
export const TODO_STOP_GUARD_MAX_ATTEMPTS = 2;

// 【補足】継続 1 回分の情報。attempt は何回目の継続か、unfinishedCount は未完了 TODO 数。
// toolClosure は「TODO は完了済みだが、ガードによる継続ターン中に呼ばれたツールの結果をモデルへ
// 返して締めくくるための継続」であることを示す【推測】。`?: true` は「値は true のみ、または省略」という型。
export type TodoStopGuardContinuation = {
  attempt: number;
  maxAttempts: number;
  unfinishedCount: number;
  toolClosure?: true;
};

// 【補足】判定結果の判別可能ユニオン型（discriminated union）。`kind` の値で分岐すると、TypeScript が
// 各分岐でどのプロパティがあるかを絞り込む（Java の sealed interface + パターンマッチに近い）。
// - inactive: ガードは何もしない（通常どおり停止）
// - deferred: 関連するバックグラウンド入力があるので、今回は判断を見送ってそちらに譲る
// - continue: 継続ターンを起こす
// - exhausted: 上限回数に達したので継続をやめる（通知対象）
// `{ kind: 'continue' } & TodoStopGuardContinuation` の `&` は交差型（両方のプロパティを持つ型）。
export type TodoStopGuardDecision =
  | { kind: 'inactive' }
  | { kind: 'deferred' }
  | ({ kind: 'continue' } & TodoStopGuardContinuation)
  | ({ kind: 'exhausted' } & TodoStopGuardContinuation);

type StructuredTodo = {
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
};

// 【補足】ツール結果の表示データ（resultDisplay）が `{ type: 'todo_list', todos: [...] }` 形式で、
// 全 TODO が id / content / status（pending | in_progress | completed）を正しく持つ場合だけ配列を返す。
// 1 件でも形式が違えば null（信頼できない結果としてガードの状態を変えない）。
function parseStructuredTodos(value: unknown): StructuredTodo[] | null {
  if (typeof value !== 'object' || value === null) return null;

  const record = value as Record<string, unknown>;
  if (record['type'] !== 'todo_list' || !Array.isArray(record['todos'])) {
    return null;
  }

  for (const item of record['todos']) {
    if (typeof item !== 'object' || item === null) return null;
    const todo = item as Record<string, unknown>;
    if (
      typeof todo['id'] !== 'string' ||
      typeof todo['content'] !== 'string' ||
      (todo['status'] !== 'pending' &&
        todo['status'] !== 'in_progress' &&
        todo['status'] !== 'completed')
    ) {
      return null;
    }
  }

  return record['todos'] as StructuredTodo[];
}

// 【補足】Todo Stop Guard 本体。Session.ts がセッションごとに `new DaemonTodoStopGuard(enabled)` で 1 つ生成する。
// `#armed` などの `#` 付きフィールドは JavaScript のプライベートフィールド（実行時にも外部から
// アクセスできない。TypeScript の `private` はコンパイル時のみのチェック）。
// `constructor(readonly enabled: boolean)` はパラメータプロパティで、公開の読み取り専用フィールドになる。
export class DaemonTodoStopGuard {
  #armed = false;
  #unfinishedCount = 0;
  #attempts = 0;
  #suspended = false;
  #retryPaused = false;
  #awaitingQueuedPrompt = false;
  #exhaustionReported = false;

  constructor(readonly enabled: boolean) {}

  // 【補足】以下の getter は Session.ts が状態を問い合わせるためのもの:
  // - hasTrustedUnfinishedState / blocksUnrelatedAutomaticTurns: 装填済み・停止中でない・未完了あり。
  //   後者は「ガードが働いている間、無関係な自動ターン（キュー済みの自動プロンプト等）を割り込ませない」判定に使う。
  // - isHardSuspended: 停止（suspended）中か。
  // - hasCommittedContinuation: 継続を 1 回以上確定済みか。
  // - needsStopInspection: 停止時に decide() で判定すべきか（リトライ中・キュー待ちでもない）。
  get hasTrustedUnfinishedState(): boolean {
    return (
      this.enabled &&
      this.#armed &&
      !this.#suspended &&
      this.#unfinishedCount > 0
    );
  }

  get isHardSuspended(): boolean {
    return this.enabled && this.#suspended;
  }

  get hasCommittedContinuation(): boolean {
    return this.enabled && this.#attempts > 0;
  }

  get blocksUnrelatedAutomaticTurns(): boolean {
    return (
      this.enabled &&
      this.#armed &&
      !this.#suspended &&
      this.#unfinishedCount > 0
    );
  }

  get needsStopInspection(): boolean {
    return (
      this.enabled &&
      this.#armed &&
      !this.#suspended &&
      !this.#retryPaused &&
      !this.#awaitingQueuedPrompt &&
      this.#unfinishedCount > 0
    );
  }

  // 【補足】すべての状態を初期値に戻す。startOrdinaryPrompt() はユーザーの通常プロンプト開始時のリセット、
  // blockUntilOrdinaryPromptStarts() はリセットしたうえで次の通常プロンプトまで停止させる。
  // resumeTrustedPrompt() は信頼できる継続プロンプトの開始時に一時停止フラグだけを解除する。
  clearTrust(): void {
    this.#armed = false;
    this.#unfinishedCount = 0;
    this.#attempts = 0;
    this.#suspended = false;
    this.#retryPaused = false;
    this.#awaitingQueuedPrompt = false;
    this.#exhaustionReported = false;
  }

  startOrdinaryPrompt(): void {
    this.clearTrust();
  }

  resumeTrustedPrompt(): void {
    this.#awaitingQueuedPrompt = false;
    this.#retryPaused = false;
  }

  blockUntilOrdinaryPromptStarts(): void {
    this.clearTrust();
    this.#suspended = true;
  }

  // 【補足】ターンの途中でユーザー入力を受け取ったとき、継続回数をリセットする
  // （ユーザーが関与したので、そこから改めて最大回数まで継続を許す）。
  acceptMidTurnUserInput(): void {
    if (!this.enabled || this.#suspended) return;
    if (!this.#armed && this.#attempts === 0) return;
    this.#attempts = 0;
    this.#retryPaused = false;
    this.#awaitingQueuedPrompt = false;
    this.#exhaustionReported = false;
  }

  // 【補足】信頼できる TodoWriteTool の成功結果を観測する。Session.ts のツール実行完了処理から、
  // allowArm = 「プランモードでない」として呼ばれる。
  // - 形式が不正なら何もせず false。
  // - プランモード中（allowArm=false）ならガードを停止させる（プラン作成中に自動継続させないため）。
  // - 未完了数を数え、0 なら装填解除、1 以上なら（停止中でなければ）装填する。
  // 戻り値は「有効な TODO 結果として扱ったか」。
  observeTodoWrite(resultDisplay: unknown, allowArm: boolean): boolean {
    if (!this.enabled) return false;

    const todos = parseStructuredTodos(resultDisplay);
    if (todos === null) return false;

    if (!allowArm) {
      this.blockUntilOrdinaryPromptStarts();
      return true;
    }

    this.#unfinishedCount = todos.filter(
      (todo) => todo.status === 'pending' || todo.status === 'in_progress',
    ).length;
    this.#exhaustionReported = false;

    if (this.#unfinishedCount === 0) {
      this.#armed = false;
      return true;
    }

    if (!this.#suspended) this.#armed = true;
    return true;
  }

  // 【補足】suspend(): キャンセル・エラー等でガードを止める（Session.ts の多数の失敗経路から呼ばれる）。
  // pauseForTrustedRetry(): 自動リトライ中は判定を一時停止する。
  // awaitQueuedPrompt(): ホストがキューに積んだプロンプトを待つ間、判定を一時停止する（ガード対象なら true）。
  suspend(): void {
    if (!this.enabled) return;
    this.#suspended = true;
    this.#awaitingQueuedPrompt = false;
  }

  pauseForTrustedRetry(): void {
    if (!this.#armed) return;
    this.#retryPaused = true;
    this.#awaitingQueuedPrompt = false;
  }

  awaitQueuedPrompt(): boolean {
    if ((!this.#armed && this.#attempts === 0) || this.#suspended) return false;
    this.#awaitingQueuedPrompt = true;
    return true;
  }

  // 【補足】モデルが停止しようとした時点での判定。判定不要なら inactive、関連するバックグラウンド入力が
  // あれば deferred、継続回数が上限なら exhausted、それ以外は次の attempt 番号で continue を返す。
  // ここでは attempts を進めない（確定は commitContinuation() で行う 2 段階方式）。
  decide(hasRelevantBackgroundInput: boolean): TodoStopGuardDecision {
    if (!this.needsStopInspection) return { kind: 'inactive' };
    if (hasRelevantBackgroundInput) return { kind: 'deferred' };

    if (this.#attempts >= TODO_STOP_GUARD_MAX_ATTEMPTS) {
      return {
        kind: 'exhausted',
        attempt: this.#attempts,
        maxAttempts: TODO_STOP_GUARD_MAX_ATTEMPTS,
        unfinishedCount: this.#unfinishedCount,
      };
    }

    return {
      kind: 'continue',
      attempt: this.#attempts + 1,
      maxAttempts: TODO_STOP_GUARD_MAX_ATTEMPTS,
      unfinishedCount: this.#unfinishedCount,
    };
  }

  // 【補足】ガードによる継続ターンがツール呼び出しで終わった後の判定。未完了 TODO が残っていれば decide() と同じ。
  // すべて完了していても、currentAttempt が確定済み回数と一致し上限未満なら、toolClosure 付きの continue を返す
  // （ツール結果をモデルへ返してターンを締めくくらせるため【推測】）。呼び出し元: Session.ts のターンループ。
  decideToolClosure(
    currentAttempt: number,
    hasRelevantBackgroundInput: boolean,
  ): TodoStopGuardDecision {
    if (this.#unfinishedCount > 0) {
      return this.decide(hasRelevantBackgroundInput);
    }
    if (
      !this.enabled ||
      this.#suspended ||
      this.#retryPaused ||
      this.#awaitingQueuedPrompt ||
      this.#attempts !== currentAttempt
    ) {
      return { kind: 'inactive' };
    }
    if (hasRelevantBackgroundInput) return { kind: 'deferred' };
    if (currentAttempt >= TODO_STOP_GUARD_MAX_ATTEMPTS) {
      return { kind: 'inactive' };
    }
    return {
      kind: 'continue',
      attempt: currentAttempt + 1,
      maxAttempts: TODO_STOP_GUARD_MAX_ATTEMPTS,
      unfinishedCount: 0,
      toolClosure: true,
    };
  }

  // 【補足】decide() / decideToolClosure() が返した継続を実際に実行する直前に確定させる。
  // 判定後に状態が変わっていた（停止された・回数がずれた・上限超過）場合は false を返し、継続を取りやめさせる。
  // 非同期処理の間に別経路で状態が変わる競合を防ぐための再検証。
  commitContinuation(attempt: number): boolean {
    const canCloseTools =
      this.enabled &&
      this.#unfinishedCount === 0 &&
      this.#attempts > 0 &&
      !this.#suspended &&
      !this.#retryPaused &&
      !this.#awaitingQueuedPrompt;
    if (
      (!this.needsStopInspection && !canCloseTools) ||
      attempt !== this.#attempts + 1 ||
      attempt > TODO_STOP_GUARD_MAX_ATTEMPTS
    ) {
      return false;
    }
    this.#attempts = attempt;
    return true;
  }

  // 【補足】上限到達の通知を 1 回だけにするためのフラグ設定。初回のみ true を返し、同時にガードを停止する。
  markExhaustionReported(): boolean {
    if (this.#exhaustionReported) return false;
    this.#exhaustionReported = true;
    this.#suspended = true;
    return true;
  }
}
