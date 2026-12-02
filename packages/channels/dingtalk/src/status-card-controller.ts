// 【補足】このファイルの役割: エージェントの実行中出力を DingTalk の「ステータスカード」（AI カード）に
// ストリーミング表示する StatusCardController を定義する。1 つの出力セグメント（segmentId）に 1 枚の
// カードを対応させ、実行中は本文と「フェーズ表示 · モデル名 · 経過秒数」のステータス行を更新し続け、
// 完了/失敗/停止/キャンセル時に最終表示へ確定させる。カード上の停止ボタン（btn_stop）も扱う。
// - 生成: packages/channels/dingtalk/src/DingtalkAdapter.ts（statusCard.enabled のとき new する）
// - 主な呼び出し元: interaction-presenter.ts（ensure / replace / complete / fail / cancelRun /
//   updateRunPhase / isCardLive / flushPending / abandon）
// - 停止ボタン: DingtalkAdapter.ts のカードコールバック処理 → claimStop()
// - バックグラウンド結果の配信: DingtalkAdapter.ts → deliverCompletedResult()
// DingTalk API への書き込みは間引き（スロットリング）・直列化（writeChain）・指数バックオフ再試行を
// 組み合わせ、API 失敗が続いても出力処理全体を止めないように設計されている。
import { randomUUID } from 'node:crypto';
import type {
  ChannelOutputSegmentContext,
  ChannelTaskCancellationReason,
} from '@qwen-code/channel-base';
import {
  STATUS_CARD_TEMPLATE_ID,
  isRetryableDingtalkCardError,
  type DingtalkInteractiveCardClient,
} from './interactive-card-client.js';
import type { DingtalkCardCallbackResult } from './interactive-card-types.js';
import { escapeDingTalkMarkdown } from './markdown.js';
import { sanitizeStreamingImageMarkers } from './outbound-image.js';
import {
  isChinesePresentationLanguage,
  presentationPhaseLabel,
  type DingtalkPresentationPhase,
} from './presentation-phase.js';

// 【補足】タイミング関連の定数。
// - FLUSH_INTERVAL_MS: 本文ストリーミング更新の最小間隔（API 呼び出しを間引く）
// - STATUS_REFRESH_INTERVAL_MS: ステータス行（経過秒数）の更新間隔
// - CONTENT_SYNC_INTERVAL_SECONDS: ステータス行更新時に本文もカード変数へ同期する間隔（秒）
// - BREAKER_PROBE_INTERVAL_MS: ステータス更新が連続失敗した後（ブレーカー作動後）の低頻度の試行間隔
// - MAX_CONSECUTIVE_STATUS_FAILURES: ブレーカーが作動する連続失敗回数
// - INITIAL/MAX_RETRY_INTERVAL_MS: 指数バックオフ（exponential backoff）の初期値と上限
// - CONTENT_LIMIT: カード本文の最大文字数。超えた分は先頭を切り捨て TRUNCATION_MARKER を付ける
const FLUSH_INTERVAL_MS = 500;
const STATUS_REFRESH_INTERVAL_MS = 1_000;
const CONTENT_SYNC_INTERVAL_SECONDS = 5;
const BREAKER_PROBE_INTERVAL_MS = 30_000;
const MAX_CONSECUTIVE_STATUS_FAILURES = 3;
const INITIAL_RETRY_INTERVAL_MS = 1_000;
const MAX_RETRY_INTERVAL_MS = 30_000;
export const CONTENT_LIMIT = 20_000;
export const TRUNCATION_MARKER = '[Earlier output truncated]\n';

type StatusState =
  | 'Running'
  | 'Completed'
  | 'Failed'
  | 'Stopped'
  | 'Cancelled'
  | 'Partial';

// 【補足】確定（終了表示）の「意図」。finalize() で 1 度だけ作られ、API 失敗時の再試行
// （attemptFinalization）でも同じ内容を使い回す。streamFinalizeSettled は、ストリーミングの
// 終了通知（finalize: true）が成功済み、または再試行不能な失敗で打ち切り済みかを表す。
interface TerminalIntent {
  content: string;
  isError: boolean;
  /** Computed once so terminal retries do not inflate the elapsed time. （終了処理を再試行しても経過時間が増えないよう、1 度だけ計算する） */
  statusLine: string;
  streamFinalizeSettled: boolean;
}

// 【補足】1 枚のステータスカード（= 1 出力セグメント）の状態。主なフィールド:
// - outTrackId: DingTalk 側でカードを識別する追跡 ID（停止ボタンのコールバック照合にも使う）
// - content / contentVersion: 表示中の本文と、その更新回数（送信済みかどうかの判定に使う）
// - phase: thinking 等の進行フェーズ（本文先頭のラベル表示に反映）
// - ready: カード作成（+ストリーム開始）が成功したら true になる Promise
// - terminal: 確定処理に入ったか。streamFailed: 本文ストリーミングが再試行不能な失敗で止まったか
// - streamFailureVersion: ストリーミング失敗の回数。flushPending() が「排出中に失敗が起きたか」を検出する
// - *RetryAttempt / *RetryTimer: 作成・ストリーミング・確定それぞれの再試行回数とタイマー
// - hasPendingWrite / flushTimer / inFlight: まだ送っていない更新があるか、送信予定タイマー、送信中の処理
// - writeChain: API 書き込みを直列化する Promise チェーン（前の書き込み完了後に次を実行する）
// - stopClaimed / forbiddenActors: 停止ボタンの二重処理防止と、所有者以外の操作者の記録
interface StatusRecord {
  segmentId: string;
  runId: string;
  sessionId: string;
  ownerId: string;
  target: { chatId: string; isGroup: boolean };
  outTrackId: string;
  content: string;
  sourcePrefix?: string;
  phase: DingtalkPresentationPhase;
  startedAt: number;
  lastStatusSecond: number;
  lastContentSyncSecond: number;
  ready: Promise<boolean>;
  /** Settles when the current creation attempt does, before any backoff. （現在の作成試行が終わった時点で（バックオフ待ちの前に）確定する） */
  creationAttempt: Promise<boolean>;
  terminal: boolean;
  streamFailed: boolean;
  streamFailureVersion: number;
  createRetryAttempt: number;
  streamRetryAttempt: number;
  terminalRetryAttempt: number;
  consecutiveStatusFailures: number;
  stopClaimed: boolean;
  forbiddenActors: Set<string>;
  lastWriteAt: number;
  contentVersion: number;
  hasPendingWrite: boolean;
  flushTimer?: ReturnType<typeof setTimeout>;
  createRetryTimer?: ReturnType<typeof setTimeout>;
  /** Resolves the pending creation backoff early so `ready` settles. （作成のバックオフ待ちを早期に解決し、`ready` を確定させる） */
  abandonCreation?: () => void;
  streamRetryTimer?: ReturnType<typeof setTimeout>;
  terminalRetryTimer?: ReturnType<typeof setTimeout>;
  statusTimer?: ReturnType<typeof setTimeout>;
  inFlight?: Promise<void>;
  writeChain: Promise<void>;
  terminalIntent?: TerminalIntent;
}

// 【補足】コントローラーの依存（DingtalkAdapter.ts から注入される）。
// - cancelRun: 停止ボタン押下時に実行のキャンセルを要求する関数（DingtalkAdapter の
//   requestPromptRunCancellation()）。キャンセルできたら true を返す
// - model / language: ステータス行に出すモデル名と、表示言語（中国語なら状態ラベルを中国語にする）
export interface StatusCardControllerOptions {
  client: DingtalkInteractiveCardClient;
  cancelRun(sessionId: string, runId: string): Promise<boolean>;
  model?: string;
  language?: string;
  onError?(operation: string, error: unknown): void;
}

// 【補足】本文を CONTENT_LIMIT 以内に収める。超える場合は「末尾（最新の出力）」を残し、先頭を切り捨てて
// TRUNCATION_MARKER を付ける（ストリーミング出力では最新部分のほうが重要なため）。
function boundContent(content: string): string {
  if (content.length <= CONTENT_LIMIT) return content;
  return `${TRUNCATION_MARKER}${content.slice(
    content.length - (CONTENT_LIMIT - TRUNCATION_MARKER.length),
  )}`;
}

// 【補足】実行中カードに表示する本文を組み立てる。
// 1. フェーズラベル（例: 思考中）を取得し、本文中の画像マーカーを無害化する
// 2. 本文が出所ラベル（sourcePrefix）で始まっていれば、いったん本文から外してラベルの直後に置き直す
//    （フェーズラベル → 出所ラベル → 本文 の順にそろえるため）
// 3. 全体が CONTENT_LIMIT に収まるよう、必要なら本文の先頭を切り捨てる
function activeContent(
  phase: DingtalkPresentationPhase,
  content: string,
  language?: string,
  sourcePrefix?: string,
): string {
  const label = presentationPhaseLabel(phase, language);
  const sanitized = sanitizeStreamingImageMarkers(content);
  const renderedSourcePrefix =
    sourcePrefix &&
    (sanitized === sourcePrefix || sanitized.startsWith(`${sourcePrefix}\n\n`))
      ? sourcePrefix
      : undefined;
  const body = renderedSourcePrefix
    ? sanitized.slice(
        renderedSourcePrefix.length +
          (sanitized.length === renderedSourcePrefix.length ? 0 : 2),
      )
    : sanitized;
  const prefix = [label, renderedSourcePrefix].filter(Boolean).join('\n\n');
  if (!body) return prefix;

  const separator = '\n\n';
  const available = CONTENT_LIMIT - prefix.length - separator.length;
  if (body.length <= available) return `${prefix}${separator}${body}`;
  return `${prefix}${separator}${TRUNCATION_MARKER}${body.slice(
    body.length - (available - TRUNCATION_MARKER.length),
  )}`;
}

// 【補足】索引の役割:
// - recordsBySegment: segmentId → レコード（出力操作の主キー）
// - recordsByOutTrack: カード追跡 ID → レコード（停止ボタンのコールバック照合用）
// - segmentIdsByRun: runId → その実行に属する segmentId 集合（フェーズ更新・一括キャンセル用）
// - terminalSegmentIds: 確定済みの segmentId（遅れて届いた出力でカードが再作成されるのを防ぐ。最大 1000 件）
// - disposed: dispose() 後は全操作を無視する
export class StatusCardController {
  private readonly recordsBySegment = new Map<string, StatusRecord>();
  private readonly recordsByOutTrack = new Map<string, StatusRecord>();
  private readonly segmentIdsByRun = new Map<string, Set<string>>();
  private readonly terminalSegmentIds = new Set<string>();
  private disposed = false;

  constructor(private readonly options: StatusCardControllerOptions) {}

  // 【補足】バックグラウンド実行（スケジュールタスク等）の結果を、ストリーミングなしで最初から確定済みの
  // カード 1 枚として送る。DingtalkAdapter.ts の deliverBackgroundResponseToTarget() から呼ばれる。
  // 空文字・上限超過・失敗時は false を返し、呼び出し側は通常のテキスト送信にフォールバックする。
  // 状態は result.status から決め、completed 以外の未知の状態や partial は 'Partial' 扱いにする。
  async deliverCompletedResult(
    target: { chatId: string; isGroup: boolean },
    text: string,
    sourceLabel?: string,
    result: { status: string; partial?: boolean } = { status: 'completed' },
  ): Promise<boolean> {
    const content = sourceLabel
      ? `${escapeDingTalkMarkdown(sourceLabel)}\n\n${text}`
      : text;
    if (this.disposed || !text.trim() || content.length > CONTENT_LIMIT) {
      return false;
    }
    const state =
      result.status === 'failed'
        ? 'Failed'
        : result.status === 'stopped'
          ? 'Stopped'
          : result.status === 'cancelled'
            ? 'Cancelled'
            : result.partial || result.status !== 'completed'
              ? 'Partial'
              : 'Completed';
    try {
      await this.options.client.createAndDeliver({
        templateId: STATUS_CARD_TEMPLATE_ID,
        outTrackId: `qwen-result-${randomUUID()}`,
        target,
        cardParamMap: this.terminalCardParams(
          content,
          [this.statusStateLabel(state), this.options.model?.trim()]
            .filter(Boolean)
            .join(' · '),
        ),
      });
      return true;
    } catch (error) {
      this.options.onError?.('completed result card', error);
      return false;
    }
  }

  // 【補足】確定表示用のカード変数。停止ボタンを隠し（hasAction/stop_action を 'false'）、
  // コピー用の本文も設定する。flowStatus は実行中が 2、終了が 3（【推測】DingTalk AI カードの
  // フロー状態の値。このファイル内での使い分けからの推測）。
  private terminalCardParams(content: string, statusLine: string) {
    return {
      blockList: JSON.stringify([{ type: 0, markdown: content }]),
      content,
      copy_content: content,
      flowStatus: 3,
      statusLine,
      hasAction: 'false',
      stop_action: 'false',
    };
  }

  // 【補足】セグメントに対応するカードが無ければ作成を開始する（本文は空のまま）。確定済みなら何もしない。
  ensure(
    segment: ChannelOutputSegmentContext,
    target: { chatId: string; isGroup: boolean },
  ): void {
    if (this.disposed) return;
    if (this.terminalSegmentIds.has(segment.segmentId)) return;
    if (!this.recordsBySegment.has(segment.segmentId)) {
      this.createRecord(segment, target);
    }
  }

  // 【補足】カードの本文を最新のスナップショット（全文）で置き換える。差分ではなく全文を渡す設計で、
  // 実際の API 送信は scheduleFlush() により FLUSH_INTERVAL_MS ごとに間引かれる。
  // ストリーミングが失敗済みなら本文だけ保持し（確定時の表示に使う）、送信はしない。
  replace(
    segment: ChannelOutputSegmentContext,
    target: { chatId: string; isGroup: boolean },
    content: string,
  ): void {
    if (this.disposed) return;
    if (this.terminalSegmentIds.has(segment.segmentId)) return;
    const record = this.recordsBySegment.get(segment.segmentId);
    if (!record) {
      this.createRecord(segment, target, content);
      return;
    }
    if (record.terminal) return;
    record.content = boundContent(content);
    record.contentVersion++;
    if (record.streamFailed) return;
    record.hasPendingWrite = true;
    this.scheduleFlush(record);
  }

  /**
   * Whether a created, still-running status card is displaying content for
   * this segment. Awaits the in-flight creation so a boundary decision made
   * while creation is pending does not race it. A latched stream failure
   * means the card can never show further content, so it is not live. A
   * creation that is backing off for a retry is not awaited either (see
   * `awaitDelivery`).
   *
   * 日本語
   * 作成済みで実行中のステータスカードが、このセグメントの内容を表示しているかどうか。
   * 作成処理が進行中なら完了を待つので、作成待ちの間に下された区切り（boundary）の判断と競合しない。
   * ストリーミング失敗が確定（ラッチ）している場合、カードはそれ以上内容を表示できないので live ではない。
   * 再試行のためにバックオフ中の作成も待たない（`awaitDelivery` を参照）。
   * 【補足】interaction-presenter.ts の区切り処理（preview）から flushPending() とセットで呼ばれ、
   * false ならカードではなくテキストで送信される。
   */
  async isCardLive(segmentId: string): Promise<boolean> {
    if (this.disposed) return false;
    const record = this.recordsBySegment.get(segmentId);
    if (!record || record.terminal || record.streamFailed) return false;
    return this.awaitDelivery(record);
  }

  /**
   * Drain any pending snapshot so callers can treat the card's current
   * content as delivered. Returns false when there is no live record, the
   * card never became ready, or the stream failed during the drain, so the
   * caller can fall back instead of claiming delivery.
   *
   * 日本語
   * 未送信のスナップショットを送り切り、呼び出し側がカードの現在の内容を「配信済み」とみなせるようにする。
   * live なレコードが無い、カードが一度も ready にならなかった、または送り切る途中でストリーミングが
   * 失敗した場合は false を返す。呼び出し側は配信済みと主張せずにフォールバックできる。
   * 【補足】ループの流れ: 予約済みのタイマーを解除 → 即座に flush() → 書き込み完了を待つ →
   * その間に失敗が起きていれば false、新たな未送信分が無ければ終了、あれば繰り返す。
   */
  async flushPending(segmentId: string): Promise<boolean> {
    if (this.disposed) return false;
    const record = this.recordsBySegment.get(segmentId);
    if (!record || record.terminal) return false;
    if (!(await this.awaitDelivery(record))) return false;
    while (!record.terminal && !record.streamFailed) {
      if (record.flushTimer) {
        clearTimeout(record.flushTimer);
        record.flushTimer = undefined;
      }
      if (record.streamRetryTimer) {
        clearTimeout(record.streamRetryTimer);
        record.streamRetryTimer = undefined;
      }
      const failureVersion = record.streamFailureVersion;
      this.flush(record);
      await record.writeChain;
      if (record.streamFailureVersion !== failureVersion) return false;
      if (!record.hasPendingWrite) break;
    }
    return !record.terminal && !record.streamFailed;
  }

  // 【補足】カードの内容を確定させずに手放す（内容は別経路で送られる場合など）。作成済みなら停止ボタンだけ
  // 消して終了状態にし（失敗は無視）、レコードを即座に取り除く。terminalSegmentIds には登録しない。
  abandon(segmentId: string): void {
    const record = this.recordsBySegment.get(segmentId);
    if (!record || record.terminal) return;
    record.terminal = true;
    record.hasPendingWrite = false;
    void record.ready.then((ready) => {
      if (!ready) return;
      void this.options.client
        .updateInstance({
          outTrackId: record.outTrackId,
          cardParamMap: {
            flowStatus: 3,
            hasAction: 'false',
            stop_action: 'false',
          },
        })
        .catch(() => {});
    });
    this.removeRecord(record);
  }

  /**
   * Resolves once the card is known to be delivered (or not) without waiting
   * through a creation backoff: `creationAttempt` is the failed attempt until
   * the retry actually starts, so a boundary reached mid-backoff falls back
   * to text while the retry keeps running for later output.
   *
   * 日本語
   * 作成のバックオフ待ちを通して待つことなく、カードが配信されたか（されなかったか）が分かった時点で
   * 解決する。`creationAttempt` は再試行が実際に始まるまでは失敗した試行のままなので、バックオフ中に
   * 区切りに達した場合はテキストにフォールバックし、再試行はその後の出力のために動き続ける。
   */
  private async awaitDelivery(record: StatusRecord): Promise<boolean> {
    if (!(await record.creationAttempt)) return false;
    return record.ready;
  }

  // 【補足】レコードを初期化して各索引に登録し、非同期でカード作成（create()）を開始する。
  // ready は作成が終わるまで待つ Promise で、成功したらステータス行の定期更新を始める。
  // `initialContent = ''` はデフォルト引数（Java のオーバーロードの代わりに使える）。
  private createRecord(
    segment: ChannelOutputSegmentContext,
    target: { chatId: string; isGroup: boolean },
    initialContent = '',
  ): StatusRecord {
    const outTrackId = `qwen-status-${randomUUID()}`;
    const record: StatusRecord = {
      segmentId: segment.segmentId,
      runId: segment.runId,
      sessionId: segment.sessionId,
      ownerId: segment.owner.id,
      target,
      outTrackId,
      content: boundContent(initialContent),
      ...(segment.sourceLabel
        ? { sourcePrefix: escapeDingTalkMarkdown(segment.sourceLabel) }
        : {}),
      phase: 'thinking',
      startedAt: Date.now(),
      lastStatusSecond: 0,
      lastContentSyncSecond: 0,
      ready: Promise.resolve(false),
      creationAttempt: Promise.resolve(false),
      terminal: false,
      streamFailed: false,
      streamFailureVersion: 0,
      createRetryAttempt: 0,
      streamRetryAttempt: 0,
      terminalRetryAttempt: 0,
      consecutiveStatusFailures: 0,
      stopClaimed: false,
      forbiddenActors: new Set(),
      lastWriteAt: Date.now(),
      contentVersion: 0,
      hasPendingWrite: false,
      writeChain: Promise.resolve(),
    };
    this.recordsBySegment.set(record.segmentId, record);
    this.recordsByOutTrack.set(outTrackId, record);
    const segmentIds =
      this.segmentIdsByRun.get(record.runId) ?? new Set<string>();
    segmentIds.add(record.segmentId);
    this.segmentIdsByRun.set(record.runId, segmentIds);
    record.ready = this.create(record, target);
    void record.ready.then((ready) => {
      if (ready) this.scheduleStatusRefresh(record);
    });
    return record;
  }

  // 【補足】セグメントの正常完了（または部分結果）でカードを確定させる。text が空なら、現在の本文
  // （retainedContent があればそれで加工した本文）を最終表示に残す。
  complete(
    segmentId: string,
    text: string,
    retainedContent?: (content: string) => string,
    partial = false,
  ): Promise<boolean> {
    return this.finalize(
      segmentId,
      boundContent(text),
      partial ? 'Partial' : 'Completed',
      false,
      retainedContent,
    );
  }

  // 【補足】実行のフェーズ（思考中・ツール実行中など）が変わったら、その実行の全カードの先頭ラベルを
  // 更新する。contentVersion を上げて未送信扱いにし、次の flush で反映させる。
  updateRunPhase(runId: string, phase: DingtalkPresentationPhase): void {
    if (this.disposed) return;
    for (const segmentId of this.segmentIdsByRun.get(runId) ?? []) {
      const record = this.recordsBySegment.get(segmentId);
      if (
        !record ||
        record.terminal ||
        record.streamFailed ||
        record.phase === phase
      ) {
        continue;
      }
      record.phase = phase;
      record.contentVersion++;
      record.hasPendingWrite = true;
      this.scheduleFlush(record);
    }
  }

  fail(segmentId: string, error: string): void {
    void this.finalize(segmentId, boundContent(error), 'Failed', true);
  }

  // 【補足】実行がキャンセルされたら、その実行の全カードを確定させる。ユーザーの停止操作
  // （cancel_command）なら「停止」、それ以外（タイムアウト・clear 等）なら「キャンセル」と表示する。
  cancelRun(runId: string, reason: ChannelTaskCancellationReason): void {
    if (this.disposed) return;
    for (const segmentId of [...(this.segmentIdsByRun.get(runId) ?? [])]) {
      const record = this.recordsBySegment.get(segmentId);
      if (!record) continue;
      void this.finalize(
        segmentId,
        sanitizeStreamingImageMarkers(record.content),
        reason === 'cancel_command' ? 'Stopped' : 'Cancelled',
        false,
      );
    }
  }

  // 【補足】カードの停止ボタン（btn_stop）の押下を処理する。DingtalkAdapter.ts のカードコールバック処理から
  // 同期的に呼ばれ、accepted の execute() は DingTalk への ACK の後で実行される。
  // - 所有者以外の操作: 初回のみ forbidden（注意メッセージ用）、以降は ignored
  // - execute(): 実行のキャンセルを要求し、成功したら全カードを「停止」で確定。失敗したら
  //   stopClaimed を戻して再度押せるようにする。await 中にレコードが入れ替わっていれば何もしない
  claimStop(outTrackId: string, actorId: string): DingtalkCardCallbackResult {
    if (this.disposed) return { kind: 'ignored', actorId };
    const record = this.recordsByOutTrack.get(outTrackId);
    if (!record || record.terminal || record.stopClaimed) {
      return { kind: 'ignored', actorId };
    }
    if (record.ownerId !== actorId) {
      if (record.forbiddenActors.has(actorId)) {
        return { kind: 'ignored' };
      }
      record.forbiddenActors.add(actorId);
      return { kind: 'forbidden', actorId, target: record.target };
    }
    record.stopClaimed = true;
    return {
      kind: 'accepted',
      execute: async () => {
        const cancelled = await this.options.cancelRun(
          record.sessionId,
          record.runId,
        );
        if (
          this.recordsByOutTrack.get(outTrackId) !== record ||
          record.terminal
        ) {
          return;
        }
        if (!cancelled) {
          record.stopClaimed = false;
          return;
        }
        this.cancelRun(record.runId, 'cancel_command');
      },
    };
  }

  // 【補足】カードの作成とストリーミング開始。戻り値は record.ready の値（カードが使えるか）。
  // 1. createAndDeliver で実行中表示（flowStatus: 2、停止ボタンあり）のカードを作る。
  //    試行ごとに creationAttempt を新しい Promise にし、成否で解決する（awaitDelivery 用）。
  //    失敗時は、再試行可能なエラーなら指数バックオフで待って繰り返す。確定済み・破棄済み・
  //    再試行不能なら false で終了。
  // 2. 作成後に破棄済みなら false。待っている間にレコードが取り除かれていたら（確定処理済み等）true。
  // 3. 'content' 変数のストリーミングを開始する。ここでの失敗は handleStreamFailure() に任せ、
  //    カード自体は作成済みなので true を返す。
  // `for (;;)` は無限ループ（成功時に break、失敗時に return で抜ける）。
  // `let settleAttempt!:` の `!` は「後で必ず代入される」ことをコンパイラに伝える確定代入アサーション。
  private async create(
    record: StatusRecord,
    target: { chatId: string; isGroup: boolean },
  ): Promise<boolean> {
    for (;;) {
      let settleAttempt!: (delivered: boolean) => void;
      record.creationAttempt = new Promise<boolean>((resolve) => {
        settleAttempt = resolve;
      });
      try {
        await this.options.client.createAndDeliver({
          templateId: STATUS_CARD_TEMPLATE_ID,
          outTrackId: record.outTrackId,
          target,
          cardParamMap: {
            content: activeContent(
              record.phase,
              record.content,
              this.options.language,
              record.sourcePrefix,
            ),
            flowStatus: 2,
            statusLine: this.statusLine(record).text,
            hasAction: 'true',
            stop_action: 'true',
          },
        });
        settleAttempt(true);
        break;
      } catch (error) {
        settleAttempt(false);
        this.options.onError?.('status card creation', error);
        if (
          this.disposed ||
          record.terminal ||
          !isRetryableDingtalkCardError(error)
        ) {
          return false;
        }
        if (!(await this.waitForCreationRetry(record))) return false;
      }
    }
    if (this.disposed) return false;
    if (this.recordsBySegment.get(record.segmentId) !== record) return true;

    try {
      await this.options.client.openOrUpdateStream({
        outTrackId: record.outTrackId,
        key: 'content',
        content: activeContent(
          record.phase,
          record.content,
          this.options.language,
          record.sourcePrefix,
        ),
        finalize: false,
      });
    } catch (error) {
      this.handleStreamFailure(record, error);
    }
    return true;
  }

  /**
   * Sleeps for the next creation backoff. Resolves false when finalization or
   * disposal abandons the creation so `ready` settles without waiting.
   *
   * 日本語
   * 次の作成バックオフの間だけ待つ。確定処理や破棄によって作成が放棄された場合は false で解決し、
   * `ready` が待たずに確定するようにする。
   * 【補足】abandonCreation に「タイマーを止めて false で解決する」関数を登録しておき、finalize() や
   * removeRecord() から呼べるようにしている。
   */
  private waitForCreationRetry(record: StatusRecord): Promise<boolean> {
    const delay = this.retryDelay(record.createRetryAttempt++);
    return new Promise<boolean>((resolve) => {
      const settle = (resumed: boolean) => {
        if (record.createRetryTimer) clearTimeout(record.createRetryTimer);
        record.createRetryTimer = undefined;
        record.abandonCreation = undefined;
        resolve(resumed);
      };
      record.abandonCreation = () => settle(false);
      record.createRetryTimer = setTimeout(() => settle(true), delay);
    });
  }

  // 【補足】本文の送信を予約する。既に予約・再試行待ち・送信中・確定済みなら何もしない
  // （送信中の場合は flush() 完了時の finally で再予約される）。前回の書き込みから FLUSH_INTERVAL_MS
  // 経っていなければ残り時間だけ待つ。
  private scheduleFlush(record: StatusRecord): void {
    if (
      record.flushTimer ||
      record.streamRetryTimer ||
      record.inFlight ||
      record.terminal
    )
      return;
    const delay = Math.max(
      0,
      FLUSH_INTERVAL_MS - (Date.now() - record.lastWriteAt),
    );
    record.flushTimer = setTimeout(() => {
      record.flushTimer = undefined;
      this.flush(record);
    }, delay);
  }

  // 【補足】現在の本文を 1 回送信する（writeChain の末尾に連結して直列化）。
  // 1. ready を待ち、送信時点の contentVersion を sentVersion として記録してストリーミング更新
  // 2. 成功したらストリーミングの再試行回数をリセットし、ステータス行も更新
  // 3. 失敗は handleStreamFailure() へ（再試行可能なら再試行を予約）
  // 4. finally: 送信中フラグを外し、送信後に本文が更新されていれば（バージョン不一致）再予約する
  private flush(record: StatusRecord): void {
    if (
      this.disposed ||
      record.terminal ||
      record.streamFailed ||
      record.inFlight ||
      !record.hasPendingWrite
    )
      return;
    record.hasPendingWrite = false;
    let sentVersion: number | undefined;
    let contentWritten = false;
    const write = record.writeChain
      .then(async () => {
        const ready = await record.ready;
        if (!ready || record.terminal || record.streamFailed) return;
        sentVersion = record.contentVersion;
        await this.options.client.openOrUpdateStream({
          outTrackId: record.outTrackId,
          key: 'content',
          content: activeContent(
            record.phase,
            record.content,
            this.options.language,
            record.sourcePrefix,
          ),
          finalize: false,
        });
        contentWritten = true;
        record.streamRetryAttempt = 0;
        await this.updateRunningStatus(record);
      })
      .catch((error) => this.handleStreamFailure(record, error));
    const tracked = write.finally(() => {
      if (record.inFlight === tracked) {
        record.inFlight = undefined;
      }
      record.lastWriteAt = Date.now();
      if (contentWritten && record.contentVersion === sentVersion) {
        record.hasPendingWrite = false;
      }
      if (record.hasPendingWrite && record.contentVersion !== sentVersion) {
        this.scheduleFlush(record);
      }
    });
    record.inFlight = tracked;
    record.writeChain = tracked;
  }

  // 【補足】カードを終了表示に確定させる共通処理（complete / fail / cancelRun から呼ばれる）。
  // `Exclude<StatusState, 'Running'>` はユニオン型から 'Running' を除いた型（ユーティリティ型）。
  // 1. terminal にして terminalSegmentIds に登録（古いものから捨てて最大 1000 件に保つ。Set は挿入順を保持する）
  // 2. 予約中のタイマーをすべて止め、作成のバックオフ待ちも放棄させる
  // 3. カードが作成できていなければレコードを取り除いて false
  // 4. 進行中の書き込みを待ってから TerminalIntent（最終本文・ステータス行）を作り、attemptFinalization() へ
  private async finalize(
    segmentId: string,
    content: string,
    state: Exclude<StatusState, 'Running'>,
    isError: boolean,
    retainedContent?: (content: string) => string,
  ): Promise<boolean> {
    if (this.disposed) return false;
    const record = this.recordsBySegment.get(segmentId);
    if (!record || record.terminal) return false;
    record.terminal = true;
    this.terminalSegmentIds.add(segmentId);
    while (this.terminalSegmentIds.size > 1000) {
      const oldest = this.terminalSegmentIds.values().next().value;
      if (oldest === undefined) break;
      this.terminalSegmentIds.delete(oldest);
    }
    if (record.flushTimer) clearTimeout(record.flushTimer);
    record.flushTimer = undefined;
    if (record.streamRetryTimer) clearTimeout(record.streamRetryTimer);
    record.streamRetryTimer = undefined;
    if (record.statusTimer) clearTimeout(record.statusTimer);
    record.statusTimer = undefined;
    record.hasPendingWrite = false;
    record.abandonCreation?.();
    if (!(await record.ready)) {
      this.removeRecord(record);
      return false;
    }
    await record.writeChain;
    const retained =
      content ||
      (retainedContent ? retainedContent(record.content) : record.content);
    record.terminalIntent = {
      content: boundContent(sanitizeStreamingImageMarkers(retained)),
      isError,
      statusLine: this.statusLine(record, state).text,
      streamFinalizeSettled: false,
    };
    return this.attemptFinalization(record);
  }

  // 【補足】確定表示の書き込み（再試行時もここから再入する）。
  // 1. まだならストリーミングの終了通知（finalize: true）を送る。再試行不能な失敗なら諦めて先へ進む
  // 2. カード変数を最終表示（terminalCardParams）に更新する。成功したらレコードを取り除いて true
  // 3. 再試行可能な失敗なら確定の再試行を予約して true（最終的に表示される見込みとして扱う）、
  //    再試行不能ならレコードを取り除いて false
  private async attemptFinalization(record: StatusRecord): Promise<boolean> {
    if (this.disposed) return false;
    if (this.recordsBySegment.get(record.segmentId) !== record) return false;
    const intent = record.terminalIntent;
    if (!intent) return false;

    if (!intent.streamFinalizeSettled) {
      try {
        await this.options.client.openOrUpdateStream({
          outTrackId: record.outTrackId,
          key: 'content',
          content: '',
          finalize: true,
          isError: intent.isError,
        });
        intent.streamFinalizeSettled = true;
      } catch (error) {
        if (!isRetryableDingtalkCardError(error)) {
          intent.streamFinalizeSettled = true;
        }
        this.options.onError?.('status card finalization', error);
      }
    }
    if (this.disposed) return false;

    try {
      await this.options.client.updateInstance({
        outTrackId: record.outTrackId,
        cardParamMap: this.terminalCardParams(
          intent.content,
          intent.statusLine,
        ),
      });
      record.content = '';
      this.removeRecord(record);
      return true;
    } catch (error) {
      this.options.onError?.('status card finalization', error);
      if (isRetryableDingtalkCardError(error)) {
        this.scheduleTerminalRetry(record);
        return true;
      } else {
        this.removeRecord(record);
      }
      return false;
    }
  }

  private scheduleStreamRetry(record: StatusRecord): void {
    if (
      this.disposed ||
      record.terminal ||
      record.streamFailed ||
      record.streamRetryTimer
    ) {
      return;
    }
    const delay = this.retryDelay(record.streamRetryAttempt++);
    record.streamRetryTimer = setTimeout(() => {
      record.streamRetryTimer = undefined;
      if (this.disposed || record.terminal || record.streamFailed) return;
      this.flush(record);
    }, delay);
  }

  private scheduleTerminalRetry(record: StatusRecord): void {
    if (this.disposed || !record.terminalIntent || record.terminalRetryTimer) {
      return;
    }
    const delay = this.retryDelay(record.terminalRetryAttempt++);
    record.terminalRetryTimer = setTimeout(() => {
      record.terminalRetryTimer = undefined;
      if (this.disposed) return;
      void this.attemptFinalization(record);
    }, delay);
  }

  // 【補足】ストリーミング書き込みの失敗処理。失敗バージョンを上げたうえで、
  // 再試行可能なら未送信フラグを立てて再試行を予約し、再試行不能なら streamFailed をラッチ（以後は送信しない）
  // してステータス行の更新も止める。カードの最終表示は確定時に updateInstance で書き込まれる。
  private handleStreamFailure(record: StatusRecord, error: unknown): void {
    record.streamFailureVersion++;
    if (
      !this.disposed &&
      !record.terminal &&
      isRetryableDingtalkCardError(error)
    ) {
      record.hasPendingWrite = true;
      this.scheduleStreamRetry(record);
    } else if (!record.terminal) {
      record.streamFailed = true;
      record.hasPendingWrite = false;
      if (record.statusTimer) {
        clearTimeout(record.statusTimer);
        record.statusTimer = undefined;
      }
    }
    this.options.onError?.('status card streaming', error);
  }

  // 【補足】指数バックオフの待ち時間: 1 秒 × 2^attempt（指数は最大 10 に制限）を 30 秒で頭打ち。
  // 例: 1s → 2s → 4s → 8s → 16s → 30s → 30s …
  private retryDelay(attempt: number): number {
    return Math.min(
      INITIAL_RETRY_INTERVAL_MS * 2 ** Math.min(attempt, 10),
      MAX_RETRY_INTERVAL_MS,
    );
  }

  // 【補足】レコードの後始末: 全タイマーを止め、各索引から取り除く。索引が既に別のレコードを指している
  // 場合（同じキーで作り直された場合）は消さないよう、同一性を確認してから削除する。
  private removeRecord(record: StatusRecord): void {
    record.abandonCreation?.();
    if (record.flushTimer) clearTimeout(record.flushTimer);
    if (record.streamRetryTimer) clearTimeout(record.streamRetryTimer);
    if (record.terminalRetryTimer) clearTimeout(record.terminalRetryTimer);
    if (record.statusTimer) clearTimeout(record.statusTimer);
    record.flushTimer = undefined;
    record.streamRetryTimer = undefined;
    record.terminalRetryTimer = undefined;
    record.statusTimer = undefined;
    if (this.recordsBySegment.get(record.segmentId) === record) {
      this.recordsBySegment.delete(record.segmentId);
    }
    if (this.recordsByOutTrack.get(record.outTrackId) === record) {
      this.recordsByOutTrack.delete(record.outTrackId);
    }
    const segmentIds = this.segmentIdsByRun.get(record.runId);
    segmentIds?.delete(record.segmentId);
    if (segmentIds?.size === 0) {
      this.segmentIdsByRun.delete(record.runId);
    }
  }

  // 【補足】アダプター停止時の後始末。カードの最終表示は書き込まずに、すべてのレコードとタイマーを破棄する。
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const record of [...this.recordsBySegment.values()]) {
      record.terminal = true;
      record.hasPendingWrite = false;
      this.removeRecord(record);
    }
    this.terminalSegmentIds.clear();
  }

  // 【補足】ステータス行「[状態 · ]モデル名 · 経過秒数s」を作る。実行中は状態を出さない。
  // second は秒単位の経過時間で、同じ秒なら更新を省くために使う。
  private statusLine(
    record: StatusRecord,
    state?: Exclude<StatusState, 'Running'>,
  ): { text: string; second: number } {
    const second = Math.max(
      0,
      Math.floor((Date.now() - record.startedAt) / 1000),
    );
    const model = this.options.model?.trim();
    return {
      text: [
        state ? this.statusStateLabel(state) : undefined,
        model,
        `${second}s`,
      ]
        .filter(Boolean)
        .join(' · '),
      second,
    };
  }

  private statusStateLabel(state: Exclude<StatusState, 'Running'>): string {
    if (!isChinesePresentationLanguage(this.options.language)) return state;
    return (
      {
        Completed: '已完成',
        Failed: '已失败',
        Stopped: '已终止',
        Cancelled: '已取消',
        Partial: '部分结果',
      }[state] ?? state
    );
  }

  // 【補足】実行中のステータス行（経過秒数）を更新する。秒が変わっていなければ何もしない。
  // CONTENT_SYNC_INTERVAL_SECONDS ごとに本文もカード変数へ同期する（ストリーミング表示とは別に、
  // カードの content 変数を最新に保つため【推測】）。成功で連続失敗カウンターをリセットし、
  // 失敗はカウントしてログに出すだけ（例外は外に出さない）。
  private async updateRunningStatus(record: StatusRecord): Promise<void> {
    if (this.disposed || record.terminal || record.streamFailed) return;
    const status = this.statusLine(record);
    if (status.second === record.lastStatusSecond) return;
    const syncContent =
      status.second - record.lastContentSyncSecond >=
      CONTENT_SYNC_INTERVAL_SECONDS;
    try {
      await this.options.client.updateInstance({
        outTrackId: record.outTrackId,
        cardParamMap: {
          ...(syncContent
            ? {
                content: activeContent(
                  record.phase,
                  record.content,
                  this.options.language,
                  record.sourcePrefix,
                ),
              }
            : {}),
          statusLine: status.text,
        },
      });
      record.lastStatusSecond = status.second;
      if (syncContent) record.lastContentSyncSecond = status.second;
      record.consecutiveStatusFailures = 0;
      // A success revives the per-second chain even when only a low-frequency
      // breaker probe is scheduled.
      // 成功したら、低頻度のブレーカー試行（probe）しか予約されていない状態でも、毎秒の更新チェーンを復活させる。
      if (record.statusTimer) {
        clearTimeout(record.statusTimer);
        record.statusTimer = undefined;
      }
      this.scheduleStatusRefresh(record);
    } catch (error) {
      record.consecutiveStatusFailures++;
      this.options.onError?.('status card metadata', error);
    }
  }

  // 【補足】ステータス行の定期更新を 1 回分予約する（setTimeout の連鎖で setInterval 相当を実現）。
  // 開始時刻からの経過に合わせて秒の区切りで発火するよう遅延を調整する（最小 50ms）。
  // 更新は writeChain に連結して本文の書き込みと直列化し、完了後に次回を予約する。
  // 連続失敗が MAX_CONSECUTIVE_STATUS_FAILURES に達したらサーキットブレーカー的に 30 秒間隔へ落とす。
  private scheduleStatusRefresh(
    record: StatusRecord,
    intervalMs = STATUS_REFRESH_INTERVAL_MS,
  ): void {
    if (
      this.disposed ||
      record.terminal ||
      record.streamFailed ||
      record.statusTimer
    )
      return;
    const elapsed = Math.max(0, Date.now() - record.startedAt);
    const delay = Math.max(50, intervalMs - (elapsed % intervalMs));
    record.statusTimer = setTimeout(() => {
      record.statusTimer = undefined;
      if (this.disposed || record.terminal || record.streamFailed) return;
      const refresh = record.writeChain.then(() =>
        this.updateRunningStatus(record),
      );
      record.writeChain = refresh;
      void refresh.finally(() => {
        if (
          record.consecutiveStatusFailures >= MAX_CONSECUTIVE_STATUS_FAILURES
        ) {
          // An idle card cannot revive through a flush once the breaker
          // trips, so keep a low-frequency probe instead of stopping forever.
          // ブレーカーが作動すると、出力が無い（アイドルな）カードは flush 経由では復活できない。
          // そのため完全に止めるのではなく、低頻度の試行（probe）を続ける。
          this.scheduleStatusRefresh(record, BREAKER_PROBE_INTERVAL_MS);
          return;
        }
        this.scheduleStatusRefresh(record);
      });
    }, delay);
  }
}
