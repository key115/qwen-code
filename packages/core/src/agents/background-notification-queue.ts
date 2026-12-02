/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * 待機中のバックグラウンド通知に上限を設ける、対話 TUI と ACP Session が共有する受け付けルールです。ヘッドレス CLI のローカルキューには、ここでは上限を適用しません。
 * どちらのフロントエンドも、セッションが待機状態に入るとキューの通知をモデルのターンにします。上限がなければ、ポーリングのたびに通知するモニターや、同時に完了する 10 個のバックグラウンドエージェントでキューが際限なく増え、滞留分を一度に一ターンへ渡します。通知の件数を制限し、置き換えられない結果を残しながら繰り返しの多い通知を先に除きます。
 * 上限超過による破棄は通知します。呼び出し元が各破棄を DroppedNotificationTally に記録し、次の対応する通知ターンへ要約を一行追加します。通常の取り出しでも配信せず除く、キャンセル済みモニターの途中経過は記録を省略できます。
 * @fileoverview Admission rule shared by the two front ends that cap queued
 * background notifications: the interactive TUI and the ACP `Session`.
 * The headless CLI's local queue is not capped here.
 *
 * Both front ends turn a queued notification into a model turn once the
 * session goes idle. Without a cap, a noisy producer — a monitor printing on
 * every poll, ten background agents finishing at once — grows the queue
 * without bound, and a single drain then feeds the whole backlog into one
 * turn. The rule here bounds the queue and picks what to evict, so the
 * notifications that carry irreplaceable results survive and the repetitive
 * ones are the first to go.
 *
 * Overflow discards are not silent: the caller records each one in a
 * {@link DroppedNotificationTally} and folds one summary line into the next
 * compatible drained turn. A caller may omit already-cancelled monitor pulses
 * that its normal drain would prune without delivery.
 */

/**
 * Hard cap on queued background notifications in the TUI and ACP session.
 *
 * Sized above the default background-agent concurrency cap (10).
 * `QWEN_CODE_MAX_BACKGROUND_AGENTS` can raise fan-out past this cap, at which
 * point protected agent results are dropped rather than evicted and the loss
 * is reported.
 *
 * 日本語
 * TUI と ACP セッションで待機中のバックグラウンド通知に適用する絶対上限です。
 * 既定のバックグラウンドエージェントの同時実行枠 10 件より大きく設定しています。QWEN_CODE_MAX_BACKGROUND_AGENTS で同時実行数をこの上限より大きくすると、すでに入っている保護済みの結果を押し出さず、新しく届いた結果を破棄してその事実を報告します。
 */
export const MAX_BACKGROUND_NOTIFICATION_QUEUE = 20;

/** Producer that queued a notification. （通知をキューへ追加した処理です。） */
export type BackgroundNotificationKind =
  | 'agent'
  | 'shell'
  | 'monitor'
  | 'workflow'
  | 'cron'
  /** A message from another session, accepted by this one's inbound gate. （このセッションの受信判定を通った、別セッションからのメッセージです。） */
  | 'peer';

/** The slice of a queued notification the admission rule looks at. （受け付けの判定が参照する、待機中の通知の一部分です。） */
export interface AdmissibleNotification {
  kind: BackgroundNotificationKind;
  /**
   * Registry id (agent / shell / monitor / workflow) or cron job id. Used
   * only to name what was lost in the dropped summary.
   *
   * 日本語
   * エージェント、シェル、モニター、ワークフローのレジストリ ID、または cron のジョブ ID です。破棄した対象を要約で示す場合だけ使います。
   */
  taskId?: string;
  /**
   * A monitor's interim pulse (`status: 'running'`). Interim pulses are
   * repetitive by nature — the next poll supersedes this one — so they are
   * evicted before anything else.
   *
   * 日本語
   * モニターの途中経過（status: 'running'）です。次のポーリングで置き換わる情報なので、ほかの内容より先に除去します。
   */
  interim?: boolean;
  /** The result was durably recorded before live delivery was attempted. （リアルタイムの配信を試す前に、結果を永続化しました。） */
  persisted?: boolean;
}

/** What the caller should do with an incoming notification. （新しく通知が届いたときに呼び出し元が行う処理です。） */
export type NotificationAdmission<T> =
  | { action: 'push' }
  | { action: 'evict'; index: number; evicted: T }
  | { action: 'drop'; reason: 'all-protected' | 'superseded-pulse' };

export interface NotificationAdmissionOptions<T> {
  max?: number;
  /**
   * Items the rule may never evict, by queue index. Defaults to "nothing is
   * protected". The index lets a caller consult state that lives outside the
   * queued item itself (the ACP session's todo-stop-guard work chain, say).
   *
   * 日本語
   * 除去対象にしてはいけない項目を、キュー上のインデックスで指定します。既定ではすべて除去候補です。インデックスがあるため、ACP セッションの todo-stop-guard の作業の連鎖など、通知自体の外にある状態も参照できます。
   */
  isProtected?: (item: T, index: number) => boolean;
}

/**
 * Decide what to do with `incoming` when it arrives at `queue`.
 *
 * - Below `max`: push.
 * - Full: evict the oldest unprotected interim monitor pulse. Failing that,
 *   drop `incoming` if it is itself an interim pulse — a pulse is superseded
 *   by the monitor's next poll, so displacing a terminal result to make room
 *   for one trades away the only copy of a result for a line that is about to
 *   be repeated. Otherwise evict the oldest unprotected item.
 * - If every queued item is protected, drop `incoming` — including when it is
 *   itself protected, since evicting a protected peer would trade one
 *   irreplaceable result for another.
 *
 * Never mutates `queue`.
 *
 * 日本語
 * incoming が queue に届いたときの扱いを決めます。
 * 件数が max 未満なら追加します。
 * 満杯なら、保護されていない最も古いモニターの途中経過を除きます。該当する項目がなく、新着が途中経過なら新着を破棄します。次のポーリングで繰り返される通知のために、終了した処理の結果の唯一のコピーを除かないためです。それ以外なら、保護されていない最も古い項目を除きます。
 * すべての項目が保護されている場合は、新着も保護対象であっても破棄します。キューにある保護済みの項目を除くと、別の取り替えのきかない結果が失われます。
 * queue は変更しません。
 */
export function decideNotificationAdmission<T extends AdmissibleNotification>(
  queue: readonly T[],
  incoming: T,
  options: NotificationAdmissionOptions<T> = {},
): NotificationAdmission<T> {
  const max = options.max ?? MAX_BACKGROUND_NOTIFICATION_QUEUE;
  if (queue.length < max) return { action: 'push' };

  const isProtected = options.isProtected ?? (() => false);
  const unprotected: number[] = [];
  for (let index = 0; index < queue.length; index++) {
    if (!isProtected(queue[index]!, index)) unprotected.push(index);
  }
  if (unprotected.length === 0) {
    return { action: 'drop', reason: 'all-protected' };
  }

  // Oldest interim pulse first — the queue is append-ordered, so the first
  // matching index is the oldest.
  //
  // 日本語
  // 最も古い途中経過を先に選びます。キューには到着順に追加するため、
  // 該当する最初のインデックスが最も古い項目です。
  const interimIndex = unprotected.find((index) => queue[index]!.interim);
  if (interimIndex === undefined && incoming.interim) {
    return { action: 'drop', reason: 'superseded-pulse' };
  }
  const evictedIndex = interimIndex ?? unprotected[0]!;
  return {
    action: 'evict',
    index: evictedIndex,
    evicted: queue[evictedIndex]!,
  };
}

/** Plural-aware noun for each producer, used in the dropped summary. （破棄した通知の要約に使う、通知元ごとの単数形と複数形の名詞です。） */
function droppedNoun(
  kind: BackgroundNotificationKind,
  interim: boolean,
  count: number,
): string {
  const singular =
    kind === 'agent'
      ? 'agent result'
      : kind === 'shell'
        ? 'shell result'
        : kind === 'workflow'
          ? 'workflow result'
          : kind === 'cron'
            ? 'scheduled prompt'
            : kind === 'peer'
              ? 'cross-session message'
              : interim
                ? 'monitor pulse'
                : 'monitor result';
  return count === 1 ? singular : `${singular}s`;
}

/** Ordering of the per-kind clauses in the summary; stable across drains. （要約に含める種類別の節の順序です。キューを取り出すたびに変わらないよう固定します。） */
const GROUP_ORDER = {
  agent: [false],
  workflow: [false],
  shell: [false],
  monitor: [false, true],
  cron: [false],
  peer: [false],
} as const satisfies Record<BackgroundNotificationKind, readonly boolean[]>;

/** At most this many task ids are named per group before eliding the rest. （グループごとに、この件数までタスク ID を個別に表示し、残りは省略します。） */
const MAX_NAMED_IDS_PER_GROUP = 3;

interface DroppedGroup {
  count: number;
  ids: string[];
}

function groupKey(item: AdmissibleNotification): string {
  return `${item.persisted ? 'recorded' : 'dropped'}:${item.kind}:${item.kind === 'monitor' && item.interim ? 'interim' : 'terminal'}`;
}

/**
 * Counts notifications lost to queue overflow until the next drain reports
 * them.
 *
 * Overflow arrives in bursts, so per-loss lines would reproduce the very
 * flooding the cap exists to stop. The tally instead accumulates and hands
 * the caller one summary to fold into the next turn.
 *
 * 日本語
 * キューの上限を超えたため失われた通知を、次にキューを取り出して報告するまで数えます。
 * 上限超過が立て続けに起きたときに一件ずつ報告すると、上限で防ぐはずの通知の急増が起こります。呼び出し元が次のターンに加える要約を一つだけ返すよう、件数を蓄積します。
 */
export class DroppedNotificationTally {
  private readonly groups = new Map<string, DroppedGroup>();
  private total = 0;

  record(item: AdmissibleNotification): void {
    const key = groupKey(item);
    const group = this.groups.get(key) ?? { count: 0, ids: [] };
    group.count++;
    if (
      item.taskId &&
      group.ids.length < MAX_NAMED_IDS_PER_GROUP &&
      !group.ids.includes(item.taskId)
    ) {
      group.ids.push(item.taskId);
    }
    this.groups.set(key, group);
    this.total++;
  }

  get count(): number {
    return this.total;
  }

  /** Discards everything recorded so far without producing a summary. （これまで記録した件数をすべて破棄し、要約を返しません。） */
  clear(): void {
    this.groups.clear();
    this.total = 0;
  }

  /**
   * Returns the summary for everything recorded since the last call and
   * resets. `undefined` when there is nothing to report.
   *
   * 日本語
   * 前回の呼び出しから記録した内容の要約を返し、件数をリセットします。報告する内容がなければ undefined です。
   */
  take():
    | {
        displayText: string;
        modelText: string;
        status: 'dropped' | 'recorded';
      }
    | undefined {
    if (this.total === 0) return undefined;

    const clauses: string[] = [];
    let supersededPulseClause: string | undefined;
    let supersededPulseCount = 0;
    const recordedClauses: string[] = [];
    let recordedCount = 0;
    let hasInspectableLoss = false;
    let hasCronLoss = false;
    let hasPeerLoss = false;
    for (const kind of Object.keys(
      GROUP_ORDER,
    ) as BackgroundNotificationKind[]) {
      for (const interim of GROUP_ORDER[kind]) {
        for (const persisted of [false, true]) {
          const group = this.groups.get(groupKey({ kind, interim, persisted }));
          if (!group) continue;
          const noun = droppedNoun(kind, interim, group.count);
          const elided = group.count - group.ids.length;
          const names =
            group.ids.length > 0
              ? ` (${group.ids.join(', ')}${elided > 0 ? `, +${elided}` : ''})`
              : '';
          if (persisted) {
            recordedCount += group.count;
            recordedClauses.push(`${group.count} ${noun}${names}`);
          } else if (kind === 'monitor' && interim) {
            supersededPulseCount = group.count;
            supersededPulseClause = `${group.count} superseded ${noun}${names} ${group.count === 1 ? 'was' : 'were'} not delivered`;
          } else {
            clauses.push(`${group.count} ${noun}${names}`);
            // A cron prompt and a peer message are not tasks: neither has
            // an entry in the task registry for the model to go and read.
            //
            // 日本語
            // cron のプロンプトと別セッションからのメッセージは、タスクとして扱いません。
            // どちらにも、モデルが読み出せるタスクレジストリの項目がありません。
            hasInspectableLoss ||= kind !== 'cron' && kind !== 'peer';
            hasCronLoss ||= kind === 'cron';
            hasPeerLoss ||= kind === 'peer';
          }
        }
      }
    }

    const droppedTotal = this.total - supersededPulseCount - recordedCount;
    const totalNoun =
      droppedTotal === 1
        ? 'background notification'
        : 'background notifications';
    const detail = clauses.join(', ');
    const droppedClause =
      droppedTotal > 0
        ? `Dropped ${droppedTotal} ${totalNoun} (queue full): ${detail}.`
        : undefined;
    const displayText = [
      droppedClause,
      supersededPulseClause ? `${supersededPulseClause}.` : undefined,
      recordedCount > 0
        ? `Recorded but not delivered live (queue full): ${recordedClauses.join(', ')}.`
        : undefined,
    ]
      .filter((clause): clause is string => clause !== undefined)
      .join(' ');
    const summaryParts: string[] = [];
    if (droppedTotal > 0) {
      summaryParts.push(
        `${droppedTotal} ${totalNoun} ${droppedTotal === 1 ? 'was' : 'were'} dropped before delivery because the notification queue overflowed: ${detail}.`,
      );
    }
    if (supersededPulseClause) {
      summaryParts.push(`${supersededPulseClause}.`);
    }
    if (recordedCount > 0) {
      const noun =
        recordedCount === 1
          ? 'background notification was'
          : 'background notifications were';
      summaryParts.push(
        `${recordedCount} ${noun} already recorded but not delivered in a live notification turn: ${recordedClauses.join(', ')}. The recorded results remain available in the session transcript.`,
      );
    }
    if (hasInspectableLoss) {
      summaryParts.push(
        'The affected tasks were not stopped or deleted. Check their current state with /tasks or by reading the task output files before acting on this turn.',
      );
    }
    if (hasCronLoss) {
      summaryParts.push(
        'The scheduled prompts were not delivered and will not be retried.',
      );
    }
    if (hasPeerLoss) {
      summaryParts.push(
        'The cross-session messages were not delivered and will not be redelivered.',
      );
    }
    const summary = summaryParts.join(' ');
    const status: 'dropped' | 'recorded' =
      droppedTotal === 0 && supersededPulseCount === 0 ? 'recorded' : 'dropped';
    const modelText = `<task-notification>\n<kind>queue</kind>\n<status>${status}</status>\n<summary>${summary}</summary>\n</task-notification>`;

    this.clear();
    return { displayText, modelText, status };
  }
}
