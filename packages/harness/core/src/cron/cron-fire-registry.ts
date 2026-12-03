/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * One session's parked fires.
 *
 * A trigger only enqueues a prompt; the run happens later in the agent loop.
 * Threading a fire id through `QueuedCommand` would mean editing the TUI,
 * headless and ACP dispatch paths separately, and any one of them left
 * unedited would silently charge a run to the wrong task — so the fire is
 * parked instead, and the agent loop claims it by recognising the prompt
 * prefix that `cronManager.ts` stamps on every scheduled prompt.
 *
 * Parked on the owning `CronManager` rather than process-wide: claiming splices
 * from the front, so a shared registry would let session B's turn take the fire
 * session A parked and charge it against the wrong task's allowance.
 *
 * `CronManager` holds one instance, so it is session-scoped by construction and
 * is released with its `Config` — no eviction hook, and no session key that a
 * future caller can forget to pass.
 *
 * 日本語
 * 1 つのセッションの「保留中の発火（parked fire）」。
 *
 * トリガー（スケジューラの発火）はプロンプトをキューに積むだけで、実際の実行は後でエージェント
 * ループ内で起こる。発火 ID を `QueuedCommand` 経由で受け渡そうとすると、TUI・headless・ACP の
 * 各ディスパッチ経路を個別に修正する必要があり、どれか 1 つでも修正し忘れると、実行コストが
 * 黙って別のタスクに計上されてしまう。そこで発火をここに保留しておき、エージェントループは
 * `cronManager.ts` がすべてのスケジュール済みプロンプトに付けるプレフィックスを見分けて、
 * それを受け取る（claim する）。
 *
 * 保留先はプロセス全体ではなく、所有者の `CronManager` である。claim は先頭から取り出すので、
 * 共有レジストリにするとセッション B のターンがセッション A の保留した発火を取ってしまい、
 * 間違ったタスクの予算枠（allowance）に計上してしまう。
 *
 * `CronManager` がインスタンスを 1 つ持つので、構造上セッション単位になり、`Config` と一緒に
 * 解放される — 削除用フックも、将来の呼び出し側が渡し忘れうるセッションキーも不要。
 *
 * 【補足】このファイルの役割: 「どのタスクの発火でこのターンが走ったか」を後から突き合わせる
 * ための待合所。流れは次のとおり:
 *   1. cronManager.ts がタスク発火時にプロンプト先頭へマーカーを付けてキューに積み、
 *      同時に registerFire() で発火情報（taskId / isWakeup）をここに保留する。
 *   2. ターン開始時に cron-turn.ts の CronTurn.prepare() → CronManager.claimPendingFires() →
 *      本クラスの claimPendingFires() で、プロンプト内のマーカー数だけ発火を取り出す。
 *   3. ターン終了時に CronTurn.finish() がコストを取り出した発火に按分して計上する。
 */

/**
 * Prefix `cronManager.ts` stamps on every fired prompt via `withTimestamp()`.
 * The only producer of this string in the repo, which is what makes it usable as
 * a correlation key. Monitor notifications use `<task-notification>` tags and
 * cannot collide.
 *
 * 日本語
 * `cronManager.ts` が `withTimestamp()` で発火プロンプトすべてに付けるプレフィックス。
 * リポジトリ内でこの文字列を生成するのはそこだけなので、突き合わせ用のキー（correlation key）
 * として使える。Monitor の通知は `<task-notification>` タグを使うので衝突しない。
 */
const SCHEDULED_PROMPT_MARKER = '[Running scheduled task (';

/**
 * A fire whose prompt reached the queue but was never dequeued — the user
 * cleared the queue, or the process is shutting down — waits here forever.
 * Both bounds exist so a stale fire is dropped rather than charged to an
 * unrelated run hours later.
 *
 * 日本語
 * プロンプトがキューに入ったのに取り出されなかった発火（ユーザーがキューをクリアした、
 * プロセスが終了しようとしている等）は、ここで永遠に待ち続けることになる。古い発火が
 * 何時間も後の無関係な実行に計上されるのではなく、捨てられるように、2 つの上限を設けている。
 * 【補足】上限は件数 32 件と有効期限 2 時間（TTL）。
 */
const PENDING_FIRE_LIMIT = 32;
const PENDING_FIRE_TTL_MS = 2 * 60 * 60 * 1000;

/** What a scheduler hands over so the run it starts can be charged back. （スケジューラが渡すもの。これにより、開始した実行のコストを後で計上（charge back）できる） */
export interface CronFireClaim {
  // 【補足】`taskId?: string` の `?` は省略可能なプロパティ（値は string か undefined）。
  /** Task charged for this run, or the wakeup loop id for a dynamic wakeup. （この実行のコストを負担するタスク。動的 wakeup の場合は wakeup ループの ID） */
  taskId?: string;
  /** A dynamic wakeup is charged to the session's wakeup allowance. （動的 wakeup の場合は、セッションの wakeup 用予算枠に計上される） */
  isWakeup: boolean;
}

// 【補足】保留中の発火。CronFireClaim に登録時刻（epoch ミリ秒）を加えたもので、TTL 判定に使う。
export interface PendingCronFire extends CronFireClaim {
  registeredAt: number;
}

/**
 * What a scheduler needs from the registry of the session that owns it: park
 * the fire it just triggered.
 *
 * Narrower than `CronFireRegistry` on purpose — claiming belongs to the agent
 * loop, and a scheduler that could reach it would be able to consume a turn it
 * did not run.
 *
 * 日本語
 * スケジューラが、自分を所有するセッションのレジストリに求めるもの: 今発火させたものを保留すること。
 *
 * `CronFireRegistry` より意図的に狭くしている — claim はエージェントループの責務であり、
 * スケジューラが claim に触れられると、自分が実行していないターンを消費できてしまう。
 * 【補足】インターフェース分離（Java でいう、実装クラスではなく必要なメソッドだけの interface を
 * 渡す設計）。cron-scheduler.ts はこの型だけを受け取る。
 */
export interface CronFireSink {
  registerFire(fire: CronFireClaim): void;
}

export class CronFireRegistry implements CronFireSink {
  private readonly pendingFires: PendingCronFire[] = [];

  /** Parks a fire until the agent loop runs the prompt it enqueued. （発火を、それが積んだプロンプトをエージェントループが実行するまで保留する） */
  // 【補足】期限切れを掃除してから末尾に追加し、32 件を超えたら古いもの（先頭）から捨てる。
  registerFire(fire: CronFireClaim): void {
    const now = Date.now();
    this.pruneExpiredFires(now);
    this.pendingFires.push({ ...fire, registeredAt: now });
    while (this.pendingFires.length > PENDING_FIRE_LIMIT) {
      this.pendingFires.shift();
    }
  }

  /**
   * Claims the fires that `promptText` actually carries.
   *
   * A scheduler tick can fire several tasks at once, and the queue processor
   * drains every same-mode notification and joins them with
   * `prompts.join('\n')` — so N fires genuinely map to one turn, and the caller
   * splits that turn's cost across the N claims.
   *
   * The count is bounded by how many scheduled-task markers the prompt contains
   * rather than by how many fires happen to be parked. A fire registered after
   * the queue drained would otherwise be swept into this turn and then be
   * missing from its own, charging one run's cost to the wrong task and
   * losing the other run entirely. Claims from the front to match the queue's
   * FIFO drain order, which is safe now that the queue it mirrors belongs to the
   * same session.
   *
   * 日本語
   * `promptText` に実際に含まれている発火だけを受け取る（claim する）。
   *
   * スケジューラの 1 回の tick で複数タスクが同時に発火することがあり、キュー処理側は同じモードの
   * 通知をすべて取り出して `prompts.join('\n')` で連結する — つまり N 個の発火が本当に 1 ターンに
   * 対応し、呼び出し側はそのターンのコストを N 個の claim で分割する。
   *
   * 取り出す数は、たまたま保留されている発火数ではなく、プロンプトに含まれるスケジュール
   * タスクのマーカー数で上限を決める。そうしないと、キューが取り出された後に登録された発火が
   * このターンに巻き込まれ、本来のターンでは見つからなくなる。すると 1 回分の実行コストが
   * 間違ったタスクに計上され、もう一方の実行は計上漏れになる。キューの FIFO 取り出し順に
   * 合わせて先頭から取り出す。これが安全なのは、対応するキューが同じセッションのものだからである。
   *
   * 【補足】例: 保留が [A, B, C] でプロンプトにマーカーが 2 個なら [A, B] を返し、C は次のターン用に残る。
   */
  claimPendingFires(promptText: string): PendingCronFire[] {
    if (this.pendingFires.length === 0) return [];
    const carried = this.countScheduledMarkers(promptText);
    if (carried === 0) return [];
    this.pruneExpiredFires(Date.now());
    return this.pendingFires.splice(
      0,
      Math.min(carried, this.pendingFires.length),
    );
  }

  /** Fires parked and not yet claimed. Exists so tests can assert on the cap. （保留中でまだ claim されていない発火の数。テストで上限を検証するためだけにある） */
  pendingFireCount(): number {
    return this.pendingFires.length;
  }

  /** Number of scheduled-task prompts merged into this text. （このテキストに連結されているスケジュールタスクのプロンプトの数。マーカーの出現回数を数える） */
  private countScheduledMarkers(promptText: string): number {
    let count = 0;
    let at = promptText.indexOf(SCHEDULED_PROMPT_MARKER);
    while (at !== -1) {
      count++;
      at = promptText.indexOf(SCHEDULED_PROMPT_MARKER, at + 1);
    }
    return count;
  }

  // 【補足】登録から TTL（2 時間）を超えた発火を削除する。splice で要素を消すので、
  // インデックスがずれないよう末尾から先頭へ逆順に走査している。
  private pruneExpiredFires(now: number): void {
    for (let i = this.pendingFires.length - 1; i >= 0; i--) {
      if (now - this.pendingFires[i].registeredAt > PENDING_FIRE_TTL_MS) {
        this.pendingFires.splice(i, 1);
      }
    }
  }
}
