/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マネージド（managed）経路の DingTalk アダプター本体。
// 通常（Legacy）の DingtalkAdapter.ts はこのプロセス内でモデルを動かして返信するが、こちらはモデルを動かさず、
// 1. DingTalk Stream で受けたロボット宛メッセージを「受信イベント」としてコントロールプレーン
//    （packages/managed-agent-server の Java サービス）へ投入（submitInbound）し、
// 2. コントロールプレーンの送信キュー（outbox）から返信を引き取り（claimDeliveries）、
// 3. sessionWebhook（テキスト）またはインタラクティブカードで DingTalk に送り、結果を receipt で報告する。
// 各段階の「引き受け」を副作用の前に managed-state.ts へ永続化し、再起動しても二重入力・二重送信が起きないようにしている。
// 生成元: packages/cli/src/commands/channel/managed-dingtalk.ts（依存は managed-dingtalk-deps.ts の
// createManagedDingtalkDeps で作る）。共通の型・契約は packages/channels/base/src/managed-channel.ts。
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  fitInboundText,
  MANAGED_OUTBOUND_LIMIT,
  resolvePrivatePolicy,
} from '@qwen-code/channel-base';
import type {
  ManagedChannelCapabilities,
  ManagedChannelPolicy,
  ManagedInboundEvent,
  ManagedClaimedDelivery,
  ManagedChannelControlPlane,
} from '@qwen-code/channel-base';
import {
  MANAGED_CARD_PROGRESS_LIMIT,
  MANAGED_DINGTALK_PENDING_LIMIT,
  ManagedDingtalkStateStore,
  RECENT_LIMIT,
  WEBHOOK_LIMIT,
} from './managed-state.js';
import type {
  ManagedDingtalkCardProgress,
  ManagedDingtalkState,
  ManagedReceipt,
} from './managed-state.js';

export type { ManagedReceipt } from './managed-state.js';

// H5d of #12827: the DingTalk reference adapter on the managed path. It never
// drives a model: an inbound robot message becomes one platform event the
// control plane admits (route binding + input + wake in the Session journal),
// and a reply comes back through the receipted outbox the adapter pulls.
// Every claim persists before its side effect, so a restart replays the same
// event or reports the same segment as unknown — never a second input, never
// a second send. See docs/design/2026-11-13-managed-channel-dingtalk-adapter.md.
//
// 日本語
// #12827 の H5d: マネージド経路における DingTalk のリファレンスアダプター。モデルは一切動かさない:
// 受信したロボット宛メッセージは、コントロールプレーンが受け付ける（ルート紐付け + 入力 + セッション
// ジャーナルでの起床）1 つのプラットフォームイベントになり、返信はアダプターが引き取る受領付き
// （receipted）の送信キュー（outbox）から戻ってくる。すべての claim は副作用の前に永続化されるため、
// 再起動しても同じイベントを再実行するか同じセグメントを unknown と報告するだけで、二重入力にも
// 二重送信にもならない。docs/design/2026-11-13-managed-channel-dingtalk-adapter.md を参照。

// 【補足】コントロールプレーンにとっては中身を解釈しない不透明な JSON（replyContext）。
/** What a reply needs, committed with the input and echoed by the outbox. （返信に必要な情報。入力と一緒にコミットされ、outbox からそのまま返ってくる） */
export interface DingtalkReplyContext {
  conversationId: string;
  sessionWebhook: string;
  senderId: string;
  robotCode: string;
}

export interface DingtalkSettings {
  clientId: string;
  clientSecret: string;
  pollInterval: number;
  /**
   * True when a configured pollInterval was rejected and the default used.
   * Reported by dingtalkSettings itself so the constructor's diagnostic
   * never re-derives the clamp decision (#17396 R1-3).
   *
   * 日本語
   * 設定された pollInterval が却下され既定値が使われたとき true。dingtalkSettings 自身が報告するので、
   * コンストラクタの診断メッセージが範囲補正の判断を再計算することはない（#17396 R1-3）。
   */
  pollIntervalRewritten?: boolean;
}

/** A connected stream the adapter reads robot messages from. （アダプターがロボット宛メッセージを読む接続済みストリーム） */
export interface ManagedDingtalkStreamClient {
  connect(): Promise<void>;
  disconnect(): void;
}

// 【補足】definitive が true なら「確定的な拒否」（再送しても無駄）＝ rejected、
// それ以外の失敗は「届いたか不明」＝ unknown として receipt を報告する。
/** The outcome of one webhook send, classified by the deps. （1 回の Webhook 送信の結果。分類は deps 側が行う） */
export interface DingtalkWebhookFailure extends Error {
  definitive?: boolean;
}

// 【補足】外部とのやり取りをすべて関数として注入するための依存インターフェース。本番実装は
// managed-dingtalk-deps.ts、テストではモックを渡す（Java の DI でインターフェースを差し替えるのと同じ発想）。
// - createStreamClient: DingTalk Stream 接続を作る。onMessage が true を返したフレームだけ ACK される。
// - sendWebhook: sessionWebhook へテキストを送る。
// - lock: 状態ディレクトリのプロセス間ロックを取る。戻り値は解放関数。onCompromised はロックを奪われたときに呼ばれる。
export interface ManagedDingtalkAdapterDeps {
  readonly createStreamClient: (
    settings: DingtalkSettings,
    onMessage: (messageId: string, data: string) => boolean,
  ) => ManagedDingtalkStreamClient;
  readonly sendWebhook: (webhook: string, text: string) => Promise<void>;
  /**
   * Render one segment into the delivery's provider-native card (H5e).
   * `create` selects createAndDeliver versus a full-snapshot updateInstance
   * edit. Failures carry `.definitive` exactly like sendWebhook, so the
   * adapter's rejected/unknown arm is surface-agnostic. Optional: an adapter
   * without card deps keeps the text path.
   *
   * 日本語
   * 1 つのセグメントを、その配信のプロバイダー固有カードに描画する（H5e）。`create` で
   * createAndDeliver（新規作成）か、全文スナップショットによる updateInstance 編集かを選ぶ。失敗は
   * sendWebhook とまったく同じく `.definitive` を持つので、アダプターの rejected/unknown 分岐は
   * 送信面（テキストかカードか）に依存しない。省略可能: カード用 deps の無いアダプターはテキスト経路のまま。
   */
  readonly sendCardSegment?: (input: {
    outTrackId: string;
    templateId: string;
    target: { chatId: string; isGroup: boolean };
    body: string;
    create: boolean;
  }) => Promise<void>;
  readonly lock: (
    directory: string,
    onCompromised: () => void,
  ) => Promise<() => Promise<void>>;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

export interface ManagedDingtalkAdapterOptions {
  readonly name: string;
  readonly cwd: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly controlPlane: ManagedChannelControlPlane;
  readonly deps: ManagedDingtalkAdapterDeps;
  /** Off, the caller drives `tick()` itself (tests); on by default. （オフなら呼び出し側が自分で `tick()` を回す（テスト用）。既定はオン） */
  readonly pollLoop?: boolean;
}

// 【補足】1 回の tick で引き取る配信の最大件数と、ポーリング間隔の既定値（ミリ秒）。
const CLAIM_BATCH = 16;
const DEFAULT_POLL_INTERVAL = 2_000;
// Shared by the clamp and the operator-facing diagnostic so a bound change
// cannot leave the message stating a range the code no longer enforces
// (#17396 R1-3).
// 範囲補正と運用者向け診断メッセージの両方で共有する。境界値を変えたときに、メッセージだけが
// もはや実装していない範囲を述べたまま残ることを防ぐ（#17396 R1-3）。
// 【補足】最大値 2_147_483_647 は setTimeout が扱える上限（2^31 - 1 ms）。
const MIN_POLL_INTERVAL = 250;
const MAX_POLL_INTERVAL = 2_147_483_647;
// 【補足】「このメッセージ固有」ではなく「インスタンスの設定（--workspace / --actor）自体が誤っている」
// ことを示す拒否コード。これが続くと受付を止めて（stall）保留する。1 回目だけはそのメッセージを捨てて様子を見る
// （INSTANCE_REFUSAL_DROP_LIMIT）。CHANNEL_NOT_FOUND は登録が消えたことを示し、再登録のきっかけになる。
const INSTANCE_SCOPED_REFUSALS = new Set([
  'workspace_not_found',
  'workspace_forbidden',
  'actor_scope_mismatch',
  'workspace_unavailable',
]);
const INSTANCE_REFUSAL_DROP_LIMIT = 1;
const CHANNEL_NOT_FOUND = 'channel_not_found';

// H5e of #12827: the card body bound, in UTF-16 units, mirroring the Legacy
// status card's CONTENT_LIMIT. A ledger segment can be 48 KiB of UTF-8 and a
// reply up to 64 of them, so a card cannot carry every reply; the overflow
// falls back to the text path rather than truncating content the receipts
// would then claim as delivered.
// #12827 の H5e: カード本文の上限（UTF-16 単位）。Legacy のステータスカードの CONTENT_LIMIT と同じ値。
// 台帳の 1 セグメントは UTF-8 で 48 KiB になりえ、返信は最大 64 セグメントなので、カードにすべての返信は
// 載らない。上限を超えた分は、受領（receipt）が「配信済み」と主張することになる内容を切り詰める代わりに、
// テキスト経路へフォールバックする。
export const MANAGED_CARD_CONTENT_LIMIT = 20_000;

/**
 * The deterministic provider-side handle of one delivery's card. A pure
 * function of the delivery identity, so a restart re-derives the same handle
 * and never creates a second card, while a resend (a new deliveryId) gets its
 * own. 45 characters, inside the provider's 64-character outTrackId bound; the
 * prefix mirrors the Legacy qwen-status-/qwen-result- convention.
 *
 * 日本語
 * 1 件の配信のカードに対する、プロバイダー側の決定的（deterministic）なハンドル。配信 ID だけから
 * 計算される純粋関数なので、再起動しても同じハンドルを再計算でき 2 枚目のカードを作らない一方、
 * 再送（新しい deliveryId）には別のハンドルが割り当たる。45 文字で、プロバイダーの outTrackId 上限
 * 64 文字に収まる。接頭辞は Legacy の qwen-status- / qwen-result- の命名に倣っている。
 */
export function managedCardOutTrackId(deliveryId: string): string {
  return `qwen-managed-${createHash('sha256')
    .update(deliveryId)
    .digest('hex')
    .slice(0, 32)}`;
}

/**
 * The operator-authored card template id from the channel config, or undefined
 * when absent or unusable. Reuses the credential rule (validCredential) rather
 * than restating its CR/LF/NUL predicate, so the next hardening of that rule
 * lands in one copy (R1-10); a copy-paste artifact cannot reach the card API.
 *
 * 日本語
 * チャネル設定に運用者が書いたカードテンプレート ID。無い、または使えない場合は undefined。
 * CR/LF/NUL の判定を書き直さず資格情報のルール（validCredential）を再利用するので、そのルールを
 * 次に強化したときも修正は 1 か所で済む（R1-10）。コピー＆ペースト由来のゴミがカード API に届くことはない。
 */
export function dingtalkCardTemplateId(
  config: Readonly<Record<string, unknown>>,
): string | undefined {
  const raw = config['cardTemplateId'];
  if (!validCredential(raw)) return undefined;
  return raw.trim();
}

/**
 * The settled delivery state a receipt answer surfaces, if any. The control
 * plane returns the delivery view (carrying `state`); a double that does not
 * surface it resolves to undefined, which reads as "not provably terminal".
 *
 * 日本語
 * receipt の応答が示す確定済みの配信状態（あれば）。コントロールプレーンは配信ビュー（`state` を含む）を
 * 返す。それを返さないテストダブル等では undefined となり、「終了状態だと証明できない」と解釈される。
 */
function settledDeliveryState(settled: unknown): string | undefined {
  if (settled && typeof settled === 'object') {
    const state = (settled as { state?: unknown }).state;
    if (typeof state === 'string') return state;
  }
  return undefined;
}

interface InboxItem {
  messageId: string;
  data: string;
}

/**
 * The surface one segment renders into. A text decision carries the prior card
 * progress when the text is an overflow fallback, so the loop persists the
 * `mode: 'text'` switch; a plain text decision (no card engaged) carries none.
 *
 * 日本語
 * 1 つのセグメントを描画する送信面。テキストの判断が上限超過によるフォールバックである場合は直前の
 * カード進捗を持ち、ループが `mode: 'text'` への切り替えを永続化できるようにする。カードを使っていない
 * 単なるテキストの判断は何も持たない。
 */
type CardDecision =
  | { render: 'text'; fallback?: ManagedDingtalkCardProgress }
  | { render: 'card'; outTrackId: string; body: string; create: boolean };

// 【補足】設定から clientId / clientSecret / pollInterval を取り出して検証する。資格情報が不正なら例外
// （起動失敗）、pollInterval が範囲外なら既定値に置き換えて pollIntervalRewritten で知らせる。
export function dingtalkSettings(
  config: Readonly<Record<string, unknown>>,
): DingtalkSettings {
  const clientId = config['clientId'];
  const clientSecret = config['clientSecret'];
  if (!validCredential(clientId))
    throw new Error('DingTalk channel requires a clientId.');
  if (!validCredential(clientSecret))
    throw new Error('DingTalk channel requires a clientSecret.');
  const rawInterval = config['pollInterval'];
  const pollInterval = Number(rawInterval ?? DEFAULT_POLL_INTERVAL);
  const intervalAccepted =
    Number.isSafeInteger(pollInterval) &&
    pollInterval >= MIN_POLL_INTERVAL &&
    pollInterval <= MAX_POLL_INTERVAL;
  return {
    clientId: (clientId as string).trim(),
    clientSecret: (clientSecret as string).trim(),
    pollInterval: intervalAccepted ? pollInterval : DEFAULT_POLL_INTERVAL,
    pollIntervalRewritten: rawInterval !== undefined && !intervalAccepted,
  };
}

// Mirror the email credential rule: a copy-paste trailing newline or an
// embedded CR/LF/NUL must be rejected, not passed through to the token
// exchange where it surfaces as an auth error pointing at the credential.
// email の資格情報ルールに倣う: コピー＆ペーストで付いた末尾の改行や、埋め込まれた CR/LF/NUL は
// 拒否しなければならない。そのままトークン交換に渡すと、資格情報を指す認証エラーとして現れてしまう。
function validCredential(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !/[\r\n\0]/.test(value);
}

export class ManagedDingtalkAdapter {
  readonly settings: DingtalkSettings;
  readonly policy: ManagedChannelPolicy;
  /** H5e: DingTalk renders one delivery as one card, edited per segment. （H5e: DingTalk は 1 件の配信を 1 枚のカードとして描画し、セグメントごとに編集する） */
  readonly capabilities: ManagedChannelCapabilities = { cards: true };
  private readonly cardTemplateId?: string;
  private readonly store: ManagedDingtalkStateStore;
  private readonly controlPlane: ManagedChannelControlPlane;
  private readonly deps: ManagedDingtalkAdapterDeps;
  private readonly log: (line: string) => void;
  private readonly pollLoop: boolean;
  private state?: ManagedDingtalkState;
  private stream?: ManagedDingtalkStreamClient;
  private releaseLock?: () => Promise<void>;
  private running = false;
  private ownershipLost = false;
  private loop?: Promise<void>;
  private abort?: AbortController;
  private registeredGeneration?: number;
  private instanceStalled = false;
  // 【補足】以下の logged* フラグは「障害状態に入った最初の 1 回だけログを出す」ためのラッチ。
  // registeredGeneration は登録済みの世代（0 は「登録が拒否された／要再登録」の印）。
  private loggedNoClaimSlot = false;
  private loggedAcceptFailure = false;
  private loggedNoReplyTarget = false;
  private loggedSettleFailure = false;

  constructor(options: ManagedDingtalkAdapterOptions) {
    this.settings = dingtalkSettings(options.config);
    this.cardTemplateId = dingtalkCardTemplateId(options.config);
    const senderPolicy = resolvePrivatePolicy(options.config);
    if (senderPolicy === 'pairing') {
      // The managed policy shape has no pairing arm; silently coercing it to
      // an empty allowlist would skip every message while reporting running.
      // managed のポリシー形式には pairing（ペアリング）の分岐が無い。黙って空の許可リストに変換すると、
      // 稼働中と報告しながらすべてのメッセージを読み飛ばしてしまう。
      throw new Error(
        'The managed DingTalk path does not support privatePolicy "pairing"; use allowedUsers, open, or disabled.',
      );
    }
    // 【補足】コントロールプレーンへ登録するポリシー。'disabled' / 'open' 以外（allowlist 等）は許可リスト方式。
    const allowed = options.config['allowedUsers'];
    this.policy = {
      adapter: 'dingtalk',
      senderPolicy:
        senderPolicy === 'disabled' || senderPolicy === 'open'
          ? senderPolicy
          : 'allowlist',
      allowedSenders: Array.isArray(allowed)
        ? allowed.filter((entry): entry is string => typeof entry === 'string')
        : [],
      dispatchMode:
        options.config['dispatchMode'] === 'steer' ? 'steer' : 'followup',
    };
    this.store = new ManagedDingtalkStateStore(
      options.name,
      options.cwd,
      this.settings.clientId,
      options.controlPlane.destinationKey ?? '',
    );
    this.controlPlane = options.controlPlane;
    this.deps = options.deps;
    this.log =
      options.deps.log ?? ((line) => process.stderr.write(`${line}\n`));
    // The clamp in dingtalkSettings is silent; say so when it reports a
    // rewrite, or an operator tuning the poll rate sees no effect and no
    // explanation (#17173 R12). The decision and the bounds come from the
    // settings clamp itself, never re-derived here (#17396 R1-3).
    // dingtalkSettings の範囲補正は何も言わないので、書き換えを報告したときはその旨をログに出す。
    // そうしないと、ポーリング頻度を調整した運用者には効果も説明も見えない（#17173 R12）。判断と境界値は
    // 設定の補正処理そのものから取り、ここで再計算はしない（#17396 R1-3）。
    if (this.settings.pollIntervalRewritten) {
      this.log(
        `Managed DingTalk pollInterval ${String(options.config['pollInterval'])} is not an integer in [${MIN_POLL_INTERVAL}, ${MAX_POLL_INTERVAL}]; using ${this.settings.pollInterval} ms.`,
      );
    }
    // A configured-but-unusable template id silently disables cards forever;
    // announce the refusal once (the fact, not the value) so "cards never
    // appear" has a diagnosable cause, like the pollInterval rewrite above.
    // Non-fatal: without a usable template the adapter stays on the text path
    // (R1-10).
    // 設定されているのに使えないテンプレート ID は、黙ってカードを永久に無効にしてしまう。拒否したことを
    // 1 度だけ告知し（値ではなく事実のみ）、「カードが一切出ない」に診断可能な原因を与える。上の
    // pollInterval の書き換えと同様。致命的ではない: 使えるテンプレートが無ければテキスト経路のまま（R1-10）。
    if (
      options.config['cardTemplateId'] !== undefined &&
      this.cardTemplateId === undefined
    ) {
      this.log(
        'Managed DingTalk cardTemplateId is configured but unusable (not a non-empty string, or it contains CR/LF/NUL); cards are disabled and replies use the text path.',
      );
    }
    this.pollLoop = options.pollLoop ?? true;
  }

  get stateFile(): string {
    return this.store.file;
  }

  get generation(): number | undefined {
    return this.state?.generation;
  }

  // 【補足】起動処理。手順:
  // 1. 状態ディレクトリのロックを取る（取れなければ別プロセスが稼働中として失敗）。
  // 2. 状態ファイルを読み込み、旧形式の台帳が取り残されていれば告知する。
  // 3. 保留（held）中の claim があれば stall 状態で再開する。
  // 4. Stream 接続 → コントロールプレーンへ登録 → 未報告の送信結果を報告。
  // 5. 成功したら旧台帳をアーカイブし、ポーリングループ（runLoop）を開始する。
  // 途中で失敗したら停止してロックを解放し、例外を呼び出し元（CLI）へ伝える。
  async connect(): Promise<void> {
    if (this.running || this.releaseLock)
      throw new Error('Managed DingTalk adapter is already connected.');
    try {
      this.releaseLock = await this.deps.lock(this.store.directory, () => {
        // A reaped stale lock means a second owner won the state directory.
        // Stop, and stop persisting: an in-flight tick or the shutdown drain
        // must not rewrite the file the new owner now holds.
        // 古いロックが回収された＝別の所有者が状態ディレクトリを取った、ということ。停止し、永続化も止める:
        // 実行中の tick やシャットダウン時の後処理が、新しい所有者のファイルを書き換えてはならない。
        this.ownershipLost = true;
        this.log(
          'Managed DingTalk state ownership was lost to another process; adapter stopped.',
        );
        this.stop();
      });
    } catch {
      throw new Error(
        'DingTalk state is owned by another process; managed adapter not started.',
      );
    }
    try {
      const loaded = this.store.load();
      // The upgrade to per-registration ledgers strands the legacy
      // managed-state.json: make the drop explicit, never silent. Detect it
      // even when a keyed ledger already exists — a rollback to the
      // pre-upgrade build can stage fresh legacy claims after the upgrade
      // (R2-6). The legacy ledger is not adopted — that would replay one
      // registration's pending into another. It is archived only once the
      // start succeeds (below), so a failed first start leaves the file for a
      // rollback to recover (R3-2).
      // 登録ごとの台帳へのアップグレードで、旧 managed-state.json は取り残される: その取りこぼしを
      // 暗黙にせず明示する。キー付き台帳が既にあっても検出する — アップグレード前のビルドへの
      // ロールバックで、アップグレード後に新たな旧形式の claim が積まれうる（R2-6）。旧台帳は取り込まない —
      // 取り込むとある登録の pending を別の登録で再実行してしまう。アーカイブは起動が成功してから
      // （下で）行うので、初回起動が失敗した場合はロールバックで回復できるようファイルを残す（R3-2）。
      const legacy = this.store.strandedLegacyLedger();
      if (legacy) {
        // An unreadable legacy is not an empty one: its counts are unknown and
        // any claims it held are stranded (R3-1). Name the inbound and outbound
        // consequences separately so an outbound-only strand does not report
        // lost inbound messages, and a quiescent 0/0 legacy reports no loss
        // (R2-1).
        // 読めない旧台帳は空の台帳ではない: 件数は不明で、保持していた claim は取り残される（R3-1）。
        // 受信側と送信側の影響を分けて書くことで、送信側だけの取り残しが受信メッセージの損失として
        // 報告されず、静止した 0/0 の旧台帳は損失なしと報告されるようにする（R2-1）。
        const pendingLabel = legacy.readable ? legacy.pending : 'unknown';
        const outboundLabel = legacy.readable ? legacy.outbound : 'unknown';
        let consequence = '';
        if (!legacy.readable) {
          consequence =
            ' Its contents could not be read, so any staged-but-unadmitted claims it held are stranded.';
        } else {
          if (legacy.pending > 0)
            consequence +=
              ' Its staged-but-unadmitted claims were acked to the provider and are lost.';
          if (legacy.outbound > 0)
            consequence +=
              ' Its un-receipted outbound segments were dropped, so their delivery status is unknown.';
        }
        this.log(
          `Managed DingTalk upgraded to per-registration ledgers; the legacy ledger ${legacy.path} (${pendingLabel} pending, ${outboundLabel} outbound) is stranded and not replayed.${consequence}`,
        );
      }
      // 【補足】状態ファイルが無ければ（初回起動）、世代 1 の空の状態から始める。
      this.state = loaded ?? {
        version: 1,
        generation: 1,
        pending: [],
        outbound: [],
        recent: [],
        webhooks: {},
      };
      // 【補足】前回 stall 中に終了していた場合は、stall 状態を引き継ぎ、拒否回数も
      // 「次の拒否で即保留」になる値まで引き上げておく。
      if (this.state.pending.some((entry) => entry.held)) {
        this.instanceStalled = true;
        this.state.instanceRefusals = Math.max(
          this.state.instanceRefusals ?? 0,
          INSTANCE_REFUSAL_DROP_LIMIT + 1,
        );
      }
      this.persist();
      this.abort = new AbortController();
      this.running = true;
      this.loggedNoClaimSlot = false;
      this.loggedAcceptFailure = false;
      this.loggedNoReplyTarget = false;
      this.loggedSettleFailure = false;
      this.registeredGeneration = undefined;
      this.stream = this.deps.createStreamClient(
        this.settings,
        (messageId, data) => this.onMessage(messageId, data),
      );
      await this.stream.connect();
      if (!this.running)
        throw new Error('Managed DingTalk adapter stopped during connection.');
      await this.ensureRegistered(this.state);
      await this.reportOrphanedOutbound();
      // A lock compromise can land during the awaits above (the update timer
      // fires while register() is in flight). Re-check so connect() rejects
      // rather than resolving a healthy-looking start for a stopped, deaf
      // adapter the CLI would then park on.
      // ロックの侵害は上の await の間にも起こりうる（register() の実行中に更新タイマーが発火する）。
      // 再確認して、停止済みで何も受け取らないアダプターに対して正常起動に見える resolve をせず、
      // connect() を reject する。そうしないと CLI はそのアダプターの上で待ち続けてしまう。
      if (!this.running || this.ownershipLost)
        throw new Error('Managed DingTalk adapter stopped during connection.');
      // The start succeeded, so archive the reported legacy: a static legacy is
      // not re-announced on every later start, and a second registration of the
      // entry is not told the first registration's claims were its own (R2-6).
      // A failed start above leaves it untouched for a rollback to recover
      // (R3-2); the notice then simply repeats on the retry.
      // 起動に成功したので、報告済みの旧台帳をアーカイブする: 変化しない旧台帳が起動のたびに再告知
      // されず、同じエントリの 2 つ目の登録に 1 つ目の登録の claim を自分のものとして伝えることもない（R2-6）。
      // 上で起動が失敗した場合は、ロールバックで回復できるよう手を付けずに残す（R3-2）。その場合、
      // 再試行時に告知が繰り返されるだけである。
      if (legacy) {
        const archived = this.store.archiveStrandedLegacy();
        // The notice above names the legacy path, which this rename moves; name
        // the archived path too so an operator following the notice can still
        // find the preserved claims instead of hitting ENOENT (R4-1).
        // 上の告知は旧台帳のパスを示しているが、このリネームでそれは移動する。アーカイブ先のパスも
        // 示して、告知を見た運用者が ENOENT に当たらず保存された claim を見つけられるようにする（R4-1）。
        if (archived) {
          this.log(
            `Managed DingTalk archived the legacy ledger to ${archived}; the claims it held are preserved there for inspection.`,
          );
        }
      }
      if (this.pollLoop) this.loop = this.runLoop();
    } catch (error) {
      this.stop();
      // Frames acked between stream.connect() and a failed registration were
      // already persisted as claims by onMessage, so a restart re-drives them;
      // there is no in-memory inbox to drain.
      // stream.connect() から登録失敗までの間に ACK したフレームは、onMessage が既に claim として
      // 永続化しているので、再起動で再投入される。吐き出すべきメモリ上の受信箱は無い。
      await this.release();
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    this.stop();
    await this.loop;
    // Accepted frames are already durable claims (onMessage persists before
    // acking), so shutdown has no inbox to drain.
    // 受け付けたフレームは既に永続化された claim なので（onMessage は ACK の前に永続化する）、
    // シャットダウン時に吐き出すべき受信箱は無い。
    await this.controlPlane.disconnect().catch(() => undefined);
    await this.release();
  }

  // 【補足】1 tick の順序: 必要なら再登録 → pending を投入 → 未報告の receipt を報告 → 新しい配信を引き取り送信。
  // `this.state!` の `!` は「ここでは undefined でない」とコンパイラに伝える非 null 表明。
  /** One admission re-drive and one outbound pull, for callers that drive it. （受付の再投入と送信キューの引き取りを 1 回ずつ行う。自分で駆動する呼び出し側向け） */
  async tick(): Promise<void> {
    await this.ensureRegistered(this.state!);
    await this.resubmitPending();
    await this.reportOrphanedOutbound();
    await this.pullOutbox();
  }

  // Returns whether the frame was durably accepted. Acceptance is the commit
  // point: the caller acks SUCCESS only on true, and true is returned only
  // after stageInbound has persisted the claim, so a hard kill in the window
  // before the next tick cannot lose an acked frame — the provider never
  // redelivers on this ack-once stream. A full claim table, a stall, or an
  // unregistered instance leaves the frame unacked (LATER) for provider
  // redelivery; a store.save() failure also returns false rather than letting
  // the throw escape into the SDK callback.
  //
  // 日本語
  // フレームを永続的に受け付けたかどうかを返す。受け付けがコミットポイントになる: 呼び出し側は true の
  // ときだけ SUCCESS を ACK し、true は stageInbound が claim を永続化した後にしか返さない。そのため、
  // 次の tick までの間にプロセスが強制終了されても ACK 済みフレームは失われない — この ACK が一度きりの
  // ストリームでは、プロバイダーは再配信しない。claim 表が満杯、stall 中、未登録のインスタンスの場合は
  // フレームを ACK せず（LATER）、プロバイダーの再配信に任せる。store.save() の失敗も、例外を SDK の
  // コールバックへ漏らさず false を返す。
  private onMessage(messageId: string, data: string): boolean {
    if (!this.running || this.ownershipLost) return false;
    if (
      this.instanceStalled ||
      this.registeredGeneration === 0 ||
      (this.state?.pending.length ?? 0) >= MANAGED_DINGTALK_PENDING_LIMIT
    ) {
      // Log only on the transition into the outage: during a stall every
      // redelivery meets this gate, and a line per frame would drown the
      // log (#17173 R12). The next accepted frame re-arms the line.
      // 障害状態に入った時点でのみログを出す: stall 中は再配信のたびにこの関門に当たり、フレームごとに
      // 1 行出すとログが埋もれる（#17173 R12）。次にフレームを受け付けるとログが再び有効になる。
      if (!this.loggedNoClaimSlot) {
        this.loggedNoClaimSlot = true;
        this.log(
          `Managed DingTalk has no durable claim slot; message ${messageId} is left unacked for redelivery.`,
        );
      }
      return false;
    }
    try {
      // Only a staged claim is an acceptance: a skipped frame also returns
      // normally (it is acked), and must not re-arm the outage latches.
      // 積まれた claim だけが受け付けである: 読み飛ばしたフレームも正常に戻る（ACK される）が、
      // 障害ログのラッチを再有効化してはならない。
      if (this.stageInbound({ messageId, data })) {
        this.loggedNoClaimSlot = false;
        this.loggedAcceptFailure = false;
        this.loggedNoReplyTarget = false;
      }
      return true;
    } catch (error) {
      // A failed save leaves the frame unacked (LATER); say why, or a disk
      // outage reads as silent message loss (#17173 R10). Latched like the
      // no-slot line: a persistent store failure redelivers every frame, and
      // a line per redelivery would drown the log (#17396 R1-2).
      // 保存に失敗したフレームは ACK されない（LATER）。理由をログに出さないと、ディスク障害が無言の
      // メッセージ損失に見えてしまう（#17173 R10）。no-slot の行と同様にラッチする: ストアの障害が続くと
      // すべてのフレームが再配信され、再配信ごとに 1 行出すとログが埋もれる（#17396 R1-2）。
      if (!this.loggedAcceptFailure) {
        this.loggedAcceptFailure = true;
        this.log(
          `Managed DingTalk could not durably accept message ${messageId}: ${persistErrorText(error)}; it is left unacked for redelivery.`,
        );
      }
      return false;
    }
  }

  // 【補足】ポーリングループ。running の間 tick() を繰り返し、各回の間は pollInterval だけ待つ。
  // 待機は AbortSignal 付きの delay（node:timers/promises）なので、stop() で abort されると即座に抜ける
  // （reject は .catch で握りつぶす）。tick の例外はログに出して継続する。
  private async runLoop(): Promise<void> {
    try {
      while (this.running) {
        try {
          await this.tick();
        } catch (error) {
          this.log(`Managed DingTalk tick failed: ${String(error)}`);
        }
        if (this.running)
          await delay(this.settings.pollInterval, undefined, {
            signal: this.abort!.signal,
          }).catch(() => {});
      }
    } finally {
      this.stop();
    }
  }

  // 【補足】送信者ポリシーの判定。switch の default は 'allowlist'。
  private senderAllowed(sender: string): boolean {
    switch (this.policy.senderPolicy) {
      case 'disabled':
        return false;
      case 'open':
        return true;
      default:
        return this.policy.allowedSenders.includes(sender);
    }
  }

  // Synchronously stage the frame as a durable claim. Acceptance is the commit
  // point: onMessage calls this before acking SUCCESS, so the claim is on disk
  // before the provider is told the frame was received and a hard kill in the
  // window before the next tick cannot lose it. The async submit() is left to
  // the tick (resubmitPending). A store.save() failure throws and onMessage
  // returns false (LATER) so the provider redelivers. Returns whether a claim
  // was staged: a skipped frame is acked too, but is not an acceptance.
  //
  // 日本語
  // フレームを同期的に永続 claim として積む。受け付けがコミットポイント: onMessage は SUCCESS を ACK する
  // 前にこれを呼ぶので、フレームを受信したとプロバイダーに伝える前に claim はディスク上にあり、次の
  // tick までの間の強制終了でも失われない。非同期の submit() は tick（resubmitPending）に任せる。
  // store.save() が失敗すると例外を投げ、onMessage は false（LATER）を返してプロバイダーに再配信させる。
  // claim を積んだかどうかを返す: 読み飛ばしたフレームも ACK されるが、受け付けではない。
  // 【補足】判定の順序: JSON 解析 → グループ会話を除外 → 必須項目の確認 → 送信者ポリシー →
  // Webhook キャッシュ更新 → 返信先の有無 → 重複排除 → pending に追加して永続化。
  private stageInbound(item: InboxItem): boolean {
    const state = this.state!;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(item.data) as Record<string, unknown>;
    } catch {
      this.log(
        `Managed DingTalk message ${item.messageId} is not JSON; skipped.`,
      );
      return false;
    }
    const conversationId = str(parsed['conversationId']);
    const sessionWebhook = str(parsed['sessionWebhook']);
    const senderId =
      str(parsed['senderStaffId']) ?? str(parsed['senderId']) ?? '';
    const msgId = str(parsed['msgId']) ?? item.messageId;
    const conversationType = str(parsed['conversationType']);
    const rawText = extractText(parsed);
    const text = rawText ? fitInboundText(rawText) : rawText;
    const eventId = `dingtalk:${msgId}`;
    // 【補足】読み飛ばしたフレームも recent に記録しておき、再配信されても再処理しないようにする。
    const skip = () => {
      state.recent = [...state.recent, eventId].slice(-RECENT_LIMIT);
      this.persist();
    };
    // The managed path serves private chats under the private-chat policy.
    // A group frame would be answered into the group webhook for every member
    // to read, so drop it until an explicit group policy exists (Legacy's
    // GroupGate defaults to disabled for the same reason). Drop it before the
    // webhook cache write so group traffic never spends the cache budget the
    // admission gate depends on (#17173 R3-2).
    // マネージド経路は個人チャットを個人チャットのポリシーで扱う。グループのフレームに応答すると
    // グループ Webhook に投稿され全メンバーが読めてしまうので、明示的なグループポリシーができるまでは
    // 破棄する（Legacy の GroupGate が既定で disabled なのも同じ理由）。受付の関門が依存する Webhook
    // キャッシュの容量をグループのトラフィックが消費しないよう、キャッシュに書く前に破棄する（#17173 R3-2）。
    // 【補足】DingTalk の conversationType は '1' が 1 対 1、'2' がグループ。
    if (conversationType === '2') {
      this.log(
        `Managed DingTalk group message ${item.messageId} is skipped; the managed path serves private chats only.`,
      );
      skip();
      return false;
    }
    if (!conversationId || !senderId || !text) {
      // A non-text or unroutable frame is acked and dropped; leave a line so
      // the drop is visible instead of silent (#17173 R12). Name the actual
      // cause: a non-text frame carrying both ids is the common trigger and
      // must not read as a malformed frame (#17396 R1-4). Only the messageId
      // and the field/msgtype are logged — never the text or the webhook.
      // テキストでない、または宛先を決められないフレームは ACK して破棄する。破棄が無言にならないよう
      // ログを 1 行残す（#17173 R12）。実際の原因を示す: 両方の ID を持つテキスト以外のフレームがよくある
      // 原因であり、壊れたフレームのように読めてはならない（#17396 R1-4）。ログに出すのは messageId と
      // 項目名／msgtype だけで、本文や Webhook は決して出さない。
      const msgtype = str(parsed['msgtype']);
      const missing = [
        !conversationId ? 'conversationId' : undefined,
        !senderId ? 'senderId' : undefined,
        !text ? 'text' : undefined,
      ].filter((field): field is string => field !== undefined);
      const reason =
        missing.length === 1 &&
        missing[0] === 'text' &&
        msgtype &&
        msgtype !== 'text'
          ? `is not a text frame (msgtype ${msgtype})`
          : `is missing ${missing.join(', ')}`;
      this.log(
        `Managed DingTalk message ${item.messageId} ${reason}; skipped.`,
      );
      skip();
      return false;
    }
    // Evaluate the allowlist before touching the cache: a sender the policy
    // refuses must not spend the webhook-cache budget admission depends on
    // (#17173 R4-2).
    // キャッシュに触れる前に許可リストを評価する: ポリシーが拒否する送信者が、受付が依存する
    // Webhook キャッシュの容量を消費してはならない（#17173 R4-2）。
    if (!this.senderAllowed(senderId)) {
      this.log(
        `Managed DingTalk sender ${senderId} is not allowed; message skipped.`,
      );
      skip();
      return false;
    }
    // Remember the newest webhook for the conversation: the reply may arrive
    // after this webhook's own message is long gone. Only private frames from
    // allowed senders reach this point, so neither group traffic nor refused
    // senders evict a private conversation (#17173 R3-2, R4-2).
    // 会話ごとに最新の Webhook を覚えておく: 返信は、この Webhook を運んだメッセージ自体がとうに
    // 過ぎ去った後に届くかもしれない。ここに来るのは許可された送信者からの個人チャットのフレームだけ
    // なので、グループのトラフィックも拒否された送信者も個人の会話を追い出さない（#17173 R3-2, R4-2）。
    // 【補足】sessionWebhook は DingTalk が受信メッセージに付ける、一定時間有効な返信用 URL。
    if (sessionWebhook) {
      this.touchWebhook(conversationId, sessionWebhook);
    }
    // A frame with no usable reply target — neither a committed sessionWebhook
    // nor one cached for the conversation — can never be answered; drop it at
    // admission instead of spending a claim slot and control-plane work on a
    // reply the send path would only reject (#17173 R1-32).
    // 使える返信先 — コミットされた sessionWebhook も、会話に対するキャッシュも — が無いフレームには
    // 決して返信できない。送信経路で拒否されるだけの返信のために claim の枠やコントロールプレーンの
    // 処理を使わず、受付の段階で破棄する（#17173 R1-32）。
    const cached = this.cachedWebhook(conversationId);
    if (cached === undefined) {
      // Eviction of a definitively refused webhook makes this a routine
      // path; leave a line so the acked drop is diagnosable (#17396 R1-1).
      // Latched: a dead cache entry lands a whole burst here, and the gate
      // runs before the recent-window dedupe. Only ids are logged — the
      // webhook is a bearer capability.
      // 確定的に拒否された Webhook を追い出すので、ここは日常的に通る経路になる。ACK した上での破棄を
      // 診断できるよう 1 行残す（#17396 R1-1）。ラッチ付き: 死んだキャッシュエントリは一連のフレームを
      // まとめてここへ送り込み、しかもこの関門は recent ウィンドウによる重複排除より前に走る。ログに出すのは
      // ID だけ — Webhook は持っているだけで使える権限（bearer capability）である。
      if (!this.loggedNoReplyTarget) {
        this.loggedNoReplyTarget = true;
        this.log(
          `Managed DingTalk message ${item.messageId} has no sessionWebhook and none cached for conversation ${conversationId}; skipped.`,
        );
      }
      skip();
      return false;
    }
    // A webhook-less frame admitted on the cached entry still counts as seen:
    // refresh its recency so the busiest conversation is not the one evicted
    // (#17173 R3-4).
    // キャッシュ済みのエントリで受け付けた Webhook 無しのフレームも「見た」ものとして扱う: 最も活発な
    // 会話が追い出されないよう、その鮮度を更新する（#17173 R3-4）。
    if (!sessionWebhook) {
      this.touchWebhook(conversationId, cached);
    }
    // Dedupe against both the settled window and the in-flight claims: a frame
    // redelivered while its claim is still pending (its admission answer was
    // lost) must not be staged a second time before recent is updated.
    // 確定済みウィンドウ（recent）と処理中の claim（pending）の両方に対して重複を排除する: claim がまだ
    // pending の間に（受付の応答が失われて）再配信されたフレームを、recent が更新される前に二重に積んではならない。
    if (
      state.recent.includes(eventId) ||
      state.pending.some((entry) => entry.eventId === eventId)
    ) {
      return false;
    }
    // 【補足】コントロールプレーンへ投入する受信イベント。scope の chat_thread は会話（conversationId）単位で
    // セッションを割り当てることを表す。`satisfies DingtalkReplyContext` は「この値がその型に合うか」を
    // 検査しつつ、値の型自体は広げない TypeScript 4.9+ の構文（Java には無い）。
    const event: ManagedInboundEvent = {
      accountGeneration: state.generation,
      platformEventId: eventId,
      semanticRevision: 1,
      scope: {
        kind: 'chat_thread',
        senderId: null,
        chatId: conversationId,
        threadId: conversationId,
      },
      senderId,
      chatId: conversationId,
      threadId: conversationId,
      subject: null,
      text,
      attachments: [],
      replyContext: {
        conversationId,
        // Snapshot the reply target at admission: a frame admitted on the
        // cached webhook must not lose its reply if the cache entry is evicted
        // before the answer is claimed. send() still prefers the live cache, so
        // a fresher webhook keeps winning (#17173 R3-3).
        // 返信先は受付時点でスナップショットする: キャッシュ済み Webhook で受け付けたフレームは、返信が
        // 引き取られる前にキャッシュエントリが追い出されても返信先を失ってはならない。send() は依然として
        // 現在のキャッシュを優先するので、より新しい Webhook があればそちらが使われる（#17173 R3-3）。
        sessionWebhook: sessionWebhook ?? cached,
        senderId,
        robotCode: this.settings.clientId,
      } satisfies DingtalkReplyContext,
    };
    const previousPending = state.pending;
    state.pending = [...state.pending, { eventId, event }].slice(
      -MANAGED_DINGTALK_PENDING_LIMIT,
    );
    try {
      this.persist();
    } catch (error) {
      // A failed save must not leave the claim in memory: the dedupe arm would
      // then ack a redelivery for a claim the store never accepted, and this
      // ack-once stream never redelivers a SUCCESS-acked frame. Roll back so the
      // redelivery re-stages; onMessage turns the throw into LATER.
      // 保存に失敗した claim をメモリ上に残してはならない: 残すと重複排除の分岐が、ストアが受け付けて
      // いない claim の再配信を ACK してしまい、この一度きりのストリームは SUCCESS で ACK したフレームを
      // 二度と再配信しない。ロールバックして再配信時に積み直せるようにする。onMessage が例外を LATER に変える。
      state.pending = previousPending;
      throw error;
    }
    return true;
  }

  // 【補足】pending の 1 件をコントロールプレーンへ投入（submitInbound）し、結果に応じて状態を更新する。
  // - 成功: pending から外し recent に記録（応答が replayed＝既に受理済みでも同様）。保留中の claim が
  //   新たに受理されたら stall を解除する。
  // - 登録拒否: registeredGeneration=0 にして次の tick で再登録させる。
  // - 400/403/409 やインスタンス単位の 404: 確定的拒否。インスタンス単位なら 2 回目以降は claim を保留して
  //   受付を止める（stall）。それ以外はそのメッセージだけ破棄。
  // - 上記以外（ネットワーク断・5xx 等）: pending に残し、次の tick で同じイベントを再投入する。
  private async submit(
    eventId: string,
    event: ManagedInboundEvent,
  ): Promise<void> {
    const state = this.state!;
    try {
      const admitted = await this.controlPlane.submitInbound(event);
      const wasHeld = state.pending.some(
        (entry) => entry.eventId === eventId && entry.held === true,
      );
      // The streak reset and the settle share ONE write: a split would let a
      // crash (or a failed second write) leave disk with pending:[] and the
      // pre-reset streak, so the first transient refusal after a restart
      // would immediately re-hold instead of paying the first-occurrence
      // drop (#17432 R1-2).
      // 拒否連続回数のリセットと確定処理は 1 回の書き込みで行う: 分けると、クラッシュ（または 2 回目の
      // 書き込み失敗）でディスクが pending:[] とリセット前の連続回数の組み合わせになり、再起動後の最初の
      // 一時的な拒否で、初回分の破棄を経ずに即座に再保留してしまう（#17432 R1-2）。
      const previousPending = state.pending;
      const previousRecent = state.recent;
      const previousRefusals = state.instanceRefusals;
      const previousStalled = this.instanceStalled;
      state.pending = state.pending.filter(
        (entry) => entry.eventId !== eventId,
      );
      state.recent = [...state.recent, eventId].slice(-RECENT_LIMIT);
      // The stall logic reads the POST-settle pending: the lift arm must not
      // see the held claim this settle is removing.
      // stall の判定は確定「後」の pending を見る: 解除の分岐が、この確定で取り除こうとしている保留中の
      // claim を見てはならない。
      if (!admitted.replayed && wasHeld) {
        state.instanceRefusals = 0;
        this.instanceStalled = false;
      } else {
        this.liftStallWhenNothingHeld();
      }
      try {
        this.persist();
        this.loggedSettleFailure = false;
      } catch (error) {
        // The admission answer arrived but the settle never reached disk.
        // Roll back everything the settle touched so the next tick re-drives
        // the identical event into the idempotent replayed answer; a
        // half-settled memory state would drop the claim from this process's
        // re-drive while disk still holds it (#17173 R10).
        // 受付の応答は届いたが、確定はディスクに届かなかった。確定で触ったものをすべて元に戻し、次の tick で
        // 同一イベントを再投入して冪等な replayed 応答を得る。中途半端に確定したメモリ状態だと、ディスクには
        // まだ claim があるのに、このプロセスの再投入からは外れてしまう（#17173 R10）。
        state.pending = previousPending;
        state.recent = previousRecent;
        state.instanceRefusals = previousRefusals;
        this.instanceStalled = previousStalled;
        // Latched like the other outage lines: the rollback keeps the claim
        // pending, so every tick re-drives it and an unlatched line would
        // re-log per claim per tick (#17432 R1-1).
        // 他の障害ログと同様にラッチする: ロールバックで claim は pending のままなので、毎 tick 再投入され、
        // ラッチ無しだと tick ごと・claim ごとにログが出てしまう（#17432 R1-1）。
        if (!this.loggedSettleFailure) {
          this.loggedSettleFailure = true;
          this.log(
            `Managed DingTalk could not persist the admission of ${eventId}: ${persistErrorText(error)}; it re-drives on the next tick.`,
          );
        }
        return;
      }
    } catch (error) {
      const status = (error as { status?: unknown }).status;
      const code = (error as { code?: unknown }).code;
      if (this.isRegistrationRefusal(error)) {
        this.registeredGeneration = 0;
        return;
      }
      if (
        typeof status === 'number' &&
        (status === 400 ||
          status === 403 ||
          status === 409 ||
          (status === 404 && INSTANCE_SCOPED_REFUSALS.has(String(code))))
      ) {
        if (INSTANCE_SCOPED_REFUSALS.has(String(code))) {
          state.instanceRefusals = (state.instanceRefusals ?? 0) + 1;
          const entry = state.pending.find((p) => p.eventId === eventId);
          if (
            entry?.held ||
            state.instanceRefusals > INSTANCE_REFUSAL_DROP_LIMIT
          ) {
            if (!entry?.held) {
              state.pending = state.pending.map((p) =>
                p.eventId === eventId ? { ...p, held: true } : p,
              );
              try {
                this.persist();
              } catch (error) {
                // The hold stays armed in memory for this process; a restart
                // before the write lands re-arms it after one refusal, which
                // is the bounded first-occurrence tradeoff, never a loss.
                // 保留はこのプロセスのメモリ上では有効なまま。書き込みが成功する前に再起動すると、1 回の
                // 拒否の後で再び保留される。これは範囲の限られた「初回」のトレードオフであり、損失ではない。
                this.log(
                  `Managed DingTalk could not persist the held claim ${eventId}: ${persistErrorText(error)}; the stall stays armed in memory.`,
                );
              }
            }
            // Log only on the transition: a stalled adapter re-probes the held
            // claim every tick, and re-emitting the line would drown the log.
            // 状態遷移のときだけログを出す: stall したアダプターは毎 tick 保留中の claim を再試行するので、
            // 毎回出すとログが埋もれる。
            if (!this.instanceStalled) {
              this.instanceStalled = true;
              this.log(
                `Managed DingTalk stopped admitting: every message is refused with ${status} ${String(code)}; check the instance's --workspace and --actor flags.`,
              );
            }
            return;
          }
        }
        this.log(
          `Managed DingTalk admission of ${eventId} was refused (${status}); the message is skipped.`,
        );
        state.pending = state.pending.filter((p) => p.eventId !== eventId);
        state.recent = [...state.recent, eventId].slice(-RECENT_LIMIT);
        this.liftStallWhenNothingHeld();
        try {
          this.persist();
        } catch (error) {
          // The drop is already applied in memory; disk keeps the claim, so a
          // restart re-drives it into the same deterministic refusal and drops
          // it again. Never abort the batch over the failed write.
          // 破棄はメモリ上では適用済み。ディスクには claim が残るので、再起動すると同じ決定的な拒否へ再投入され
          // もう一度破棄される。書き込み失敗を理由にバッチ全体を中断することはしない。
          this.log(
            `Managed DingTalk could not persist the refused admission of ${eventId}: ${persistErrorText(error)}; a restart re-drives it into the same refusal.`,
          );
        }
        return;
      }
      // A lost answer or a transient refusal: the claim, with its persisted
      // event, stays in pending so the next tick re-drives the identical
      // event, never a rebuilt one.
      // 応答の喪失または一時的な拒否: claim は永続化されたイベントと共に pending に残り、次の tick で
      // 作り直したものではない同一のイベントを再投入する。
    }
  }

  /**
   * The stall exists to be lifted by the held claim's probe: when the last
   * held claim leaves without proving the binding — dropped on a per-message
   * verdict or settled by a replayed answer — no probe remains, and a flag
   * kept armed would gate every later tick. The refusal streak is NOT reset
   * here: only the held claim's fresh admission proves the binding, so the
   * next instance-scoped refusal re-holds without a new first-occurrence drop.
   *
   * 日本語
   * stall は、保留中の claim の試行（probe）によって解除されるために存在する。最後の保留中 claim が
   * 紐付けを証明しないまま去った場合 — メッセージ単位の判定で破棄された、または replayed 応答で確定した
   * 場合 — 試行するものが残らず、フラグを立てたままだと以後のすべての tick を止めてしまう。拒否の
   * 連続回数はここではリセットしない: 紐付けを証明するのは保留中 claim の新規受理だけなので、次の
   * インスタンス単位の拒否では、初回分の破棄を新たに経ずに再保留する。
   */
  private liftStallWhenNothingHeld(): void {
    if (
      this.instanceStalled &&
      !this.state!.pending.some((entry) => entry.held === true)
    ) {
      this.instanceStalled = false;
      this.log(
        'Managed DingTalk admission resumed; no claim remains held, and the refusal streak still stands for the next instance-scoped refusal.',
      );
    }
  }

  private async resubmitPending(): Promise<void> {
    const state = this.state;
    if (!state) return;
    // Probe held claims first: the stall lifts only on a held claim's fresh
    // admission, and push order lets an earlier claim whose answer never
    // comes shadow the one probe per tick — wedging admission across
    // restarts. The sort is stable: unheld claims keep their push order.
    // 保留中の claim を先に試す: stall は保留中 claim の新規受理でしか解除されず、積んだ順のままだと、
    // 応答が返ってこない先頭の claim が 1 tick に 1 回の試行の機会を奪い、再起動をまたいで受付が
    // 詰まってしまう。ソートは安定（stable）なので、保留でない claim は積んだ順を保つ。
    const ordered = [...state.pending].sort(
      (a, b) => Number(b.held === true) - Number(a.held === true),
    );
    for (const entry of ordered) {
      if (!this.running) return;
      if (!this.senderAllowed(entry.event.senderId)) {
        // The policy moved on since the claim: the persisted event drops
        // visibly rather than drive a Session the current policy forbids.
        // claim の後でポリシーが変わった: 現在のポリシーが禁じるセッションを動かすのではなく、
        // 永続化済みのイベントを目に見える形で破棄する。
        this.log(
          `Managed DingTalk event ${entry.eventId} is refused by the current sender policy; its claim drops.`,
        );
        state.pending = state.pending.filter(
          (p) => p.eventId !== entry.eventId,
        );
        this.liftStallWhenNothingHeld();
        try {
          this.persist();
        } catch (error) {
          // Same shape as the refusal drop: memory applied, disk keeps the
          // claim, a restart re-drives it into the same policy refusal.
          // 拒否による破棄と同じ形: メモリには適用済み、ディスクには claim が残り、再起動すると
          // 同じポリシー拒否へ再投入される。
          this.log(
            `Managed DingTalk could not persist the policy drop of ${entry.eventId}: ${persistErrorText(error)}; a restart re-drives it into the same refusal.`,
          );
        }
        continue;
      }
      await this.submit(entry.eventId, entry.event);
      if (this.registeredGeneration === 0 || this.instanceStalled) return;
    }
  }

  // 【補足】「このインスタンスの登録が無い／切断済み」を表すエラーか。true なら再登録が必要。
  private isRegistrationRefusal(error: unknown): boolean {
    const status = (error as { status?: unknown }).status;
    const code = (error as { code?: unknown }).code;
    return (
      (status === 404 && String(code) === CHANNEL_NOT_FOUND) ||
      (status === 409 &&
        (code === 'channel_generation_unregistered' ||
          code === 'channel_disconnected'))
    );
  }

  // 【補足】現在の世代で未登録ならコントロールプレーンに登録する（プラットフォーム・アカウント・世代・ポリシー）。
  // 失敗時は registeredGeneration=0 にして例外を伝える（onMessage は未登録中のフレームを ACK しない）。
  private async ensureRegistered(state: ManagedDingtalkState): Promise<void> {
    if (this.registeredGeneration === state.generation) return;
    try {
      await this.controlPlane.register({
        platform: 'dingtalk',
        accountId: this.settings.clientId,
        accountGeneration: state.generation,
        policy: this.policy,
      });
      this.registeredGeneration = state.generation;
    } catch (error) {
      this.registeredGeneration = 0;
      throw error;
    }
  }

  private async pullOutbox(): Promise<void> {
    // Guard before the claim, not in the per-delivery loop: the claim itself
    // moves up to CLAIM_BATCH deliveries to sending server-side, so a stop that
    // lands mid-tick must not claim a batch it would then abandon to settle
    // unknown. The email reference guards the phase the same way.
    // 配信ごとのループ内ではなく、claim の前で確認する: claim 自体がサーバー側で最大 CLAIM_BATCH 件の
    // 配信を sending 状態へ移すので、tick の途中で停止したときに、放置して unknown で確定させることに
    // なるバッチを引き取ってはならない。email のリファレンス実装も同じようにこの段階を守っている。
    if (!this.running || !this.state) return;
    let claimed: ManagedClaimedDelivery[];
    try {
      claimed = await this.controlPlane.claimDeliveries(CLAIM_BATCH);
    } catch (error) {
      if (this.isRegistrationRefusal(error)) {
        this.registeredGeneration = 0;
        return;
      }
      throw error;
    }
    for (const delivery of claimed) {
      if (!this.running) return;
      await this.send(delivery);
    }
  }

  /**
   * The single own-key read of the webhook cache, shared by the admission
   * gate and the send path so the two cannot drift (#17173 round 5).
   * Own-key membership, not truthiness: a conversationId naming an
   * Object.prototype member ('constructor', 'toString', ...) must not
   * resolve the inherited value on an empty cache (#17173 R2-2). Cached
   * values are non-empty by the state validator, so undefined ⇔ absent.
   *
   * 日本語
   * Webhook キャッシュを自身のキー（own key）で読む唯一の箇所。受付の関門と送信経路で共有し、
   * 両者の挙動がずれないようにする（#17173 round 5）。真偽値ではなく自身のキーを持つかで判定する:
   * conversationId が Object.prototype のメンバー名（'constructor'、'toString' など）だったとき、
   * 空のキャッシュでも継承された値を返してはならない（#17173 R2-2）。キャッシュ値は状態検証により
   * 空でないことが保証されるので、undefined ⇔ 存在しない、である。
   */
  private cachedWebhook(conversationId: string): string | undefined {
    const webhooks = this.state!.webhooks;
    return Object.hasOwn(webhooks, conversationId)
      ? webhooks[conversationId]
      : undefined;
  }

  /**
   * Record a conversation's webhook as the most recently seen. Reinsert at the
   * end so the overflow evicts the least-recently-seen key, not the
   * first-inserted one (#17173 R1-20). defineProperty writes an own key even
   * for '__proto__', which a plain assignment would silently discard through
   * the inherited setter (#17173 R3-5).
   *
   * 日本語
   * 会話の Webhook を「最も最近見たもの」として記録する。末尾に入れ直すことで、上限超過時には最初に
   * 挿入されたキーではなく最も長く見ていないキーが追い出される（#17173 R1-20）。defineProperty は
   * '__proto__' に対しても自身のキーとして書き込む。通常の代入だと継承された setter に吸い込まれて
   * 黙って捨てられてしまう（#17173 R3-5）。
   * 【補足】JavaScript のオブジェクトは（整数風でない）キーを挿入順に保持するため、これで簡易的な LRU になる。
   */
  private touchWebhook(conversationId: string, value: string): void {
    const state = this.state!;
    delete state.webhooks[conversationId];
    Object.defineProperty(state.webhooks, conversationId, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const keys = Object.keys(state.webhooks);
    if (keys.length > WEBHOOK_LIMIT) delete state.webhooks[keys[0]!];
    this.persist();
  }

  /**
   * Decide the surface for one segment (H5e). Card mode engages only when the
   * adapter declares cards, a template is configured and the deps provide the
   * card send. The first segment creates the card; later segments edit it with
   * the accumulated body. An overflow — or a missing progress entry for a
   * non-first segment, which is what makes eviction safe — falls back to text
   * rather than re-creating a card the provider may already hold.
   *
   * 日本語
   * 1 つのセグメントの送信面を決める（H5e）。カードモードになるのは、アダプターがカード対応を宣言し、
   * テンプレートが設定され、deps がカード送信を提供している場合だけ。最初のセグメントがカードを作成し、
   * 以降のセグメントは累積本文でカードを編集する。上限超過 — あるいは 2 番目以降のセグメントなのに
   * 進捗エントリが無い場合（これが追い出しを安全にしている）— は、プロバイダーが既に持っているかもしれない
   * カードを作り直すのではなくテキストにフォールバックする。
   * 【補足】ordinal 0 で進捗がある＝再起動後の再送なので create: false（既存カードの編集）になる。
   */
  private cardDecision(
    deliveryId: string,
    segment: { ordinal: number; text: string },
  ): CardDecision {
    if (
      !this.capabilities.cards ||
      !this.cardTemplateId ||
      !this.deps.sendCardSegment
    ) {
      return { render: 'text' };
    }
    const progress = this.cardProgress(deliveryId);
    if (progress?.mode === 'text') return { render: 'text' };
    if (segment.ordinal === 0) {
      if (segment.text.length > MANAGED_CARD_CONTENT_LIMIT) {
        return { render: 'text', fallback: progress };
      }
      return {
        render: 'card',
        outTrackId: managedCardOutTrackId(deliveryId),
        body: segment.text,
        create: !progress,
      };
    }
    if (progress?.mode === 'card') {
      const body = progress.body + segment.text;
      if (body.length > MANAGED_CARD_CONTENT_LIMIT) {
        return { render: 'text', fallback: progress };
      }
      return {
        render: 'card',
        outTrackId: progress.outTrackId,
        body,
        create: false,
      };
    }
    return { render: 'text' };
  }

  /** Own-key read of one delivery's card progress, never an inherited member. （1 件の配信のカード進捗を自身のキーで読む。継承メンバーは決して返さない） */
  private cardProgress(
    deliveryId: string,
  ): ManagedDingtalkCardProgress | undefined {
    const cards = this.state!.cards;
    return cards && Object.hasOwn(cards, deliveryId)
      ? cards[deliveryId]
      : undefined;
  }

  /**
   * Record a delivery's card progress as most-recently-touched, evicting the
   * least-recently-touched entry over the bound (the touchWebhook discipline:
   * delete, redefine as an own enumerable key, evict the first key). An evicted
   * in-flight delivery is safe — cardDecision reads its absence as text.
   *
   * 日本語
   * 配信のカード進捗を「最も最近触ったもの」として記録し、上限を超えたら最も長く触っていない
   * エントリを追い出す（touchWebhook と同じ方式: 削除し、自身の列挙可能なキーとして定義し直し、
   * 先頭のキーを追い出す）。配信中のものが追い出されても安全 — cardDecision はその不在をテキストと解釈する。
   */
  private touchCardProgress(
    deliveryId: string,
    progress: ManagedDingtalkCardProgress,
  ): void {
    const state = this.state!;
    const cards = state.cards ?? {};
    delete cards[deliveryId];
    Object.defineProperty(cards, deliveryId, {
      value: progress,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const keys = Object.keys(cards);
    if (keys.length > MANAGED_CARD_PROGRESS_LIMIT) delete cards[keys[0]!];
    state.cards = cards;
  }

  // 【補足】終了した配信のカード進捗を削除する。空になったら cards プロパティ自体を消す。
  private pruneCardProgress(deliveryId: string): void {
    const cards = this.state!.cards;
    if (cards && Object.hasOwn(cards, deliveryId)) {
      delete cards[deliveryId];
      if (Object.keys(cards).length === 0) this.state!.cards = undefined;
    }
  }

  // 【補足】引き取った 1 件の配信を送る。各セグメントについて:
  // 1. 送信面（カード／テキスト）を決め、送信台帳に receipt 無しのエントリを追加して永続化（二重送信の防止線）。
  // 2. 実際に送信し、結果を accepted / rejected（確定的拒否）/ unknown（不明）に分類。
  // 3. 結果を台帳に書いて永続化 → コントロールプレーンへ receipt を報告 → 台帳から削除して永続化。
  // accepted 以外になったら残りのセグメントは送らない（順序を守るため）。
  // 返信先（Webhook）が無い、または送信者がもう許可されていない場合は、配信全体を rejected として報告する。
  private async send(delivery: ManagedClaimedDelivery): Promise<void> {
    const state = this.state!;
    const context =
      delivery.replyContext as Partial<DingtalkReplyContext> | null;
    const conversationId = context?.conversationId;
    const webhook =
      (conversationId ? this.cachedWebhook(conversationId) : undefined) ??
      context?.sessionWebhook;
    if (
      !conversationId ||
      !webhook ||
      !this.senderAllowed(context?.senderId ?? '')
    ) {
      // The delivery is rejected terminally; drop any card body it retained
      // from earlier segments (deferred round-3). Persist best-effort so the
      // prune is durable even though the rejection receipt may stay unreported.
      // 配信は確定的に拒否される。以前のセグメントから保持しているカード本文があれば破棄する（deferred round-3）。
      // 拒否の receipt が報告されないままになっても削除が永続化されるよう、ベストエフォートで永続化する。
      this.pruneCardProgress(delivery.deliveryId);
      try {
        this.persist();
      } catch (error) {
        this.log(
          `Managed DingTalk could not persist the card prune for ${delivery.deliveryId}: ${persistErrorText(error)}.`,
        );
      }
      // One delivery's unreportable rejection receipt must never abort the
      // claimed batch: the deliveries behind it were already moved to sending
      // server-side and would settle unknown (lost) if the tick escaped here.
      // The rejection itself stays unreported — the control plane's lease
      // reconciliation settles that one delivery — while the rest of the batch
      // still sends.
      // 1 件の配信の拒否 receipt を報告できなくても、引き取ったバッチ全体を中断してはならない: 後ろの配信は
      // 既にサーバー側で sending に移されており、ここで tick を抜けると unknown（喪失）で確定してしまう。
      // 拒否自体は未報告のまま — その 1 件はコントロールプレーンのリース（lease）照合が確定させる — とし、
      // バッチの残りは送信を続ける。
      try {
        await this.controlPlane.receipt(delivery.deliveryId, {
          outcome: 'rejected',
        });
      } catch (error) {
        if (this.isRegistrationRefusal(error)) {
          this.registeredGeneration = 0;
          return;
        }
        this.log(
          `Managed DingTalk rejection receipt for ${delivery.deliveryId} could not be reported (${String(error)}); the rest of the batch still sends.`,
        );
      }
      return;
    }
    for (const segment of delivery.segments) {
      if (!this.running) return;
      const card = this.cardDecision(delivery.deliveryId, segment);
      // A card segment's provider handle is the card's outTrackId — the durable
      // key that resolves it for editing — shared by every segment rendered
      // into the same card. A text segment keeps a local id, as before.
      // カードのセグメントのプロバイダー側ハンドルはカードの outTrackId — 編集時にカードを特定する
      // 永続キー — で、同じカードに描画されるすべてのセグメントで共有される。テキストのセグメントは
      // 従来どおりローカルな ID を使う。
      const messageId = card.render === 'card' ? card.outTrackId : randomUUID();
      const previousOutbound = state.outbound;
      // touchCardProgress mutates the live map in place, so the rollback
      // snapshot must be a copy — a bare reference would already carry the
      // new entry when the persist fails.
      // touchCardProgress は現在のマップをその場で書き換えるので、ロールバック用のスナップショットは
      // コピーでなければならない — 単なる参照だと、永続化に失敗した時点で既に新しいエントリを含んでしまう。
      // 【補足】`state.cards && { ...state.cards }` は cards が undefined なら undefined、あれば浅いコピー。
      const previousCards = state.cards && { ...state.cards };
      state.outbound = [
        ...state.outbound,
        {
          deliveryId: delivery.deliveryId,
          ordinal: segment.ordinal,
          messageId,
        },
      ].slice(-MANAGED_OUTBOUND_LIMIT);
      if (card.render === 'card') {
        this.touchCardProgress(delivery.deliveryId, {
          outTrackId: card.outTrackId,
          body: card.body,
          mode: 'card',
        });
      } else if (card.fallback) {
        // The overflow switch is persisted so the whole tail stays text after
        // the first segment that no longer fits, in order, across a restart.
        // The accumulated body is never read again once mode is text, so drop
        // it rather than re-serialising up to 20 000 dead units on every later
        // persist (R3-1). The validator still requires a string body.
        // 上限超過による切り替えを永続化し、もう収まらなくなった最初のセグメント以降は、再起動を
        // またいでも順序どおりすべてテキストにする。mode が text になったら累積本文は二度と読まれないので、
        // 以後の永続化のたびに最大 20 000 単位の不要データを直列化し直さないよう破棄する（R3-1）。
        // 検証処理は依然として body が文字列であることを要求する（だから空文字にする）。
        this.touchCardProgress(delivery.deliveryId, {
          ...card.fallback,
          body: '',
          mode: 'text',
        });
      }
      try {
        this.persist();
      } catch (error) {
        // The ledger entry is the double-send guard: without it on disk, a
        // crash after the send would re-send on restart. Roll back both the
        // outbound entry and the card progress and abandon this delivery
        // before the side effect; the lease reconciler settles it unknown
        // (#17173 R10).
        // 台帳エントリは二重送信を防ぐ防止線である: これがディスクに無いと、送信後にクラッシュした場合に
        // 再起動で再送してしまう。送信エントリとカード進捗の両方をロールバックし、副作用の前にこの配信を
        // 放棄する。リース照合がそれを unknown として確定させる（#17173 R10）。
        state.outbound = previousOutbound;
        state.cards = previousCards;
        this.log(
          `Managed DingTalk could not persist the outbound ledger for ${delivery.deliveryId}: ${persistErrorText(error)}; the send is abandoned and the lease reconciler settles it.`,
        );
        return;
      }
      let outcome: ManagedReceipt;
      try {
        if (card.render === 'card') {
          await this.deps.sendCardSegment!({
            outTrackId: card.outTrackId,
            templateId: this.cardTemplateId!,
            target: { chatId: context!.senderId!, isGroup: false },
            body: card.body,
            create: card.create,
          });
        } else {
          await this.deps.sendWebhook(webhook, segment.text);
        }
        outcome = {
          outcome: 'accepted',
          ordinal: segment.ordinal,
          providerMessageId: messageId,
          acceptedAt: (this.deps.now ?? Date.now)(),
        };
      } catch (error) {
        const definitive = (error as DingtalkWebhookFailure).definitive;
        // A definitively refused webhook (expired/invalid) is dead: evict it
        // so the admission gate stops admitting frames that can only be
        // answered into a dead target — the next frame must re-commit a fresh
        // webhook. Only evict the entry this send actually used; a fresher
        // webhook committed mid-send stays (#17173 round 5). The receipt
        // persist below carries the eviction to disk. A card refusal is the
        // card API's verdict, not the webhook's, so it never evicts the webhook.
        // 確定的に拒否された Webhook（期限切れ／無効）は死んでいる: 追い出して、死んだ宛先にしか返信
        // できないフレームを受付の関門が受け付け続けないようにする — 次のフレームで新しい Webhook を
        // コミットさせる。追い出すのはこの送信で実際に使ったエントリだけ。送信中にコミットされたより新しい
        // Webhook は残す（#17173 round 5）。下の receipt の永続化が追い出しをディスクへ反映する。カードの
        // 拒否はカード API の判定であって Webhook のものではないので、Webhook を追い出すことはない。
        if (
          card.render === 'text' &&
          definitive &&
          conversationId &&
          this.cachedWebhook(conversationId) === webhook
        ) {
          delete state.webhooks[conversationId];
          // The eviction is load-bearing for admission; make it visible.
          // Only the conversation id is logged — the webhook is a bearer
          // capability and the provider errmsg is not trusted text.
          // 追い出しは受付の挙動を左右するので、目に見えるようにする。ログに出すのは会話 ID だけ —
          // Webhook は持っているだけで使える権限であり、プロバイダーの errmsg は信頼できないテキストである。
          this.log(
            `Managed DingTalk evicted the cached webhook for conversation ${conversationId} after a definitive send refusal; the next frame must commit a fresh webhook.`,
          );
        }
        if (card.render === 'card' && definitive) {
          // A definitive card refusal settles the delivery rejected; make it
          // diagnosable. Log the fact, not the provider errmsg (untrusted text).
          // カードの確定的拒否は配信を rejected で確定させる。診断できるようにする。プロバイダーの errmsg
          // （信頼できないテキスト）ではなく、事実だけをログに出す。
          this.log(
            `Managed DingTalk card send for ${delivery.deliveryId} was definitively refused; the delivery is rejected.`,
          );
        }
        outcome = definitive ? { outcome: 'rejected' } : { outcome: 'unknown' };
      }
      if (outcome.outcome !== 'accepted') {
        // The delivery is terminal server-side once this receipt lands; no
        // later segment renders into its card. Drop the progress so the map
        // does not retain a dead delivery's body. The receipt persist below
        // carries the prune to disk.
        // この receipt が届けば配信はサーバー側で終了状態になり、以降のセグメントがそのカードに描画される
        // ことはない。死んだ配信の本文をマップに残さないよう進捗を破棄する。下の receipt の永続化が
        // 削除をディスクへ反映する。
        this.pruneCardProgress(delivery.deliveryId);
      }
      const entry = state.outbound.find(
        (candidate) =>
          candidate.deliveryId === delivery.deliveryId &&
          candidate.ordinal === segment.ordinal,
      );
      if (entry) entry.receipt = outcome;
      try {
        this.persist();
      } catch (error) {
        // The send already happened: report the outcome to the control plane
        // even if the local write failed — the server-side settle is the
        // durable record, and the orphan re-drive replays the in-memory
        // receipt until the local write lands (#17173 R10).
        // 送信は既に行われた: ローカルの書き込みに失敗しても結果はコントロールプレーンへ報告する —
        // サーバー側の確定こそが永続的な記録であり、ローカルの書き込みが成功するまでは孤立エントリの
        // 再処理がメモリ上の receipt を再報告する（#17173 R10）。
        this.log(
          `Managed DingTalk could not persist the receipt for ${delivery.deliveryId}: ${persistErrorText(error)}; it is still reported and re-driven locally.`,
        );
      }
      let settled: unknown;
      try {
        settled = await this.controlPlane.receipt(delivery.deliveryId, outcome);
      } catch (error) {
        // One delivery's unreportable receipt never aborts the claimed
        // batch: the entry stays outbound with the outcome persisted, so
        // every later tick re-drives exactly this receipt — never the
        // webhook send. Its remaining segments wait behind the settled
        // one, the same ordering the !accepted arm already owns.
        // 1 件の配信の receipt を報告できなくても、引き取ったバッチを中断しない: エントリは結果を永続化した
        // まま outbound に残るので、以降の tick はこの receipt だけを再報告する — Webhook 送信をやり直す
        // ことはない。残りのセグメントは確定済みのものの後ろで待つ。これは !accepted の分岐が既に持っている
        // 順序付けと同じである。
        this.log(
          `Managed DingTalk receipt for ${delivery.deliveryId} could not be reported (${String(error)}); it re-drives on the next tick.`,
        );
        return;
      }
      // A `delivered` receipt proves the whole delivery terminal: drop its card
      // body now rather than retaining it on disk until 64 newer card deliveries
      // evict it (R1-4). The removal persist below carries the prune to disk.
      // `delivered` の receipt は配信全体が終了状態であることを証明する: 64 件の新しいカード配信に追い出される
      // までディスクに残すのではなく、今カード本文を破棄する（R1-4）。下の削除の永続化が反映する。
      if (
        outcome.outcome === 'accepted' &&
        settledDeliveryState(settled) === 'delivered'
      ) {
        this.pruneCardProgress(delivery.deliveryId);
      }
      state.outbound = state.outbound.filter(
        (candidate) =>
          !(
            candidate.deliveryId === delivery.deliveryId &&
            candidate.ordinal === segment.ordinal
          ),
      );
      try {
        this.persist();
      } catch (error) {
        // The receipt is already reported; disk keeps the entry, so the next
        // tick's orphan re-drive replays the receipt and removes it again.
        // receipt は報告済み。ディスクにはエントリが残るので、次の tick の孤立エントリ再処理が receipt を
        // 再報告して、もう一度削除する。
        this.log(
          `Managed DingTalk could not persist the settled segment of ${delivery.deliveryId}: ${persistErrorText(error)}; the orphan re-drive removes it on the next tick.`,
        );
      }
      if (outcome.outcome !== 'accepted') return;
    }
  }

  // 【補足】送信台帳に残っている「孤立」エントリ（前回の receipt 報告が失敗した、または送信途中で
  // プロセスが落ちた）を報告し直して片付ける。connect() 直後と毎 tick に呼ばれる。
  private async reportOrphanedOutbound(): Promise<void> {
    const state = this.state;
    if (!state) return;
    for (const entry of [...state.outbound]) {
      if (!this.running) return;
      // A segment whose send produced a persisted receipt replays that
      // receipt — the control plane may already hold it (its answer was
      // lost) and settles idempotently. Only a segment whose send never
      // produced an outcome settles unknown.
      // 送信の結果 receipt が永続化されているセグメントはその receipt を再報告する — コントロールプレーンは
      // 既に受け取っているかもしれない（応答が失われた）が、冪等に確定する。送信が結果を出さなかった
      // セグメントだけが unknown で確定する。
      const replay = entry.receipt ?? { outcome: 'unknown' };
      let settled: unknown;
      let dropped = false;
      try {
        settled = await this.controlPlane.receipt(entry.deliveryId, replay);
      } catch (error) {
        const status = (error as { status?: unknown }).status;
        const code = (error as { code?: unknown }).code;
        // The instance row is gone — keep the entry and reset the
        // generation: the next tick re-registers first, then the re-driven
        // receipt settles or meets the deterministic drop below.
        // インスタンスの行が消えている — エントリは残して世代をリセットする: 次の tick はまず再登録し、
        // 再報告した receipt が確定するか、下の決定的な破棄に当たる。
        if (this.isRegistrationRefusal(error)) {
          this.registeredGeneration = 0;
          this.log(
            `Managed DingTalk receipt for ${entry.deliveryId} was refused as not registered (${String(status)} ${String(code)}); it re-drives after the next tick re-registers.`,
          );
          return;
        }
        // A deterministic refusal never converges on re-drive, and a held
        // entry runs before every outbox pull: it would stall every later
        // delivery. Drop it visibly; the lease reconciler records the
        // delivery unknown.
        // 決定的な拒否は再報告しても決して収束せず、残ったエントリは毎回の outbox 引き取りの前に走るので、
        // 以降のすべての配信を止めてしまう。目に見える形で破棄する。リース照合がその配信を unknown として記録する。
        if (
          !(
            status === 400 ||
            status === 403 ||
            status === 409 ||
            (status === 404 && code === 'delivery_not_found')
          )
        ) {
          throw error;
        }
        this.log(
          `Managed DingTalk receipt for ${entry.deliveryId} was refused (${String(status)}); it is dropped.`,
        );
        dropped = true;
      }
      // A replayed non-accepted receipt (or a delivered one) settles the
      // delivery terminal: drop its card body so a post-restart settle does not
      // retain it on disk (R1-4). A deterministically dropped entry is terminal
      // too even if its replayed receipt was accepted (deferred round-3). The
      // removal persist below carries the prune.
      // 再報告した accepted 以外の receipt（または delivered）は配信を終了状態で確定させる: 再起動後の確定で
      // カード本文がディスクに残らないよう破棄する（R1-4）。決定的に破棄したエントリも、再報告した receipt が
      // accepted だったとしても終了状態である（deferred round-3）。下の削除の永続化が反映する。
      if (
        dropped ||
        replay.outcome !== 'accepted' ||
        settledDeliveryState(settled) === 'delivered'
      ) {
        this.pruneCardProgress(entry.deliveryId);
      }
      state.outbound = state.outbound.filter(
        (candidate) => candidate !== entry,
      );
      try {
        this.persist();
      } catch (error) {
        // Disk keeps the entry; the next tick replays the same idempotent
        // receipt and retries the removal. Never abort the remaining orphans.
        // ディスクにはエントリが残る。次の tick が同じ冪等な receipt を再報告して削除を再試行する。
        // 残りの孤立エントリの処理を中断することはない。
        this.log(
          `Managed DingTalk could not persist the orphan removal of ${entry.deliveryId}: ${persistErrorText(error)}; it re-drives on the next tick.`,
        );
      }
    }
  }

  private persist(): void {
    // Once the lock is compromised the state file belongs to another process;
    // never rewrite it, even from an in-flight tick's post-await persist.
    // ロックが侵害されたら状態ファイルは別プロセスのもの。実行中の tick が await 後に行う永続化であっても、
    // 決して書き換えない。
    if (this.ownershipLost) return;
    if (this.state) this.store.save(this.state);
  }

  // 【補足】停止: ループを止め、待機中の delay を abort し、Stream を切断する。ロック解放は release() で別途行う。
  private stop(): void {
    this.running = false;
    this.abort?.abort();
    try {
      this.stream?.disconnect();
    } catch {
      // The stream may already be closed; stopping is best-effort.
      // ストリームは既に閉じているかもしれない。停止はベストエフォートで行う。
    }
  }

  private async release(): Promise<void> {
    const releaseLock = this.releaseLock;
    this.releaseLock = undefined;
    if (releaseLock) await releaseLock().catch(() => undefined);
  }
}

// 【補足】空白でない文字列なら trim して返し、それ以外は undefined にする小さなヘルパー。
function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

// The store rethrows a fixed sentence shared with the email channel; the fs
// error rides on `cause`. Log the cause so ENOSPC, EACCES and a read-only
// mount stay distinguishable (#17432 R1-3).
// ストアは email チャネルと共有する固定文言で例外を投げ直し、fs のエラーは `cause` に乗せている。
// ENOSPC、EACCES、読み取り専用マウントを区別できるよう cause をログに出す（#17432 R1-3）。
function persistErrorText(error: unknown): string {
  return String((error as Error).cause ?? error);
}

// 【補足】テキストメッセージ（msgtype 'text'）の text.content を取り出す。画像・リッチテキスト等は
// undefined（managed 経路ではテキストのみ扱う）。
function extractText(parsed: Record<string, unknown>): string | undefined {
  const msgtype = str(parsed['msgtype']);
  if (msgtype && msgtype !== 'text') return undefined;
  const text = parsed['text'];
  if (text && typeof text === 'object') {
    const content = (text as Record<string, unknown>)['content'];
    if (typeof content === 'string' && content.trim()) return content.trim();
  }
  return undefined;
}
