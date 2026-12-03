/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッション再開（resume）時にトランスクリプト（会話履歴 JSONL）を読む処理の
// 「予算（budget）」と「同時実行の制御」を担当する。
// - ResumeReadLimits: 1 行の最大バイト数・保持エントリ数・ネスト深さ・タイムアウト等の上限値
// - ResumeReadAttempt: 1 回の読み取り試行。上限チェック、キャンセル（AbortSignal）、タイムアウトを一括管理する
// - beginResumeRead(): プロセス全体で同時に 1 つの試行だけを走らせ、残りは待ち行列（最大 8 件）に並べる
// 主な呼び出し元: store.ts、resume-reader.ts、../worktree-discovery.ts、
// packages/harness/cli/src/thread-manager/thread-session/threadSession.ts。
// 既定では全上限が Infinity（無制限）で、上限は呼び出し側が明示した場合だけ効く。

// 【補足】読み取り上限の型。各項目の意味:
// - maxLineBytes: JSONL 1 行あたりの最大バイト数
// - maxRetainedBytes / maxRetainedEntries: メモリに保持するエントリの合計バイト数・件数
// - maxStructureBytes / maxStructureEntries: 親子関係などの構造情報として保持する量
// - maxMetadataBytes: メタデータ系エントリ（タイトル等）として保持する量
// - maxNestedItemsPerEntry / maxNestedItems: JSON の入れ子要素数（1 エントリあたり / 合計）
// - maxDepth: JSON の入れ子の深さ
// - maxReadBytes: ファイルから読んだ総バイト数
// - timeoutMs: 試行全体の制限時間
// readonly は Java の final フィールドに近い（型レベルでの再代入禁止）。
export type ResumeReadLimits = {
  readonly maxLineBytes: number;
  readonly maxRetainedBytes: number;
  readonly maxRetainedEntries: number;
  readonly maxStructureBytes: number;
  readonly maxStructureEntries: number;
  readonly maxMetadataBytes: number;
  readonly maxNestedItemsPerEntry: number;
  readonly maxNestedItems: number;
  readonly maxDepth: number;
  readonly maxReadBytes: number;
  readonly timeoutMs: number;
};

/**
 * Persisted transcripts have no size, count, depth or duration ceiling. Normal
 * restores rely on streaming reads and compact-tail projection, not rejection
 * of previously readable history. Finite limits remain opt-in for callers
 * that explicitly need them; admission, cancellation and snapshot checks are
 * independent of these limits.
 *
 * 日本語
 * 保存済みトランスクリプトには、サイズ・件数・深さ・所要時間のいずれにも上限を設けない。
 * 通常の復元はストリーミング読み込みと「compact 以降の末尾だけを投影する（compact-tail projection）」
 * 仕組みに頼っており、以前は読めていた履歴を上限超過で拒否することはしない。
 * 有限の上限は、明示的に必要とする呼び出し側だけがオプトインで使う。
 * 準入制御（admission）・キャンセル・スナップショット検査はこれらの上限とは独立して動く。
 * 【補足】Object.freeze() で凍結しているので、この既定値オブジェクトを書き換えることはできない。
 */
export const DEFAULT_RESUME_READ_LIMITS: ResumeReadLimits = Object.freeze({
  maxLineBytes: Infinity,
  maxRetainedBytes: Infinity,
  maxRetainedEntries: Infinity,
  maxStructureBytes: Infinity,
  maxStructureEntries: Infinity,
  maxMetadataBytes: Infinity,
  maxNestedItemsPerEntry: Infinity,
  maxNestedItems: Infinity,
  maxDepth: Infinity,
  maxReadBytes: Infinity,
  timeoutMs: Infinity,
});

/** Returns Infinity if the entry exceeds a limit. The text budget can reject an entry before serialization. （上限を超えたエントリには Infinity を返す。文字数予算（maxTextChars）を使えば JSON 文字列化の前にエントリを拒否できる。） */
// 【補足】JSON 値（パース済みエントリ）の入れ子要素数を数える。
// 再帰ではなく明示的なスタックで深さ優先に走査するので、深い入れ子でもコールスタックが溢れない。
// 手順:
// 1. スタックから要素を取り出し、オブジェクト/配列でなければ飛ばす
// 2. 深さが maxDepth を超えたら即 Infinity（＝拒否）
// 3. 配列なら長さで先に上限判定してから子を積む。オブジェクトなら自前のキーごとにキー長を文字数予算から引いて子を積む
// 4. 文字列の子は長さを文字数予算から引く。256 件ごとに check()（タイムアウト・キャンセル確認）を呼ぶ
// 戻り値は要素数。どこかで上限を超えたら Infinity。
// 引数の分割代入 `{ check, maxTextChars = Infinity } = {}` は、オプション引数オブジェクトに既定値を与える TS/JS の書き方。
export function countResumeEntryItems(
  value: unknown,
  limits: Pick<ResumeReadLimits, 'maxDepth' | 'maxNestedItemsPerEntry'>,
  {check, maxTextChars = Infinity}: { check?: () => void; maxTextChars?: number } = {},
): number {
  let stringBudget = maxTextChars;
  const stack: Array<{ value: unknown; depth: number }> = [
    { value, depth: 1 },
  ];
  let count = 0;
  const addChild = (child: unknown, depth: number) => {
    ++count;
    if (typeof child === 'string') stringBudget -= child.length;
    if ((count & 255) === 0) check?.();
    if (child !== null && typeof child === 'object')
      stack.push({ value: child, depth });
  };
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.value === null || typeof current.value !== 'object') continue;
    if (current.depth > limits.maxDepth) return Infinity;
    if (Array.isArray(current.value)) {
      if (current.value.length > limits.maxNestedItemsPerEntry - count)
        return Infinity;
      for (let index = 0; index < current.value.length; index++) {
        addChild(current.value[index], current.depth + 1);
      }
    } else {
      const record = current.value as Record<string, unknown>;
      for (const key in record) {
        if (Object.hasOwn(record, key)) {
          stringBudget -= key.length;
          if (count >= limits.maxNestedItemsPerEntry || stringBudget < 0) return Infinity;
          addChild(record[key], current.depth + 1);
        }
      }
    }
  }
  return stringBudget < 0 ? Infinity : count;
}

// 【補足】resume 読み取り失敗の理由。ユニオン型（Java の enum に近いが実体は文字列リテラル）。
// budget=上限超過 / snapshot=読み取り中にファイルが変わり再試行も失敗 / conflict=競合 /
// cancelled=呼び出し側の中断 / timeout=時間切れ / busy=待ち行列が満杯 / unsafe=上限値自体が不正など
export type ResumeReadErrorReason =
  | 'budget'
  | 'snapshot'
  | 'conflict'
  | 'cancelled'
  | 'timeout'
  | 'busy'
  | 'unsafe';

export class ResumeReadError extends Error {
  readonly code: string;
  readonly reason: ResumeReadErrorReason;

  constructor(reason: ResumeReadErrorReason) {
    // reason/code 是稳定契约；对外日志把 budget 明确写成 budget-over-limit，
    // 与“结构不安全”区分开。
    // reason / code は呼び出し側が依存する安定した契約（contract）。外部向けログでは budget を
    // 「budget-over-limit」と明記し、「構造が安全でない（unsafe）」と区別できるようにする。
    // 【補足】code は例: 'RESUME_READ_BUDGET'。呼び出し側はメッセージ文字列ではなく code / reason で分岐する。
    const label = reason === 'budget' ? 'budget-over-limit' : reason;
    super(`Transcript resume failed: ${label}.`);
    this.name = 'ResumeReadError';
    this.reason = reason;
    this.code = `RESUME_READ_${reason.toUpperCase()}`;
  }
}

// 【補足】`value is ResumeReadError` は型ガード（type guard）。true を返した分岐内では
// TypeScript が value を ResumeReadError 型として扱う（Java の instanceof 後のキャストを自動で行うイメージ）。
export function isResumeReadError(value: unknown): value is ResumeReadError {
  return value instanceof ResumeReadError;
}

export interface ResumeReadStats {
  readonly bytesRead: number;
  readonly retainedBytes: number;
  readonly retainedEntries: number;
  readonly nestedItems: number;
  readonly metadataBytes: number;
  readonly metadataEntries: number;
  readonly structureBytes: number;
  readonly structureEntries: number;
  readonly snapshotRetries: number;
}

// 【補足】1 回の resume 読み取り試行の公開インターフェース。読み取り側（resume-reader.ts / store.ts など）は
// 読み進めるたびに addReadBytes() / retain() / addStructure() で消費量を申告し、上限超過なら例外で止まる。
// - signal: 試行が終わる（失敗・キャンセル・タイムアウト・finish）と abort される。I/O の中断に渡す
// - check(): 終了済みか・期限切れかを確認し、そうなら ResumeReadError を投げる
// - validateValue(): パース済み JSON の入れ子要素数を数え上限判定する
// - reset*(): 投影をやり直す（例: compact 境界を見つけて前半を捨てる）ときに保持量をリセットする
// - retrySnapshot(): 読み取り中にファイルが変わった場合の再試行。1 回までしか許されない
// - run(): 非同期処理をこの試行の管理下で実行する
// - finish(): 試行を終了し、待ち行列の次の試行に順番を譲る
export interface ResumeReadAttempt {
  readonly signal: AbortSignal;
  readonly limits: ResumeReadLimits;
  readonly stats: ResumeReadStats;
  check(): void;
  addReadBytes(n: number): void;
  checkLineBytes(n: number): void;
  validateValue(value: unknown): number;
  retain(bytes: number, nestedItems?: number, metadata?: boolean): void;
  resetRetained(): void;
  addStructure(bytes: number, entries?: number): void;
  resetStructure(): void;
  retrySnapshot(): void;
  run<T>(operation: () => Promise<T>): Promise<T>;
  /** 是否有外层 run() 仍在执行；用于避免嵌套持有者提前释放共享名额。 （外側の run() がまだ実行中かどうか。入れ子で試行を借りている側が、共有の実行枠を早まって解放しないために使う。） */
  hasActiveRun(): boolean;
  finish(): void;
}

// 【補足】モジュールレベルの状態（Java の static フィールド相当）。プロセス全体で
// 実行中の試行は activeAttempt の 1 つだけで、他は waitingAttempts に FIFO で並ぶ。
// 大きな履歴の読み取りが並行して走るとメモリと I/O を食い合うため、直列化している【推測】。
let activeAttempt: ManagedResumeReadAttempt | undefined;
const waitingAttempts: ManagedResumeReadAttempt[] = [];
const MAX_WAITING_ATTEMPTS = 8;

// 【補足】resume 読み取り試行を開始し、実行枠が割り当てられた（admit された）時点で resolve する。
// 手順:
// 1. 既に signal が中断済みなら即 cancelled
// 2. 既定値と呼び出し側の上限をマージして凍結し、Infinity 以外が非負の安全な整数かを検証（不正なら unsafe）
// 3. 実行中の試行があり待ち行列も満杯（8 件）なら busy で即失敗
// 4. 空いていれば自分が activeAttempt に、そうでなければ待ち行列に入る。start() で中断リスナーとタイマーを登録
// 5. 自分の順番が来たら admit() → Promise が resolve し、呼び出し側に試行が返る
// 呼び出し側は使い終わったら必ず finish() を呼ぶ必要がある（呼ばないと後続の試行が永久に待つ）。
export async function beginResumeRead(
  options: { signal?: AbortSignal; limits?: Partial<ResumeReadLimits> } = {},
): Promise<ResumeReadAttempt> {
  const startedAt = performance.now();
  if (options.signal?.aborted) throw new ResumeReadError('cancelled');
  const limits = Object.freeze({
    ...DEFAULT_RESUME_READ_LIMITS,
    ...options.limits,
  });
  for (const value of Object.values(limits)) {
    if (value !== Infinity && (!Number.isSafeInteger(value) || value < 0)) {
      throw new ResumeReadError('unsafe');
    }
  }
  if (activeAttempt && waitingAttempts.length >= MAX_WAITING_ATTEMPTS) {
    throw new ResumeReadError('busy');
  }
  const attempt = await new Promise<ManagedResumeReadAttempt>(
    (resolve, reject) => {
      const candidate = new ManagedResumeReadAttempt(
        limits,
        startedAt,
        options.signal,
        resolve,
        reject,
      );
      if (activeAttempt) waitingAttempts.push(candidate);
      else activeAttempt = candidate;
      candidate.start();
      if (activeAttempt === candidate) candidate.admit();
    },
  );
  attempt.check();
  return attempt;
}

// 【補足】試行を待ち行列から外し、それが実行中の試行だったなら次の待機者を先頭から取り出して admit する。
function releaseAttempt(attempt: ManagedResumeReadAttempt): void {
  const index = waitingAttempts.indexOf(attempt);
  if (index >= 0) waitingAttempts.splice(index, 1);
  if (activeAttempt !== attempt) return;
  activeAttempt = waitingAttempts.shift();
  activeAttempt?.admit();
}

// 【補足】ResumeReadAttempt の実装。状態の意味:
// - terminalError: 一度セットされたら以降のすべての check() がこのエラーを投げる（終了状態）
// - finished: finish() 済みか
// - released: 実行枠（activeAttempt）を返却済みか
// - running: 実行中の run() の入れ子数。0 になるまで枠は返さない
// - counters: 消費量の統計（stats で凍結コピーを返す）
// 外部の AbortSignal が中断されると onAbort → stop('cancelled') で終了状態になる。
class ManagedResumeReadAttempt implements ResumeReadAttempt {
  private readonly abortController = new AbortController();
  readonly signal = this.abortController.signal;
  private readonly deadline: number;
  private timer?: ReturnType<typeof setTimeout>;
  private terminalError?: ResumeReadError;
  private finished = false;
  private released = false;
  private running = 0;
  private counters = {
    bytesRead: 0,
    retainedBytes: 0,
    retainedEntries: 0,
    nestedItems: 0,
    metadataBytes: 0,
    metadataEntries: 0,
    structureBytes: 0,
    structureEntries: 0,
    snapshotRetries: 0,
  };
  private readonly onAbort = () => this.stop(new ResumeReadError('cancelled'));
  private readonly unboundedNesting: boolean;

  constructor(
    readonly limits: ResumeReadLimits,
    startedAt: number,
    private readonly externalSignal: AbortSignal | undefined,
    private readonly resolveAdmission: (
      attempt: ManagedResumeReadAttempt,
    ) => void,
    private readonly rejectAdmission: (error: ResumeReadError) => void,
  ) {
    this.deadline = startedAt + limits.timeoutMs;
    this.unboundedNesting =
      limits.maxDepth === Infinity &&
      limits.maxNestedItemsPerEntry === Infinity &&
      limits.maxNestedItems === Infinity;
  }

  get stats(): ResumeReadStats {
    return Object.freeze({ ...this.counters });
  }

  start(): void {
    this.externalSignal?.addEventListener('abort', this.onAbort, {
      once: true,
    });
    if (this.externalSignal?.aborted) {
      this.onAbort();
      return;
    }
    // setTimeout(Infinity) overflows to a short timer; unlimited reads must
    // retain their cancellation listener without scheduling any deadline.
    // setTimeout(Infinity) はオーバーフローして極短いタイマーになってしまう。無制限の読み取りは
    // キャンセル用リスナーだけを保持し、期限タイマーは一切登録しない。
    // 【補足】timer.unref() は「このタイマーだけが残っていてもプロセス終了を妨げない」という Node.js の指定。
    if (this.deadline === Infinity) return;
    const remaining = this.deadline - performance.now();
    if (remaining <= 0) {
      this.stop(new ResumeReadError('timeout'));
      return;
    }
    this.timer = setTimeout(
      () => this.stop(new ResumeReadError('timeout')),
      remaining,
    );
    this.timer.unref();
  }

  admit(): void {
    try {
      this.check();
      this.resolveAdmission(this);
    } catch {
      // check 已完成终态和队列清理，排队 Promise 由 finish 拒绝。
      // check() の中で既に終了状態への遷移と待ち行列の後片付けが済んでいる。待機中の Promise は finish() が reject する。
    }
  }

  check(): void {
    if (this.terminalError) throw this.terminalError;
    if (performance.now() >= this.deadline) this.fail('timeout');
  }

  private stop(error: ResumeReadError): void {
    this.terminalError ??= error;
    this.finish();
  }

  private fail(reason: ResumeReadErrorReason): never {
    this.stop(new ResumeReadError(reason));
    throw this.terminalError;
  }

  // 【補足】current + delta > limit を判定する。`current + delta` と書かず `limit - current` と比べているのは、
  // limit が Infinity でも大きな数でも計算が破綻しない（オーバーフロー的な誤判定を避ける）ため【推測】。
  private checkAddition(current: number, delta: number, limit: number): void {
    if (delta > limit - current) this.fail('budget');
  }

  addReadBytes(n: number): void {
    this.check();
    this.checkAddition(this.counters.bytesRead, n, this.limits.maxReadBytes);
    this.counters.bytesRead += n;
  }

  checkLineBytes(n: number): void {
    this.check();
    this.checkAddition(0, n, this.limits.maxLineBytes);
  }

  validateValue(value: unknown): number {
    this.check();
    // 嵌套预算全为 Infinity 时全树遍历不可能拒绝任何记录，属于纯开销；
    // 直接返回 0 只影响 nestedItems 统计口径，不改变任何拒绝语义。
    // 入れ子の予算がすべて Infinity なら、全体を走査しても何も拒否できないので純粋なオーバーヘッドになる。
    // ここで 0 を返しても nestedItems 統計の数え方が変わるだけで、拒否の挙動は一切変わらない。
    if (this.unboundedNesting) return 0;
    const count = countResumeEntryItems(value, this.limits, { check: () => this.check() });
    if (!Number.isFinite(count)) this.fail('budget');
    this.check();
    return count;
  }

  // 【補足】1 エントリをメモリに保持することを申告する。全上限を先にチェックしてから
  // カウンターを加算するので、途中で失敗しても統計が中途半端に増えることはない。
  retain(bytes: number, nestedItems = 0, metadata = false): void {
    this.check();
    this.checkAddition(
      this.counters.retainedBytes,
      bytes,
      this.limits.maxRetainedBytes,
    );
    this.checkAddition(
      this.counters.retainedEntries,
      1,
      this.limits.maxRetainedEntries,
    );
    this.checkAddition(0, nestedItems, this.limits.maxNestedItemsPerEntry);
    this.checkAddition(
      this.counters.nestedItems,
      nestedItems,
      this.limits.maxNestedItems,
    );
    if (metadata) {
      this.checkAddition(
        this.counters.metadataBytes,
        bytes,
        this.limits.maxMetadataBytes,
      );
    }
    this.counters.retainedBytes += bytes;
    this.counters.retainedEntries++;
    this.counters.nestedItems += nestedItems;
    if (metadata) {
      this.counters.metadataBytes += bytes;
      this.counters.metadataEntries++;
    }
  }

  resetRetained(): void {
    this.counters.retainedBytes = 0;
    this.counters.retainedEntries = 0;
    this.counters.nestedItems = 0;
    this.counters.metadataBytes = 0;
    this.counters.metadataEntries = 0;
  }

  addStructure(bytes: number, entries = 1): void {
    this.check();
    this.checkAddition(
      this.counters.structureBytes,
      bytes,
      this.limits.maxStructureBytes,
    );
    this.checkAddition(
      this.counters.structureEntries,
      entries,
      this.limits.maxStructureEntries,
    );
    this.counters.structureBytes += bytes;
    this.counters.structureEntries += entries;
  }

  resetStructure(): void {
    this.counters.structureBytes = 0;
    this.counters.structureEntries = 0;
  }

  // 【補足】読み取り中にファイルが変化したとき、読み直しを 1 回だけ許可する。2 回目は 'snapshot' で失敗。
  // 書き込みが続いている最中に無限に読み直すのを防ぐ。
  retrySnapshot(): void {
    this.check();
    if (this.counters.snapshotRetries >= 1) this.fail('snapshot');
    this.counters.snapshotRetries++;
  }

  /**
   * 允许嵌套调用：running 计数保证只有所有外层都退出且已 finish 时才归还准入，
   * 内层不能提前释放外层仍在使用的共享名额。
   *
   * 日本語
   * 入れ子での呼び出しを許す。running カウンターにより、外側の run() がすべて抜け、かつ finish 済みの
   * ときにだけ実行枠を返却する。内側の run() が、外側がまだ使っている共有枠を先に解放することはない。
   * 【補足】エラー時の流れ: 期限切れなら timeout に確定 → ResumeReadError なら終了状態にして投げ直す。
   * それ以外（I/O エラー等）は終了状態を書き換えずにそのまま投げる。
   */
  async run<T>(operation: () => Promise<T>): Promise<T> {
    this.check();
    this.running++;
    try {
      const result = await operation();
      this.check();
      return result;
    } catch (error) {
      if (!this.terminalError && performance.now() >= this.deadline) {
        this.stop(new ResumeReadError('timeout'));
      }
      const failure = this.terminalError ?? error;
      // 非恢复错误不改写终态：交给持有方 finally 释放，否则嵌套 run 会把真实
      // I/O / 投影错误覆盖成 cancelled，并让共享 attempt 的其余候选无法继续。
      // resume 用エラー以外では終了状態を書き換えない。解放は持ち主側の finally に任せる。
      // そうしないと、入れ子の run() が本当の I/O エラーや投影エラーを cancelled で上書きしてしまい、
      // 共有している試行で処理するはずの残りの候補も続行できなくなる。
      if (isResumeReadError(failure)) this.stop(failure);
      throw failure;
    } finally {
      this.running--;
      this.releaseIfStopped();
    }
  }

  hasActiveRun(): boolean {
    return this.running > 0;
  }

  // 【補足】試行を終了する（冪等: 何度呼んでもよい）。初回だけ以下を行う:
  // 終了エラー確定（未設定なら cancelled）→ タイマー解除 → 外部 signal のリスナー解除 →
  // 内部 AbortController を abort（signal を渡した I/O が中断される）→ 待機中だった場合の Promise を reject。
  // その後、run() が残っていなければ実行枠を返却する。
  finish(): void {
    if (!this.finished) {
      this.finished = true;
      this.terminalError ??= new ResumeReadError('cancelled');
      clearTimeout(this.timer);
      this.timer = undefined;
      this.externalSignal?.removeEventListener('abort', this.onAbort);
      this.abortController.abort(this.terminalError);
      this.rejectAdmission(this.terminalError);
    }
    this.releaseIfStopped();
  }

  private releaseIfStopped(): void {
    // 取消只标记终态；仍在排空的读取必须先进入 finally，避免新旧扫描并行。
    // キャンセルは終了状態の印を付けるだけ。まだ処理を排出中の読み取りが finally に到達するまで枠を返さず、
    // 古い走査と新しい走査が並行して動くのを防ぐ。
    if (!this.finished || this.running > 0 || this.released) return;
    this.released = true;
    releaseAttempt(this);
  }
}
