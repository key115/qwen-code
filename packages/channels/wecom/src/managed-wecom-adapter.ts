/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マネージド（managed）経路の WeCom アダプター ManagedWecomAdapter 本体。
// 従来チャネル（WeComAdapter.ts の WeComChannel）と違い、このアダプターはモデルを直接動かさない。
// - 受信: SDK の WebSocket で届いたボットメッセージを状態ファイルに記録（claim）してから、
//   コントロールプレーン（ManagedChannelControlPlane）に「プラットフォームイベント」として投入する
// - 送信: コントロールプレーンの送信箱（outbox）から返信を引き取り（claim）、WeCom に送り、
//   結果を受領（receipt: sent / failed / unknown）として報告する
// - 副作用の前に必ず永続化するので、再起動しても入力・送信が二重にならない
// 生成元: packages/cli/src/commands/channel/managed-wecom.ts（`qwen channel managed-wecom <name>`）。
// 依存: managed-wecom-deps.ts（本番用 SDK/ロック）、managed-state.ts（状態ファイル）、
// packages/channels/base/src/managed-channel.ts（共通の型と関数）。
// 構造は DingTalk 版 packages/channels/dingtalk/src/managed-dingtalk-adapter.ts とほぼ同じ。
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  fitInboundText,
  MANAGED_OUTBOUND_LIMIT,
  resolvePrivatePolicy,
} from '@qwen-code/channel-base';
import type {
  ManagedChannelPolicy,
  ManagedInboundEvent,
  ManagedClaimedDelivery,
  ManagedChannelControlPlane,
} from '@qwen-code/channel-base';
import {
  MANAGED_WECOM_PENDING_LIMIT,
  ManagedWecomStateStore,
  RECENT_LIMIT,
} from './managed-state.js';
import type { ManagedWecomState, ManagedReceipt } from './managed-state.js';

export type { ManagedReceipt } from './managed-state.js';

// The managed WeCom adapter, mirroring the DingTalk reference discipline: it
// never drives a model — an inbound bot message becomes one platform event
// the control plane admits (route binding + input + wake in the Session
// journal), and a reply comes back through the receipted outbox the adapter
// pulls. Every claim persists before its side effect, so a restart replays
// the same event or reports the same segment as unknown — never a second
// input, never a second send. Two provider mechanics diverge from DingTalk:
// the SDK pushes each message once with no ack and no redelivery (a frame
// that cannot be durably staged is lost and logged as lost), and a reply
// travels over the live authenticated WebSocket keyed only by chatid (no
// session webhook to cache, snapshot or evict). See
// docs/design/2026-11-16-managed-channel-wecom-adapter.md.
//
// 日本語
// マネージド WeCom アダプター。DingTalk の参照実装と同じ方針に従う: モデルは一切動かさない —
// 受信したボットメッセージは、コントロールプレーンが受け付ける 1 つのプラットフォームイベント
// （Session ジャーナルへのルート紐付け + 入力 + 起動）になり、返信はアダプターが引き取る
// 受領付きの送信箱（outbox）を通って戻ってくる。すべての claim は副作用の前に永続化されるので、
// 再起動しても同じイベントを再実行するか同じセグメントを unknown と報告するだけで、
// 入力が二重になることも送信が二重になることもない。DingTalk とはプロバイダーの仕組みが 2 点異なる:
// SDK は各メッセージを ACK 無し・再配信無しで 1 回だけ届ける（永続的に受付できなかったフレームは
// 失われ、失われたとログに残る）。また返信は認証済みの常時接続 WebSocket 上で chatid だけを
// キーに送られる（キャッシュ・スナップショット・追い出しの対象となるセッション Webhook が無い）。
// docs/design/2026-11-16-managed-channel-wecom-adapter.md を参照。

/** What a reply needs, committed with the input and echoed by the outbox. （返信に必要な情報。入力と一緒に確定され、送信箱からそのまま返される） */
export interface WecomReplyContext {
  chatId: string;
  senderId: string;
  botId: string;
}

// 【補足】検証・正規化済みのチャネル設定（wecomSettings() が生成）。pollInterval は送信箱を
// ポーリングする間隔（ミリ秒）。
export interface WecomSettings {
  botId: string;
  secret: string;
  wsUrl?: string;
  pollInterval: number;
  /**
   * True when a configured pollInterval was rejected and the default used.
   * Reported by wecomSettings itself so the constructor's diagnostic never
   * re-derives the clamp decision.
   *
   * 日本語
   * 設定された pollInterval が拒否され、既定値が使われたときに true。wecomSettings 自身が報告するので、
   * コンストラクタの診断メッセージが範囲補正の判断を独自に再計算することは無い。
   */
  pollIntervalRewritten?: boolean;
}

/** A connected stream the adapter reads bot messages from. （アダプターがボットメッセージを読み取る接続済みストリーム） */
export interface ManagedWecomStreamClient {
  connect(): Promise<void>;
  disconnect(): void;
}

// 【補足】アダプターが外部とやり取りするための依存一式（本番は managed-wecom-deps.ts、テストはモック）。
// - createStreamClient: 受信ストリームの生成（受信時 onMessage、回復不能な停止時 onStopped を呼ぶ）
// - sendMessage: chatId 宛てにテキストを送る
// - lock: 状態ディレクトリの排他ロックを取り、解除関数を返す
// - now / log: 時刻取得とログ出力（テストで差し替え可能にするための注入点）
export interface ManagedWecomAdapterDeps {
  readonly createStreamClient: (
    settings: WecomSettings,
    onMessage: (messageId: string, data: string) => void,
    onStopped: (reason: string) => void,
  ) => ManagedWecomStreamClient;
  readonly sendMessage: (chatId: string, text: string) => Promise<void>;
  /**
   * Whether the live socket can currently send. The claim phase consults it so
   * a transient disconnect (reconnect backoff) pauses delivery claims instead
   * of claiming batches it can only settle unknown — the control plane only
   * claims planned/partial deliveries, so each outage poll would otherwise take
   * another batch out of automatic delivery.
   *
   * 日本語
   * 稼働中のソケットが今送信できるかどうか。引き受け（claim）段階がこれを参照するので、一時的な切断
   * （再接続のバックオフ中）では、unknown でしか決着できないバッチを引き受ける代わりに配信の引き受けを
   * 一時停止する — コントロールプレーンは planned/partial の配信しか引き受けないので、そうしないと
   * 障害中のポーリングのたびに別のバッチが自動配信から外れてしまう。
   */
  readonly isConnected: () => boolean;
  readonly lock: (
    directory: string,
    onCompromised: () => void,
  ) => Promise<() => Promise<void>>;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

export interface ManagedWecomAdapterOptions {
  readonly name: string;
  readonly cwd: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly controlPlane: ManagedChannelControlPlane;
  readonly deps: ManagedWecomAdapterDeps;
  /** Off, the caller drives `tick()` itself (tests); on by default. （false なら呼び出し側が `tick()` を自分で回す（テスト用）。既定は true） */
  readonly pollLoop?: boolean;
}

// 【補足】1 回のポーリングで送信箱から引き受ける配信の最大数と、ポーリング間隔の既定値（2 秒）。
const CLAIM_BATCH = 16;
const DEFAULT_POLL_INTERVAL = 2_000;
// Shared by the clamp and the operator-facing diagnostic so a bound change
// cannot leave the message stating a range the code no longer enforces.
// 範囲補正と運用者向け診断メッセージで共有する。境界を変えても、メッセージがコードの
// もう守っていない範囲を述べたまま残ることが無いようにするため。
// 【補足】最大値 2_147_483_647 は setTimeout が扱える 32 ビット符号付き整数の上限。
const MIN_POLL_INTERVAL = 250;
const MAX_POLL_INTERVAL = 2_147_483_647;
// 【補足】コントロールプレーンの拒否理由のうち「このインスタンス（ワークスペース・アクター）固有」の
// もの。これらはメッセージ自体の問題ではないので、受信を捨てずに held（保留）として残す。
// INSTANCE_REFUSAL_DROP_LIMIT はその判断に使う回数のしきい値、CHANNEL_NOT_FOUND は
// チャネル登録が消えたことを示す拒否理由（再登録のきっかけ）。
const INSTANCE_SCOPED_REFUSALS = new Set([
  'workspace_not_found',
  'workspace_forbidden',
  'actor_scope_mismatch',
  'workspace_unavailable',
]);
const INSTANCE_REFUSAL_DROP_LIMIT = 1;
const CHANNEL_NOT_FOUND = 'channel_not_found';

// 【補足】生の設定オブジェクトを検証して WecomSettings を作る。botId/secret は必須、
// wsUrl は任意だが指定するなら wss://、pollInterval は範囲外なら既定値に置き換えて
// pollIntervalRewritten で知らせる。コンストラクタから呼ばれ、index.ts から公開もされる。
export function wecomSettings(
  config: Readonly<Record<string, unknown>>,
): WecomSettings {
  const botId = config['botId'];
  const secret = config['secret'];
  if (!validCredential(botId))
    throw new Error('WeCom channel requires a botId.');
  if (!validCredential(secret))
    throw new Error('WeCom channel requires a secret.');
  const rawWsUrl = config['wsUrl'];
  let wsUrl: string | undefined;
  // A blank or null optional wsUrl is absent, like the Legacy parser and the
  // sibling pollInterval key — not a refusal of the whole channel. A real
  // value still must be a wss:// URL, and a non-string is refused.
  // 空白や null の任意項目 wsUrl は「未指定」として扱う（従来のパーサーや兄弟キー pollInterval と同じ）—
  // チャネル全体を拒否するわけではない。実際の値がある場合は wss:// の URL でなければならず、
  // 文字列以外は拒否する。
  if (rawWsUrl !== undefined && rawWsUrl !== null) {
    if (typeof rawWsUrl !== 'string')
      throw new Error('WeCom channel requires wsUrl to use wss://.');
    const trimmed = rawWsUrl.trim();
    if (trimmed) {
      if (!isSecureWebSocketUrl(trimmed))
        throw new Error('WeCom channel requires wsUrl to use wss://.');
      wsUrl = trimmed;
    }
  }
  const rawInterval = config['pollInterval'];
  const pollInterval = Number(rawInterval ?? DEFAULT_POLL_INTERVAL);
  const intervalAccepted =
    Number.isSafeInteger(pollInterval) &&
    pollInterval >= MIN_POLL_INTERVAL &&
    pollInterval <= MAX_POLL_INTERVAL;
  return {
    botId: (botId as string).trim(),
    secret: (secret as string).trim(),
    // 【補足】条件付きスプレッド。wsUrl があるときだけプロパティを追加し、無いときはキー自体を作らない。
    ...(wsUrl ? { wsUrl } : {}),
    pollInterval: intervalAccepted ? pollInterval : DEFAULT_POLL_INTERVAL,
    pollIntervalRewritten: rawInterval !== undefined && !intervalAccepted,
  };
}

// Mirror the email credential rule: a copy-paste trailing newline or an
// embedded CR/LF/NUL must be rejected, not passed through to the SDK auth
// frame where it surfaces as an auth error pointing at the credential.
// email の認証情報ルールに合わせる: コピー＆ペーストで付いた末尾の改行や、埋め込まれた CR/LF/NUL は
// 拒否する。そのまま SDK の認証フレームに渡すと、認証情報を指す認証エラーとして表面化してしまう。
function validCredential(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !/[\r\n\0]/.test(value);
}

function isSecureWebSocketUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'wss:';
  } catch {
    return false;
  }
}

// 【補足】マネージド WeCom アダプター本体。ライフサイクル:
//   connect() → ロック取得 → 状態読み込み → ストリーム接続 → 登録 → 孤児受領の報告 → ポーリングループ開始
//   runLoop() → 一定間隔で tick()（送信箱の引き受けと送信、保留イベントの再投入など）
//   stop()/disconnect() → ループ停止・ストリーム切断・ロック解放
// 主なフラグ:
// - running: 稼働中か / ownershipLost: ロックを他プロセスに奪われたか（以後、状態を書かない）
// - displaced: サーバーの kick で接続を追い出されたか / instanceStalled: インスタンス単位の拒否で停滞中か
// - logged*: 同じ警告を何度も出さないためのラッチ
export class ManagedWecomAdapter {
  readonly settings: WecomSettings;
  readonly policy: ManagedChannelPolicy;
  private readonly store: ManagedWecomStateStore;
  private readonly controlPlane: ManagedChannelControlPlane;
  private readonly deps: ManagedWecomAdapterDeps;
  private readonly log: (line: string) => void;
  private readonly pollLoop: boolean;
  private state?: ManagedWecomState;
  private stream?: ManagedWecomStreamClient;
  private releaseLock?: () => Promise<void>;
  private running = false;
  private ownershipLost = false;
  private displaced = false;
  private loop?: Promise<void>;
  private abort?: AbortController;
  private registeredGeneration?: number;
  private instanceStalled = false;
  private loggedNoClaimSlot = false;
  private lastDropCause?: string;
  private loggedAcceptFailure = false;
  private loggedRegistrationFailure = false;

  constructor(options: ManagedWecomAdapterOptions) {
    this.settings = wecomSettings(options.config);
    const senderPolicy = resolvePrivatePolicy(options.config);
    if (senderPolicy === 'pairing') {
      // The managed policy shape has no pairing arm; silently coercing it to
      // an empty allowlist would skip every message while reporting running.
      // マネージドのポリシー形式には pairing（ペアリング）の分岐が無い。黙って空の許可リストに
      // 変換すると、稼働中と報告しながらすべてのメッセージを読み飛ばしてしまう。
      throw new Error(
        'The managed WeCom path does not support privatePolicy "pairing"; use allowedUsers, open, or disabled.',
      );
    }
    const allowed = options.config['allowedUsers'];
    // 【補足】コントロールプレーンへ登録する送信者ポリシー。privatePolicy（disabled/open/allowlist）と
    // allowedUsers、dispatchMode（実行中のターンに割り込む steer か、後続に回す followup か）から作る。
    // `(entry): entry is string => ...` は filter に渡す型ガードで、結果の配列型を string[] に絞り込む。
    this.policy = {
      adapter: 'wecom',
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
    this.store = new ManagedWecomStateStore(
      options.name,
      options.cwd,
      this.settings.botId,
      options.controlPlane.destinationKey ?? '',
    );
    this.controlPlane = options.controlPlane;
    this.deps = options.deps;
    this.log =
      options.deps.log ?? ((line) => process.stderr.write(`${line}\n`));
    // The clamp in wecomSettings is silent; say so when it reports a rewrite,
    // or an operator tuning the poll rate sees no effect and no explanation.
    // The decision and the bounds come from the settings clamp itself, never
    // re-derived here.
    // wecomSettings の範囲補正は黙って行われる。書き換えが報告されたらそう伝える。さもないと
    // ポーリング間隔を調整した運用者には効果も説明も見えない。判断と境界値は設定側の補正そのものから
    // 得て、ここで再計算はしない。
    if (this.settings.pollIntervalRewritten) {
      this.log(
        `Managed WeCom pollInterval ${String(options.config['pollInterval'])} is not an integer in [${MIN_POLL_INTERVAL}, ${MAX_POLL_INTERVAL}]; using ${this.settings.pollInterval} ms.`,
      );
    }
    this.pollLoop = options.pollLoop ?? true;
  }

  // 【補足】`get` はゲッター（プロパティのように `adapter.stateFile` で読める。Java の getXxx() に相当）。
  get stateFile(): string {
    return this.store.file;
  }

  get generation(): number | undefined {
    return this.state?.generation;
  }

  async connect(): Promise<void> {
    if (this.running || this.releaseLock)
      throw new Error('Managed WeCom adapter is already connected.');
    try {
      this.releaseLock = await this.deps.lock(this.store.directory, () => {
        // A reaped stale lock means a second owner won the state directory.
        // Stop, and stop persisting: an in-flight tick or the shutdown drain
        // must not rewrite the file the new owner now holds.
        // 古いロックが回収されたということは、別の所有者が状態ディレクトリを獲得したということ。
        // 停止し、永続化もやめる: 実行中の tick や停止時の後処理が、新しい所有者の持つファイルを
        // 書き換えてはならない。
        this.ownershipLost = true;
        this.log(
          'Managed WeCom state ownership was lost to another process; adapter stopped.',
        );
        this.stop();
      });
    } catch {
      throw new Error(
        'WeCom state is owned by another process; managed adapter not started.',
      );
    }
    try {
      this.state = this.store.load() ?? {
        version: 1,
        generation: 1,
        pending: [],
        outbound: [],
        recent: [],
      };
      // 【補足】初回起動なら空の状態で始める（`??` は左辺が null/undefined のときだけ右辺を使う）。
      // 前回 held（保留）のまま終わったイベントがあれば、最初から停滞状態として扱う。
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
      this.displaced = false;
      this.loggedNoClaimSlot = false;
      this.lastDropCause = undefined;
      this.loggedAcceptFailure = false;
      this.loggedRegistrationFailure = false;
      this.registeredGeneration = undefined;
      this.stream = this.deps.createStreamClient(
        this.settings,
        (messageId, data) => this.onMessage(messageId, data),
        (reason) => {
          // A server kick displaced this connection; reconnecting would
          // displace the new owner in turn. Stop instead of reporting a
          // healthy start that is permanently deaf.
          // サーバーの kick がこの接続を追い出した。再接続すれば今度は新しい所有者を追い出してしまう。
          // 永久に何も受信できないのに正常起動と報告する代わりに、停止する。
          this.log(`Managed WeCom stream stopped: ${reason}; adapter stopped.`);
          this.displaced = true;
          this.stop();
          // The kick displaced the WS connection, not the state-file lock
          // (still ours): release it now so a restart of this entry can
          // acquire it, instead of holding it until SIGTERM while this
          // process will never work again. Distinct from ownershipLost,
          // where the lock belongs to another process and is NOT released.
          // kick が追い出したのは WS 接続であり、状態ファイルのロック（まだ自分のもの）ではない。
          // 二度と動かないこのプロセスが SIGTERM まで握り続けるのではなく、今ここで解放して、
          // このエントリの再起動がロックを取れるようにする。ロックが別プロセスのものである
          // ownershipLost の場合とは別で、そちらでは解放しない。
          void this.release();
        },
      );
      await this.stream.connect();
      if (!this.running)
        throw new Error('Managed WeCom adapter stopped during connection.');
      await this.ensureRegistered(this.state);
      // Orphan-receipt replay contains its own transient refusals (it keeps
      // the entry and lets the outbox pull run), so a stale row cannot keep a
      // healthy stream from starting nor wedge outbound after it.
      // 孤児となった受領の再報告は、一時的な拒否を自前で吸収する（エントリを残して送信箱の
      // 引き取りを続けさせる）。そのため古い行があっても、正常なストリームの起動を妨げたり、
      // その後の送信を詰まらせたりしない。
      await this.reportOrphanedOutbound();
      // A lock compromise or a kick can land during the awaits above. Re-check
      // so connect() rejects rather than resolving a healthy-looking start for
      // a stopped, deaf adapter the CLI would then park on.
      // ロックの喪失や kick は上の await の間にも起こり得る。再確認して、停止して何も聞こえない
      // アダプターについて正常に見える起動を resolve する（CLI がその上で待ち続けてしまう）のではなく、
      // connect() を reject させる。
      if (!this.running || this.ownershipLost)
        throw new Error('Managed WeCom adapter stopped during connection.');
      if (this.pollLoop) this.loop = this.runLoop();
    } catch (error) {
      this.stop();
      // Frames staged between stream.connect() and a failed registration were
      // already persisted as claims by onMessage, so a restart re-drives them;
      // there is no in-memory inbox to drain.
      // stream.connect() から登録失敗までの間に受付したフレームは、onMessage が既に claim として
      // 永続化しているので、再起動で再実行される。吐き出すべきメモリ上の受信箱は無い。
      await this.release();
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    this.stop();
    await this.loop;
    // Accepted frames are already durable claims (onMessage persists before
    // returning), so shutdown has no inbox to drain. Neither a displaced nor a
    // lock-compromised adapter still owns the shared channel row: disconnecting
    // it would deregister the new owner (the server's disconnect has no
    // generation guard), which then drops inbound frames WeCom never
    // redelivers. Skip the row disconnect on both "no longer the owner" paths.
    // The lock difference stays: a kick released our lock above, but on
    // compromise the lock belongs to another process and release() is a no-op.
    // 受け付けたフレームは既に永続化された claim（onMessage は戻る前に永続化する）なので、停止時に
    // 吐き出すべき受信箱は無い。追い出された（displaced）アダプターも、ロックを失った（compromised）
    // アダプターも、もう共有のチャネル行の所有者ではない: ここで切断すると新しい所有者を登録解除して
    // しまい（サーバーの disconnect には世代のガードが無い）、WeCom が再配信しない受信フレームが
    // 捨てられる。「もう所有者ではない」両方の経路で行の切断を省く。ロックの扱いの違いは残る:
    // kick の場合は上で自分のロックを解放済みだが、喪失の場合ロックは別プロセスのもので release() は何もしない。
    if (!this.displaced && !this.ownershipLost) {
      await this.controlPlane.disconnect().catch(() => undefined);
    }
    await this.release();
  }

  /** One admission re-drive and one outbound pull, for callers that drive it. （受付の再実行 1 回と送信箱の引き取り 1 回。自分で駆動する呼び出し側（runLoop やテスト）向け） */
  // 【補足】処理順: 1) 必要ならチャネルを（再）登録 2) 保留中の受信イベントを再投入
  // 3) 孤児となった送信の受領を報告 4) 送信箱から配信を引き受けて WeCom に送る。
  // `this.state!` の `!` は非 null アサーション（「ここでは undefined でない」とコンパイラに伝える）。
  async tick(): Promise<void> {
    await this.ensureRegistered(this.state!);
    await this.resubmitPending();
    await this.reportOrphanedOutbound();
    await this.pullOutbox();
  }

  // The SDK pushes each frame once and never redelivers it, so there is no
  // ack to withhold: acceptance is the durable staging itself. A full claim
  // table or a stall leaves the frame dropped (logged, latched); a store.save()
  // failure also drops it — unlike DingTalk's LATER arm, there is no provider
  // redelivery to leave it for, and the loss must be visible instead of silent.
  // SDK は各フレームを 1 回だけ届けて再配信しないので、保留できる ACK は無い: 受付とは永続的な
  // 受付記録（staging）そのもの。claim 表が満杯か停滞中ならフレームは破棄される（ログに出し、ラッチする）。
  // store.save() の失敗でも破棄される — DingTalk の LATER 分岐と違って任せられるプロバイダーの
  // 再配信が無いので、損失は黙って起きるのではなく見えるようにしなければならない。
  // 【補足】managed-wecom-deps.ts の message.text ハンドラーから同期的に呼ばれる（SDK のイベント処理中）。
  private onMessage(messageId: string, data: string): void {
    if (!this.running || this.ownershipLost) return;
    const tableFull =
      (this.state?.pending.length ?? 0) >= MANAGED_WECOM_PENDING_LIMIT;
    if (this.instanceStalled || this.registeredGeneration === 0 || tableFull) {
      // Name the actual cause: a stall or a registration outage drops frames
      // with slots free, so a claim-slot line would blame the wrong thing.
      // Latched per cause transition: one outage yields one line, and a cause
      // change mid-outage is still announced. The next accepted frame re-arms.
      // 実際の原因を示す: 停滞や登録の停止中は空きスロットがあってもフレームを捨てるので、
      // 「claim スロットが無い」というログでは間違ったものを責めることになる。原因の変化ごとにラッチする:
      // 1 回の障害ではログ 1 行だが、障害中に原因が変われば改めて知らせる。次に受け付けたフレームで再武装する。
      // 【補足】registeredGeneration === 0 は「登録が無効になり再登録中」を表す番兵値。
      const cause = this.instanceStalled
        ? 'admission is stalled (instance-scoped refusal)'
        : this.registeredGeneration === 0
          ? 'the channel is re-registering'
          : 'no durable claim slot';
      if (!this.loggedNoClaimSlot || this.lastDropCause !== cause) {
        this.loggedNoClaimSlot = true;
        this.lastDropCause = cause;
        this.log(
          `Managed WeCom dropped message ${messageId}: ${cause} (the provider does not redeliver).`,
        );
      }
      return;
    }
    try {
      // Only a staged claim is an acceptance: a skipped frame also returns
      // normally, and must not re-arm the outage latches.
      // 受付記録できた claim だけが受付である: 読み飛ばしたフレームも正常に戻るが、
      // 障害時のラッチを再武装してはならない。
      if (this.stageInbound({ messageId, data })) {
        this.loggedNoClaimSlot = false;
        this.lastDropCause = undefined;
        this.loggedAcceptFailure = false;
      }
    } catch (error) {
      // A failed save loses the frame: the provider never redelivers it. Say
      // why, or a disk outage reads as silent message loss. Latched like the
      // no-slot line: a persistent store failure drops every frame, and a
      // line per frame would drown the log.
      // 保存に失敗するとフレームは失われる: プロバイダーは再配信しない。理由を示さないと、
      // ディスク障害が黙ったメッセージ消失に見えてしまう。スロット無しのログと同じくラッチする:
      // ストアの失敗が続けばすべてのフレームが捨てられ、1 フレーム 1 行ではログが埋もれてしまう。
      if (!this.loggedAcceptFailure) {
        this.loggedAcceptFailure = true;
        this.log(
          `Managed WeCom could not durably accept message ${messageId}: ${String(error)}; it is lost (the provider does not redeliver).`,
        );
      }
    }
  }

  // 【補足】ポーリングループ。running の間、tick() → pollInterval 待機を繰り返す。
  // 待機は timers/promises の setTimeout（delay）に AbortSignal を渡しているので、stop() で
  // 即座に起こされる（中断時の reject は catch で無視）。tick の例外はログに残してループを続ける。
  private async runLoop(): Promise<void> {
    try {
      while (this.running) {
        try {
          await this.tick();
        } catch (error) {
          // A persistent registration failure rethrows every tick; latch it
          // like the other outage diagnostics so the most important failure
          // does not flood one raw line per poll interval.
          // 登録の失敗が続くと毎 tick 例外が再送出される。他の障害診断と同様にラッチして、
          // 最も重要な失敗がポーリング間隔ごとに生のログ 1 行で溢れないようにする。
          if (
            (error as { registrationFailure?: boolean }).registrationFailure
          ) {
            if (!this.loggedRegistrationFailure) {
              this.loggedRegistrationFailure = true;
              this.log(
                `Managed WeCom registration is failing (${String(error)}); inbound is dropped until it recovers.`,
              );
            }
          } else {
            this.log(`Managed WeCom tick failed: ${String(error)}`);
          }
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

  // 【補足】送信者ポリシーの判定。disabled は全拒否、open は全許可、それ以外（allowlist）は許可リストに含まれるか。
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

  // Synchronously stage the frame as a durable claim. The SDK event handler
  // calls this before returning, so the claim is on disk before the frame is
  // gone for good — the provider never redelivers it. The async submit() is
  // left to the tick (resubmitPending). A store.save() failure throws and
  // onMessage logs the loss. Returns whether a claim was staged: a skipped
  // frame is not an acceptance.
  // フレームを永続的な claim として同期的に受付記録する。SDK のイベントハンドラーは戻る前に
  // これを呼ぶので、フレームが完全に失われる前に claim がディスクに載る — プロバイダーは再配信しない。
  // 非同期の submit() は tick（resubmitPending）に任せる。store.save() の失敗は例外となり、
  // onMessage が損失をログに出す。claim を受付記録したかどうかを返す: 読み飛ばしたフレームは受付ではない。
  // 【補足】処理の流れ:
  //   1. JSON を解析し、オブジェクトでなければ読み飛ばす
  //   2. 送信者・chatId・テキストを取り出す（テキストは fitInboundText() で長さを調整）
  //   3. グループメッセージ・必須項目の欠け・許可外の送信者は skip()（recent に記録して再処理を防ぐ）
  //   4. recent / pending に同じ eventId があれば重複として無視
  //   5. ManagedInboundEvent を組み立てて pending に追加し、永続化（失敗したら元に戻して例外）
  private stageInbound(item: { messageId: string; data: string }): boolean {
    const state = this.state!;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(item.data) as Record<string, unknown>;
    } catch {
      this.log(`Managed WeCom message ${item.messageId} is not JSON; skipped.`);
      return false;
    }
    // `null`, arrays and primitives parse successfully but are not frames;
    // reject them here so indexing below cannot throw into onMessage's catch
    // and poison the durable-store loss latch with a malformed-frame error.
    // `null`・配列・プリミティブも JSON としては解析できるがフレームではない。ここで拒否して、
    // 以下の添字アクセスが onMessage の catch まで例外を投げ、不正フレームのエラーで
    // 永続化失敗のラッチを汚染することが無いようにする。
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.log(
        `Managed WeCom message ${item.messageId} is not a JSON object; skipped.`,
      );
      return false;
    }
    const senderId = str(getRecord(parsed, 'from')?.['userid']) ?? '';
    // Single-chat frames may carry no chatid; the SDK's send contract and the
    // Legacy channel both address a single chat by the sender userid.
    // 1 対 1 チャットのフレームには chatid が無いことがある。SDK の送信の約束事でも従来チャネルでも、
    // 1 対 1 チャットは送信者の userid で宛先を指定する。
    const chatId = str(parsed['chatid']) ?? senderId;
    const chattype = str(parsed['chattype']);
    const rawText = extractText(parsed);
    const text = rawText ? fitInboundText(rawText) : rawText;
    const eventId = `wecom:${item.messageId}`;
    const skip = () => {
      state.recent = [...state.recent, eventId].slice(-RECENT_LIMIT);
      // A skipped frame was never a durable claim, so a store failure here
      // loses nothing — contain it separately so it cannot poison the
      // durable-loss latch (loggedAcceptFailure) reserved for real staging
      // failures, which would then silence a genuinely lost text frame.
      // 読み飛ばしたフレームは永続的な claim ではなかったので、ここでのストア失敗では何も失われない —
      // 別扱いで封じ込め、本当の受付記録失敗のために取ってある永続化損失のラッチ（loggedAcceptFailure）を
      // 汚染しないようにする（汚染すると、本当に失われたテキストフレームのログが出なくなる）。
      try {
        this.persist();
      } catch (error) {
        this.log(
          `Managed WeCom could not record skipped message ${eventId}: ${String(error)}; nothing was lost.`,
        );
      }
    };
    // The managed path serves private chats under the private-chat policy.
    // A group frame would be answered into the group for every member to
    // read, so drop it until an explicit group policy exists (the DingTalk
    // slice made the same decision).
    // マネージド経路は 1 対 1 チャットを 1 対 1 チャットのポリシーで扱う。グループのフレームに答えると
    // メンバー全員が読めるグループに返信されてしまうので、明示的なグループポリシーができるまでは
    // 捨てる（DingTalk の実装でも同じ判断をした）。
    if (chattype === 'group') {
      this.log(
        `Managed WeCom group message ${item.messageId} is skipped; the managed path serves private chats only.`,
      );
      skip();
      return false;
    }
    if (!senderId || !chatId || !text) {
      // A non-text or unroutable frame is dropped; leave a line so the drop is
      // visible instead of silent. Name the actual cause: a non-text frame
      // carrying both ids is the common trigger and must not read as a
      // malformed frame. Only the messageId and the field/msgtype are logged —
      // never the text.
      // テキスト以外や宛先を決められないフレームは捨てる。捨てたことが黙って起きないようログを残す。
      // 実際の原因を示す: 両方の ID を持つテキスト以外のフレームがよくある原因なので、不正なフレームと
      // 読めてはいけない。ログに出すのは messageId と項目名/msgtype だけで、本文は決して出さない。
      const msgtype = str(parsed['msgtype']);
      const missing = [
        !senderId ? 'senderId' : undefined,
        !chatId ? 'chatId' : undefined,
        !text ? 'text' : undefined,
      ].filter((field): field is string => field !== undefined);
      const reason =
        missing.length === 1 &&
        missing[0] === 'text' &&
        msgtype &&
        msgtype !== 'text'
          ? `is not a text frame (msgtype ${msgtype})`
          : `is missing ${missing.join(', ')}`;
      this.log(`Managed WeCom message ${item.messageId} ${reason}; skipped.`);
      skip();
      return false;
    }
    if (!this.senderAllowed(senderId)) {
      this.log(
        `Managed WeCom sender ${senderId} is not allowed; message skipped.`,
      );
      skip();
      return false;
    }
    // Dedupe against both the settled window and the in-flight claims: a frame
    // redelivered by the SDK while its claim is still pending (its admission
    // answer was lost) must not be staged a second time before recent is
    // updated.
    // 決着済みウィンドウ（recent）と処理中の claim（pending）の両方に対して重複を排除する:
    // claim がまだ pending のうちに（受付の応答が失われて）SDK が再配信したフレームを、
    // recent が更新される前に二重に受付記録してはならない。
    if (
      state.recent.includes(eventId) ||
      state.pending.some((entry) => entry.eventId === eventId)
    ) {
      return false;
    }
    const event: ManagedInboundEvent = {
      accountGeneration: state.generation,
      platformEventId: eventId,
      semanticRevision: 1,
      scope: {
        kind: 'chat_thread',
        senderId: null,
        chatId,
        threadId: chatId,
      },
      senderId,
      chatId,
      threadId: chatId,
      subject: null,
      text,
      attachments: [],
      replyContext: {
        chatId,
        senderId,
        botId: this.settings.botId,
        // 【補足】`satisfies` は「この値が型に適合するか検査するが、式の型自体は推論のまま保つ」演算子。
        // replyContext の型は共通型では unknown 等の緩い型なので、ここで WeCom の形を保証している。
      } satisfies WecomReplyContext,
    };
    const previousPending = state.pending;
    state.pending = [...state.pending, { eventId, event }].slice(
      -MANAGED_WECOM_PENDING_LIMIT,
    );
    try {
      this.persist();
    } catch (error) {
      // A failed save must not leave the claim in memory: the dedupe arm would
      // then drop a later copy of a claim the store never accepted. Roll back
      // so the loss is exactly one frame; onMessage logs it.
      // 保存に失敗した claim をメモリに残してはならない: 残すと重複排除の分岐が、ストアが受け付けて
      // いない claim の後続コピーを捨ててしまう。元に戻して損失をちょうど 1 フレームにする。ログは onMessage が出す。
      state.pending = previousPending;
      throw error;
    }
    return true;
  }

  // 【補足】受付記録済みのイベント 1 件をコントロールプレーンへ投入（submitInbound）する。
  // 結果の分類:
  // - 登録拒否（チャネル行が無い等）→ registeredGeneration = 0 にして次の tick で再登録
  // - インスタンス固有の拒否（ワークスペース不一致等）→ 回数を数え、しきい値を超えたら held にして停滞
  //   （メッセージは捨てず、設定を直せば再開できるようにする）
  // - その他の決定的な拒否（400/403/409）→ そのメッセージだけ捨てて recent に記録
  // - 応答喪失・一時的な失敗 → pending に残し、次の tick で同じイベントを再投入
  // - 成功 → pending から外して recent へ。held だったものが新規に受理されたら拒否カウントをリセット
  private async submit(
    eventId: string,
    event: ManagedInboundEvent,
  ): Promise<void> {
    const state = this.state!;
    let admitted: { inputId: string; sessionId: string; replayed: boolean };
    try {
      admitted = await this.controlPlane.submitInbound(event);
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
              this.persist();
            }
            // Log only on the transition: a stalled adapter re-probes the held
            // claim every tick, and re-emitting the line would drown the log.
            // 状態が変わったときだけログを出す: 停滞中のアダプターは毎 tick 保留中の claim を
            // 再確認（probe）するので、毎回出すとログが埋もれてしまう。
            if (!this.instanceStalled) {
              this.instanceStalled = true;
              this.log(
                `Managed WeCom stopped admitting: every message is refused with ${status} ${String(code)}; check the instance's --workspace and --actor flags.`,
              );
            }
            return;
          }
        }
        this.log(
          `Managed WeCom admission of ${eventId} was refused (${status}); the message is skipped.`,
        );
        state.pending = state.pending.filter((p) => p.eventId !== eventId);
        state.recent = [...state.recent, eventId].slice(-RECENT_LIMIT);
        this.liftStallWhenNothingHeld(true);
        this.persist();
        return;
      }
      // A lost answer or a transient refusal: the claim, with its persisted
      // event, stays in pending so the next tick re-drives the identical
      // event, never a rebuilt one.
      // 応答の喪失や一時的な拒否: claim は永続化済みのイベントとともに pending に残り、
      // 次の tick が作り直したものではない同一のイベントを再実行する。
      return;
    }
    // Success path — outside the control-plane classifier so a store failure
    // here is handled as a store failure, never swallowed as a transient
    // refusal that leaves memory settled while disk still holds the claim.
    // 成功経路 — コントロールプレーンの分類処理（上の try/catch）の外に置き、ここでのストア失敗を
    // ストア失敗として扱う。一時的な拒否として握りつぶすと、ディスクにはまだ claim があるのに
    // メモリ上は決着済み、というずれが残ってしまう。
    const wasHeld = state.pending.some(
      (entry) => entry.eventId === eventId && entry.held === true,
    );
    state.pending = state.pending.filter((entry) => entry.eventId !== eventId);
    state.recent = [...state.recent, eventId].slice(-RECENT_LIMIT);
    const streakReset = !admitted.replayed && wasHeld;
    if (streakReset) {
      state.instanceRefusals = 0;
    }
    // Lift (and log) the stall when the last held claim leaves — including a
    // fresh held admission, so recovery is visible, not silent. The resume line
    // states the streak's actual fate: a fresh admission just reset it.
    // 最後の held の claim が抜けたら停滞を解除（してログを出す）— held の claim が新規に受理された
    // 場合も含め、回復が黙って起きずに見えるようにする。再開のログは連続拒否カウントの実際の行方を
    // 述べる: 新規の受理ならたった今リセットされた。
    this.liftStallWhenNothingHeld(!streakReset);
    try {
      this.persist();
    } catch (error) {
      this.log(
        `Managed WeCom could not persist settled claim ${eventId}: ${String(error)}`,
      );
      throw error;
    }
  }

  /**
   * The stall exists to be lifted by the held claim's probe: when the last
   * held claim leaves no probe remains, and a flag kept armed would gate every
   * later tick. Whether the refusal streak survives depends on HOW the last
   * held claim left: a fresh (non-replayed) admission proves the binding and
   * resets the streak (submit() clears instanceRefusals before calling here);
   * a per-message verdict drop, a policy drop, or a replayed answer leaves the
   * streak standing, so the next instance-scoped refusal re-holds without a new
   * first-occurrence drop. The caller passes which case it is so the resume line
   * states the streak's actual fate rather than always claiming it stands.
   *
   * 日本語
   * 停滞（stall）は held の claim の再確認（probe）によって解除されるために存在する: 最後の held の
   * claim が抜けると再確認する対象が無くなり、フラグを立てたままだと以後のすべての tick を止めてしまう。
   * 連続拒否のカウント（streak）が残るかどうかは、最後の held の claim が「どう」抜けたかによる:
   * 新規の（replay でない）受理は紐付けの正しさを証明するのでカウントをリセットする（submit() が
   * ここを呼ぶ前に instanceRefusals をクリアする）。メッセージ単位の判定による破棄、ポリシーによる破棄、
   * replay された応答の場合はカウントが残るので、次のインスタンス固有の拒否は新たな初回破棄を経ずに
   * 再び held になる。呼び出し側がどちらの場合かを渡すので、再開のログは常に「残っている」と言うのではなく
   * カウントの実際の行方を述べる。
   */
  private liftStallWhenNothingHeld(streakSurvived: boolean): void {
    if (
      this.instanceStalled &&
      !this.state!.pending.some((entry) => entry.held === true)
    ) {
      this.instanceStalled = false;
      this.log(
        streakSurvived
          ? 'Managed WeCom admission resumed; no claim remains held, and the refusal streak still stands for the next instance-scoped refusal.'
          : "Managed WeCom admission resumed; no claim remains held, and the held claim's fresh admission proved the binding, so the refusal streak is reset.",
      );
    }
  }

  // 【補足】pending に残っている受信イベントを順に再投入する（tick() から呼ばれる）。
  // 現在の送信者ポリシーで許可されなくなったものは捨てる。登録が無効になったか停滞したら途中で打ち切る。
  private async resubmitPending(): Promise<void> {
    const state = this.state;
    if (!state) return;
    // Probe held claims first: the stall lifts only on a held claim's fresh
    // admission, and push order lets an earlier claim whose answer never
    // comes shadow the one probe per tick — wedging admission across
    // restarts. The sort is stable: unheld claims keep their push order.
    // held の claim を先に再確認する: 停滞は held の claim の新規受理でしか解除されず、追加順のままだと
    // 応答が返ってこない前の claim が tick ごとの 1 回の再確認を覆い隠し、再起動をまたいで受付が
    // 詰まってしまう。ソートは安定ソートなので、held でない claim は追加順を保つ。
    // 【補足】Number(true) は 1、Number(false) は 0 になるので、held のものが前に来る。
    const ordered = [...state.pending].sort(
      (a, b) => Number(b.held === true) - Number(a.held === true),
    );
    for (const entry of ordered) {
      if (!this.running) return;
      if (!this.senderAllowed(entry.event.senderId)) {
        // The policy moved on since the claim: the persisted event drops
        // visibly rather than drive a Session the current policy forbids.
        // claim 後にポリシーが変わった: 永続化済みのイベントは、現在のポリシーが禁じる Session を
        // 動かすのではなく、目に見える形で破棄する。
        this.log(
          `Managed WeCom event ${entry.eventId} is refused by the current sender policy; its claim drops.`,
        );
        state.pending = state.pending.filter(
          (p) => p.eventId !== entry.eventId,
        );
        this.liftStallWhenNothingHeld(true);
        this.persist();
        continue;
      }
      await this.submit(entry.eventId, entry.event);
      if (this.registeredGeneration === 0 || this.instanceStalled) return;
    }
  }

  // 【補足】コントロールプレーンのエラーが「チャネルが未登録・登録解除済み」を意味するか判定する。
  // true なら registeredGeneration = 0 にして、次の tick の ensureRegistered() で再登録させる。
  // `(error as { status?: unknown }).status` は unknown 型の値から特定のプロパティを読むための型アサーション。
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

  // 【補足】現在の世代でまだ登録していなければ、コントロールプレーンにチャネル（platform 'wecom'、
  // アカウント = botId、世代、送信者ポリシー）を登録する。失敗時は世代を 0（未登録）に戻して例外を再送出する。
  private async ensureRegistered(state: ManagedWecomState): Promise<void> {
    if (this.registeredGeneration === state.generation) return;
    try {
      await this.controlPlane.register({
        platform: 'wecom',
        accountId: this.settings.botId,
        accountGeneration: state.generation,
        policy: this.policy,
      });
      this.registeredGeneration = state.generation;
      this.loggedRegistrationFailure = false;
    } catch (error) {
      this.registeredGeneration = 0;
      // Mark the failure so runLoop latches its diagnostic instead of logging
      // one raw line per poll interval for as long as registration is broken.
      // 失敗に印を付け、登録が壊れている間ポーリング間隔ごとに生のログを 1 行ずつ出すのではなく、
      // runLoop が診断メッセージをラッチできるようにする。
      if (error && typeof error === 'object') {
        (error as { registrationFailure?: boolean }).registrationFailure = true;
      }
      throw error;
    }
  }

  // 【補足】コントロールプレーンの送信箱から最大 CLAIM_BATCH 件の配信を引き受け（claim）、
  // 1 件ずつ send() で WeCom へ送る。停止中・未接続なら引き受け自体を行わない。
  private async pullOutbox(): Promise<void> {
    // Guard before the claim, not in the per-delivery loop: the claim itself
    // moves up to CLAIM_BATCH deliveries to sending server-side, so a stop that
    // lands mid-tick must not claim a batch it would then abandon to settle
    // unknown. The DingTalk reference guards the phase the same way.
    // 配信ごとのループではなく引き受けの前で確認する: 引き受け自体がサーバー側で最大 CLAIM_BATCH 件の
    // 配信を sending に移すので、tick の途中で停止した場合に、後で放棄して unknown で決着させることになる
    // バッチを引き受けてはならない。DingTalk の参照実装も同じ段階で確認している。
    if (!this.running || !this.state) return;
    // A transient disconnect (reconnect backoff) leaves the adapter running but
    // unable to send. Pause the claim phase too: claiming now would move
    // deliveries to sending server-side only to settle them unknown, taking
    // them out of automatic delivery while the socket heals.
    // 一時的な切断（再接続のバックオフ中）ではアダプターは稼働中のまま送信できない。引き受け段階も
    // 一時停止する: 今引き受けると、配信をサーバー側で sending に移したうえで unknown で決着させるだけになり、
    // ソケットが回復するまでの間にそれらを自動配信から外してしまう。
    if (!this.deps.isConnected()) return;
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

  // 【補足】引き受けた配信 1 件を送る。手順（セグメントごと）:
  //   1. replyContext の chatId と送信者の許可を確認。不可なら rejected の受領を報告して終了
  //   2. 送信台帳（outbound）に「これから送る」記録を追加して永続化（二重送信防止の要。失敗したら送らない）
  //   3. deps.sendMessage() で送信。成功なら accepted、失敗はすべて unknown に分類
  //   4. 結果を台帳に書き、コントロールプレーンへ受領（receipt）を報告
  //   5. 報告できたら台帳から外す。accepted 以外なら残りのセグメントは送らない（順序を保つため）
  // `Partial<T>` は T の全プロパティを省略可能にした型。
  private async send(delivery: ManagedClaimedDelivery): Promise<void> {
    const state = this.state!;
    const context = delivery.replyContext as Partial<WecomReplyContext> | null;
    const chatId = context?.chatId;
    if (!chatId || !this.senderAllowed(context?.senderId ?? '')) {
      // One delivery's unreportable rejection receipt must never abort the
      // claimed batch: the deliveries behind it were already moved to sending
      // server-side and would settle unknown (lost) if the tick escaped here.
      // The rejection itself stays unreported — the control plane's lease
      // reconciliation settles that one delivery — while the rest of the batch
      // still sends.
      // 1 件の配信の拒否受領を報告できなくても、引き受けたバッチ全体を中断してはならない: 後ろの配信は
      // 既にサーバー側で sending に移っており、ここで tick を抜けると unknown（喪失）で決着してしまう。
      // 拒否自体は未報告のまま残り — その 1 件はコントロールプレーンのリース照合が決着させる —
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
          `Managed WeCom rejection receipt for ${delivery.deliveryId} could not be reported (${String(error)}); the rest of the batch still sends.`,
        );
      }
      return;
    }
    for (const segment of delivery.segments) {
      if (!this.running) return;
      const messageId = randomUUID();
      const previousOutbound = state.outbound;
      state.outbound = [
        ...state.outbound,
        {
          deliveryId: delivery.deliveryId,
          ordinal: segment.ordinal,
          messageId,
        },
      ].slice(-MANAGED_OUTBOUND_LIMIT);
      try {
        this.persist();
      } catch (error) {
        // The ledger entry is the double-send guard: without it on disk, a
        // crash after the send would re-send on restart. Roll back and abandon
        // this delivery before the side effect; the lease reconciler settles
        // it unknown. The rest of the claimed batch is still attempted.
        // 台帳のエントリは二重送信の防止策: それがディスクに無いと、送信後にクラッシュした場合に
        // 再起動で再送してしまう。副作用の前に元に戻してこの配信を放棄する。リース照合が unknown で
        // 決着させる。引き受けたバッチの残りは引き続き試みる。
        state.outbound = previousOutbound;
        this.log(
          `Managed WeCom could not persist the outbound ledger for ${delivery.deliveryId}: ${String(error)}; the send is abandoned and the lease reconciler settles it.`,
        );
        return;
      }
      let outcome: ManagedReceipt;
      try {
        await this.deps.sendMessage(chatId, segment.text);
        outcome = {
          outcome: 'accepted',
          ordinal: segment.ordinal,
          providerMessageId: messageId,
          acceptedAt: (this.deps.now ?? Date.now)(),
        };
      } catch {
        // The aibot send path has no verified errcode retryability table, so
        // every send failure — socket failure, ack timeout, queue overflow or
        // a non-zero-errcode receipt frame — classifies as unknown: re-drivable,
        // never a claimed definitive refusal that could settle a rate-limited
        // segment's whole delivery rejected. A verified errcode table is a
        // follow-up (design decision 4).
        // aibot の送信経路には検証済みの errcode 再試行可否表が無いので、すべての送信失敗 —
        // ソケット障害、ACK タイムアウト、キューあふれ、errcode が 0 でない受領フレーム — を unknown に
        // 分類する: 再実行可能であり、レート制限されたセグメントの配信全体を rejected で決着させかねない
        // 確定的な拒否とは決してみなさない。検証済みの errcode 表は今後の課題（設計判断 4）。
        outcome = { outcome: 'unknown' };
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
        // receipt until the local write lands.
        // 送信は既に行われた: ローカルの書き込みに失敗しても結果はコントロールプレーンに報告する —
        // サーバー側の決着が永続的な記録であり、ローカルの書き込みが成功するまでは孤児の再実行が
        // メモリ上の受領を再送する。
        this.log(
          `Managed WeCom could not persist the receipt for ${delivery.deliveryId}: ${String(error)}; it is still reported and re-driven locally.`,
        );
      }
      try {
        await this.controlPlane.receipt(delivery.deliveryId, outcome);
      } catch (error) {
        // One delivery's unreportable receipt never aborts the claimed
        // batch: the entry stays outbound with the outcome persisted, so
        // every later tick re-drives exactly this receipt — never the send.
        // Its remaining segments wait behind the settled one, the same
        // ordering the !accepted arm already owns.
        // 1 件の配信の受領を報告できなくても、引き受けたバッチを中断することは無い: エントリは結果を
        // 永続化したまま outbound に残るので、以後の tick はまさにこの受領を再実行する — 送信は再実行しない。
        // 残りのセグメントは決着済みのものの後ろで待つ。これは !accepted 分岐が既に担っている順序と同じ。
        this.log(
          `Managed WeCom receipt for ${delivery.deliveryId} could not be reported (${String(error)}); it re-drives on the next tick.`,
        );
        return;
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
        // 受領は報告済み。ディスクにはエントリが残るので、次の tick の孤児再実行が受領を再送して
        // 改めて取り除く。
        this.log(
          `Managed WeCom could not persist the settled segment of ${delivery.deliveryId}: ${String(error)}; the orphan re-drive removes it on the next tick.`,
        );
      }
      if (outcome.outcome !== 'accepted') return;
    }
  }

  // 【補足】台帳（outbound）に残っているセグメント、つまり送信したが受領を報告し終えていないもの
  // （前回のクラッシュや報告失敗の残り）の受領を報告し直す。connect() 時と毎 tick 呼ばれる。
  // 受領が記録済みならそれを、送信結果が分からないものは unknown を報告する（送信の再実行はしない）。
  private async reportOrphanedOutbound(): Promise<void> {
    const state = this.state;
    if (!state) return;
    for (const entry of [...state.outbound]) {
      if (!this.running) return;
      // A segment whose send produced a persisted receipt replays that
      // receipt — the control plane may already hold it (its answer was
      // lost) and settles idempotently. Only a segment whose send never
      // produced an outcome settles unknown.
      // 送信の結果、受領が永続化されたセグメントはその受領を再送する — コントロールプレーンは
      // （応答が失われただけで）既に持っているかもしれず、冪等に決着させる。送信が結果を生まなかった
      // セグメントだけが unknown で決着する。
      try {
        await this.controlPlane.receipt(
          entry.deliveryId,
          entry.receipt ?? { outcome: 'unknown' },
        );
      } catch (error) {
        const status = (error as { status?: unknown }).status;
        const code = (error as { code?: unknown }).code;
        // The instance row is gone — keep the entry and reset the
        // generation: the next tick re-registers first, then the re-driven
        // receipt settles or meets the deterministic drop below.
        // インスタンスの行が無くなった — エントリは残して世代をリセットする: 次の tick がまず再登録し、
        // その後に再実行された受領が決着するか、下の決定的な破棄に至る。
        if (this.isRegistrationRefusal(error)) {
          this.registeredGeneration = 0;
          this.log(
            `Managed WeCom receipt for ${entry.deliveryId} was refused as not registered (${String(status)} ${String(code)}); it re-drives after the next tick re-registers.`,
          );
          return;
        }
        // A transient (or status-less) refusal on ONE entry must not wedge
        // every later delivery: reportOrphanedOutbound runs before pullOutbox,
        // so rethrowing here would abort the tick before any reply is sent for
        // as long as the fault lasts. Contain it PER ENTRY — keep this entry
        // for re-drive and carry on to the next, so a fault scoped to one row
        // never starves the receipts behind it. (Unlike the registration arm's
        // `return`: while unregistered every later receipt would be refused
        // identically, so stopping there is right; a transient row fault is not.)
        // 1 件のエントリに対する一時的な（または status の無い）拒否で、以後のすべての配信を詰まらせては
        // ならない: reportOrphanedOutbound は pullOutbox より前に動くので、ここで再送出すると障害が続く間は
        // 返信を 1 件も送る前に tick が中断してしまう。エントリ単位で封じ込める — このエントリは再実行用に
        // 残して次へ進み、1 行に限った障害が後ろの受領を枯渇させないようにする。（登録拒否の分岐の
        // `return` とは異なる: 未登録の間は以後の受領もすべて同様に拒否されるのでそこで止めるのが正しいが、
        // 一時的な行の障害はそうではない。）
        if (
          !(
            status === 400 ||
            status === 403 ||
            status === 409 ||
            (status === 404 && code === 'delivery_not_found')
          )
        ) {
          this.log(
            `Managed WeCom receipt for ${entry.deliveryId} could not be reported (${String(error)}); it re-drives on the next tick.`,
          );
          continue;
        }
        // A deterministic refusal never converges on re-drive, and a held
        // entry runs before every outbox pull: it would stall every later
        // delivery. Drop it visibly; the lease reconciler records the
        // delivery unknown.
        // 決定的な拒否は再実行しても収束せず、残ったエントリはすべての送信箱の引き取りより前に動くので、
        // 以後のすべての配信を止めてしまう。目に見える形で破棄し、リース照合がその配信を unknown と記録する。
        this.log(
          `Managed WeCom receipt for ${entry.deliveryId} was refused (${String(status)}); it is dropped.`,
        );
      }
      state.outbound = state.outbound.filter(
        (candidate) => candidate !== entry,
      );
      try {
        this.persist();
      } catch (error) {
        // Disk keeps the entry; the next tick replays the same idempotent
        // receipt and retries the removal. Never abort the remaining orphans.
        // ディスクにはエントリが残る。次の tick が同じ冪等な受領を再送して削除を再試行する。
        // 残りの孤児の処理は決して中断しない。
        this.log(
          `Managed WeCom could not persist the orphan removal of ${entry.deliveryId}: ${String(error)}; it re-drives on the next tick.`,
        );
      }
    }
  }

  private persist(): void {
    // Once the lock is compromised the state file belongs to another process;
    // never rewrite it, even from an in-flight tick's post-await persist. A
    // displaced adapter has likewise released its lock on the kick, so it must
    // not write either — a restart of the entry may already own the file.
    // ロックを失った後は状態ファイルは別プロセスのもの。実行中の tick の await 後の persist からであっても
    // 決して書き換えない。追い出されたアダプターも kick の時点でロックを解放しているので、同様に
    // 書いてはならない — このエントリの再起動が既にファイルを所有しているかもしれない。
    if (this.ownershipLost || this.displaced) return;
    if (this.state) this.store.save(this.state);
  }

  // 【補足】停止処理（同期）。ループの停止フラグを下ろし、待機中の delay を中断し、ストリームを切断する。
  // ロックの解放は非同期なので release() で別に行う。
  private stop(): void {
    this.running = false;
    this.abort?.abort();
    try {
      this.stream?.disconnect();
    } catch {
      // The stream may already be closed; stopping is best-effort.
      // ストリームは既に閉じているかもしれない。停止はベストエフォート。
    }
  }

  // 【補足】ロック解除関数を 1 回だけ呼ぶ（先に undefined にして二重解放を防ぐ）。失敗は無視。
  private async release(): Promise<void> {
    const releaseLock = this.releaseLock;
    this.releaseLock = undefined;
    if (releaseLock) await releaseLock().catch(() => undefined);
  }
}

// 【補足】以下は SDK フレーム（JSON）を安全に読むための小さなヘルパー。
// str: 空白でない文字列なら trim して返す / getRecord: 値がオブジェクトなら返す /
// extractText: msgtype が text（または未指定）のフレームから text.content を取り出す。
function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function getRecord(
  value: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined {
  const entry = value[key];
  return entry && typeof entry === 'object' && !Array.isArray(entry)
    ? (entry as Record<string, unknown>)
    : undefined;
}

function extractText(parsed: Record<string, unknown>): string | undefined {
  const msgtype = str(parsed['msgtype']);
  if (msgtype && msgtype !== 'text') return undefined;
  const text = getRecord(parsed, 'text');
  const content = text ? str(text['content']) : undefined;
  return content;
}
