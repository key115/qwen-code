// 【補足】このファイルの役割: マネージド経路（managed path）版のメールアダプター ManagedEmailAdapter。
// レガシー版 EmailChannel（email-channel.ts）と異なり自分ではモデル（エージェント）を動かさず、
// 「制御プレーン（control plane: デーモン側のセッション管理サーバー）」との仲介だけを行う:
// - 受信: IMAP で新着を取り込み、ManagedInboundEvent として controlPlane.submitInbound() に投入する。
// - 送信: controlPlane.claimDeliveries() で返信待ちの配信を取り出し（outbox を pull）、SMTP で送って
//   controlPlane.receipt() に結果（accepted / rejected / unknown）を報告する。
// 「占有（claim）は副作用より先に永続化」が原則で、クラッシュ後の再起動では同じイベントを再投入するか
// 同じセグメントを unknown と報告するだけで、二重入力・二重送信は起こさない。
// 呼び出し元: packages/cli/src/commands/channel/managed-email.ts（`qwen channel managed-email <name>`）。
// 関連: managed-state.ts（永続台帳）、managed-email-deps.ts（本番依存）、@qwen-code/channel-base の managed-channel.ts（型定義）。
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ImapFlow } from 'imapflow';
import type { ParsedMail, simpleParser } from 'mailparser';
import type { Transporter } from 'nodemailer';
import {
  MANAGED_OUTBOUND_LIMIT,
  resolvePrivatePolicy,
} from '@qwen-code/channel-base';
import type {
  ManagedChannelPolicy,
  ManagedInboundEvent,
  ManagedClaimedDelivery,
  ManagedChannelControlPlane,
} from '@qwen-code/channel-base';
import { addressList, emailSettings } from './config.js';
import type { EmailSettings } from './config.js';
import {
  acceptedHeaderSender,
  boundedText,
  noReplyAddress,
  replyRoute,
} from './message.js';
import {
  MANAGED_PENDING_LIMIT,
  ManagedEmailStateStore,
  digest,
} from './managed-state.js';
import type { ManagedEmailState, ManagedReceipt } from './managed-state.js';

export type { ManagedReceipt } from './managed-state.js';

// H5b/H5c of #12827: the email reference adapter on the managed path. It
// never drives a model: an inbound message becomes one platform event the
// control plane admits (route binding + input + wake in the Session
// journal), and a reply comes back through the receipted outbox the
// adapter pulls. Every claim persists before its side effect, so a
// restart replays the same event or reports the same segment as unknown —
// never a second input, never a second send. See
// docs/design/2026-10-07-managed-channel-runtime.md.
//
// 日本語
// #12827 の H5b/H5c: マネージド経路で使うメールの参照アダプター。モデルを動かすことは決してない:
// 受信メッセージは制御プレーンが受理する 1 つのプラットフォームイベント（ルートの結び付け + 入力 +
// Session ジャーナルへの起床（wake））になり、返信はアダプターが取りに行く受領確認付きの送信箱（outbox）を
// 通って戻ってくる。すべての占有はその副作用より前に永続化されるので、再起動時は同じイベントを再送するか、
// 同じセグメントを unknown と報告するだけで — 2 回目の入力も 2 回目の送信も決して起きない。
// docs/design/2026-10-07-managed-channel-runtime.md を参照。

export type {
  ManagedChannelPolicy,
  ManagedInboundEvent,
  ManagedClaimedDelivery,
  ManagedChannelControlPlane,
};

/** What a reply needs, committed with the input and echoed by the outbox. （返信に必要な情報。入力と一緒に確定され、送信箱から送り返される） */
// 【補足】to = 返信先アドレス、parent = In-Reply-To にする Message-ID、references = References ヘッダー。
// 制御プレーンはこれを不透明なデータとして保持し、配信（delivery）の replyContext として返してくる。
export interface EmailReplyContext {
  to: string;
  threadId: string;
  parent: string;
  references: string[];
  subject: string;
}

// 【補足】外部依存の注入口（本番は managed-email-deps.ts の createManagedEmailDeps()）。
// now / log は省略可能で、テストで時刻やログ出力を差し替えるためのもの。
export interface ManagedEmailAdapterDeps {
  readonly createImap: (settings: EmailSettings) => Promise<ImapFlow>;
  readonly createSmtp: (settings: EmailSettings) => Promise<Transporter>;
  readonly parse: () => Promise<typeof simpleParser>;
  readonly lock: (
    directory: string,
    onCompromised: () => void,
  ) => Promise<() => Promise<void>>;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

export interface ManagedEmailAdapterOptions {
  readonly name: string;
  readonly cwd: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly controlPlane: ManagedChannelControlPlane;
  readonly deps: ManagedEmailAdapterDeps;
  /** Off, the caller drives `tick()` itself (tests); on by default. （オフにすると呼び出し側が自分で `tick()` を駆動する（テスト用）。既定はオン） */
  readonly pollLoop?: boolean;
}

// 【補足】CLAIM_BATCH: 1 回の outbox 取得で占有する配信数。SUBMIT_RETRY_MS: 未応答の再投入の間隔。
const CLAIM_BATCH = 16;
const SUBMIT_RETRY_MS = 5_000;

// The control plane's verdict for a missing channel-instance row — the
// only 404 that is a poll-level registration claim. Its other 404s (a
// route session or workspace gone under a live instance) are
// per-message refusals, so the predicate keys on the code, never the
// bare status.
//
// 日本語
// チャンネルインスタンスの行が存在しない場合の制御プレーンの判定 — ポーリング単位の登録の問題である
// 唯一の 404。それ以外の 404（稼働中のインスタンスの下でルートのセッションやワークスペースが消えた）は
// メッセージ単位の拒否なので、判定はステータスだけでなく必ずコードをキーにする。
const CHANNEL_NOT_FOUND = 'channel_not_found';

// The instance-scoped refusals the workspace registry answers
// submitInbound with from the channel instance row alone: the bound
// workspace gone (404 workspace_not_found) or no longer ACTIVE (409
// workspace_unavailable), the actor's scope invalid (403
// actor_scope_mismatch) or demoted past create (403 workspace_forbidden).
// Every determinant of each comes from the instance row, not the message,
// so every inbound meets the verdict identically and no retry heals it:
// consecutive drops indict the instance's binding rather than the mail,
// and submit() bounds them with a poll stall (R5-1, R6-1).
//
// 日本語
// ワークスペースレジストリが submitInbound に対して、チャンネルインスタンスの行だけを根拠に返す
// インスタンス単位の拒否: 結び付けたワークスペースが消えた（404 workspace_not_found）か ACTIVE でなくなった
// （409 workspace_unavailable）、アクターのスコープが無効（403 actor_scope_mismatch）か作成権限未満に
// 降格された（403 workspace_forbidden）。どれも決定要因はメッセージではなくインスタンスの行にあるので、
// すべての受信が同じ判定を受け、再試行で治ることはない: 連続した破棄はメールではなくインスタンスの
// 結び付けの問題を示し、submit() はポーリングの停止（stall）でそれに上限を設ける（R5-1, R6-1）。
const INSTANCE_SCOPED_REFUSALS = new Set([
  'workspace_not_found',
  'workspace_forbidden',
  'actor_scope_mismatch',
  'workspace_unavailable',
]);

// One drop is the poison message the verdict may be about (R3-1); a
// second consecutive one proves the instance's binding itself is broken.
// 1 回の破棄は判定の原因かもしれない毒メッセージ（R3-1）。2 回連続すれば、インスタンスの結び付け自体が
// 壊れていることが証明される。
const INSTANCE_REFUSAL_DROP_LIMIT = 1;

/**
 * The control plane carries an attachment as one base64 string bounded at
 * 2,000,000 characters — 1,500,000 decoded bytes — so an upload beyond
 * that can never be admitted and meets a deterministic 400. The upload
 * bound is clamped to what the wire can carry, and the funnel lists
 * anything over the inline staging bound as `omitted: 'too_large'`.
 *
 * 日本語
 * 制御プレーンは添付を 2,000,000 文字（デコード後 1,500,000 バイト）までの base64 文字列 1 つとして
 * 運ぶので、それを超えるアップロードは決して受理されず、決定的に 400 になる。アップロードの上限は
 * 通信路が運べる量に切り詰められ、ファネル（funnel）はインラインのステージング上限を超えるものを
 * `omitted: 'too_large'` として列挙する。
 */
const MAX_UPLOAD_ATTACHMENT_BYTES = 1_500_000;

/**
 * The wire's text bound (the Jakarta `@Size` and `maxTextChars` agree).
 * The adapter's own `maxTextLength` truncates first but never widens past
 * the wire: a configured 40,000 meets the same deterministic 400 a
 * 32,001 does, so the clamp caps at what the wire admits.
 *
 * 日本語
 * 通信路のテキスト上限（Jakarta の `@Size` と `maxTextChars` が一致している）。アダプター自身の
 * `maxTextLength` が先に切り詰めるが、通信路の上限を超えて広げることはない: 40,000 と設定しても
 * 32,001 と同じく決定的に 400 になるので、通信路が受け付ける値で上限を抑える。
 */
const MAX_WIRE_TEXT_CHARS = 32_000;
// The envelope's byte line at the Harness, mirrored locally to keep this
// package free of core imports (managed-channel-operations.ts:36).
// Harness 側のエンベロープのバイト上限。このパッケージを core に依存させないためにローカルに複製している
// （managed-channel-operations.ts:36）。
const ENVELOPE_BYTE_LIMIT = 64 * 1024;
// Allowance of the envelope's JSON metadata around the text — identity,
// reply context, subject and attachment listings, plus escaping headroom (F2).
// テキストの周囲にあるエンベロープの JSON メタデータ — 識別情報、返信コンテキスト、件名、添付一覧 —
// とエスケープ用の余裕分として確保するバイト数（F2）。
const TEXT_ENVELOPE_OVERHEAD_BYTES = 4096;

// 【補足】マネージド版メールアダプター本体。主な状態:
// - running / ownershipLost: 稼働中フラグ、ロック喪失（他プロセスに所有権を奪われた）フラグ。
// - registeredGeneration: 制御プレーンに登録済みのアカウント世代。0 は「登録が失われたので再登録が必要」の目印。
// - instanceStalled: インスタンス単位の拒否が続いて新規受け付けを一時停止している状態。
// - pendingEvents: 処理中 UID → 投入用イベントのメモリキャッシュ（再起動後は IMAP から再構築）。
// 1 周期（tick）の流れ: openMailbox（必要時）→ poll（登録確認・未応答の再投入・新着の受け付け）
// → reportOrphanedOutbound（未報告の受領確認の再送）→ pullOutbox（返信の送信）。
export class ManagedEmailAdapter {
  readonly settings: EmailSettings;
  readonly policy: ManagedChannelPolicy;
  private readonly store: ManagedEmailStateStore;
  private readonly controlPlane: ManagedChannelControlPlane;
  private readonly deps: ManagedEmailAdapterDeps;
  private readonly log: (line: string) => void;
  private readonly pollLoop: boolean;
  private state?: ManagedEmailState;
  private imap?: ImapFlow;
  private smtp?: Transporter;
  private parse?: typeof simpleParser;
  private releaseLock?: () => Promise<void>;
  private running = false;
  private ownershipLost = false;
  private abort = new AbortController();
  private loop?: Promise<void>;
  /**
   * The account generation the control plane last acknowledged. An event
   * whose generation is not registered there is a poll-level registration
   * claim — re-register, then re-drive — never a per-message drop.
   *
   * 日本語
   * 制御プレーンが最後に承認したアカウント世代。そこに登録されていない世代のイベントは
   * ポーリング単位の登録の問題 — 再登録してから再送する — であって、メッセージ単位の破棄では決してない。
   */
  private registeredGeneration?: number;
  /**
   * Set when the persisted refusal streak passes the limit; gates the
   * search in poll(). In-memory only: a restart re-derives it from a
   * persisted held claim, so an epoch change that emptied pending
   * starts the new generation clean. True only while a held claim is
   * still pending: the claim can also leave without proving the
   * binding — dropped on a per-message verdict, settled by a replayed
   * answer, or un-rebuildable after a restart — and a stall that
   * outlived it would have no probe left to lift it.
   *
   * 日本語
   * 永続化された拒否の連続回数が上限を超えたときに設定され、poll() の検索を止める。メモリ上だけの値:
   * 再起動時は永続化された保持中（held）の占有から再導出されるので、pending を空にしたメールボックスの
   * 世代変更では新しい世代はクリーンに始まる。保持中の占有がまだ pending にある間だけ true:
   * 占有は結び付けの回復を証明せずに消えることもある — メッセージ単位の判定で破棄された、再送された応答で
   * 確定した、再起動後に再構築できなかった — ので、それより長く残った停止には、それを解除する検査手段が残らない。
   */
  private instanceStalled = false;

  // 【補足】設定を検証し、制御プレーンへ渡すポリシー（送信者方針・許可アドレス・ディスパッチモード）を組み立てる。
  // senderPolicy は disabled / open 以外（allowlist や未設定）をすべて allowlist として扱う（安全側に倒す）。
  // 状態ストアは destinationKey（登録 ID）ごとに別ファイルの台帳を使う（managed-state.ts 参照）。
  constructor(options: ManagedEmailAdapterOptions) {
    this.settings = emailSettings(options.config);
    const senderPolicy = resolvePrivatePolicy(options.config);
    this.policy = {
      adapter: 'email',
      senderPolicy:
        senderPolicy === 'disabled' || senderPolicy === 'open'
          ? senderPolicy
          : 'allowlist',
      allowedSenders: addressList(
        options.config['allowedUsers'],
        'allowedUsers',
      ),
      dispatchMode:
        options.config['dispatchMode'] === 'steer' ? 'steer' : 'followup',
    };
    this.store = new ManagedEmailStateStore(
      options.name,
      options.cwd,
      this.settings,
      options.controlPlane.destinationKey ?? '',
    );
    this.controlPlane = options.controlPlane;
    this.deps = options.deps;
    this.log =
      options.deps.log ?? ((line) => process.stderr.write(`${line}\n`));
    this.pollLoop = options.pollLoop ?? true;
  }

  // 【補足】`get` はゲッター（プロパティのように `adapter.stateFile` で読める。Java の getXxx() に相当）。
  get stateFile(): string {
    return this.store.file;
  }

  /** The current account generation, once connected. （接続後の現在のアカウント世代） */
  get generation(): number | undefined {
    return this.state?.generation;
  }

  // 【補足】起動処理。手順:
  // 1. メールボックスのディレクトリに排他ロック（レガシー版と共有）。ロック喪失時は ownershipLost にして停止。
  // 2. 台帳を読み込み、旧台帳（managed-state.json）の取り残しを検出。保持中の占有があれば停止状態を復元。
  // 3. パーサー・SMTP を準備し、IMAP を開く（openMailbox）。
  // 4. 兄弟台帳の世代最大値（high-water）に追いつくよう世代を修復（古い世代の占有は破棄）。
  // 5. 旧台帳の取り残しをログで報告し、制御プレーンに登録（ensureRegistered）。
  // 6. クラッシュ前に送信して受領確認が未報告のセグメントを報告（reportOrphanedOutbound）。
  // 7. 起動成功後に旧台帳を退避し、pollLoop が有効ならポーリングループを開始。
  // 失敗時は stop() と release() で後始末して例外を再送出する。
  async connect(): Promise<void> {
    if (this.running || this.releaseLock)
      throw new Error('Managed email adapter is already connected.');
    try {
      this.releaseLock = await this.deps.lock(this.store.directory, () => {
        // A reaped stale lock means a second owner won the mailbox: stop
        // rather than keep polling as its silent twin, and stop persisting —
        // an in-flight tick or the shutdown drain must not rewrite the state
        // file the new owner now holds (parity with DingTalk R7-2, #17173).
        //
        // 日本語
        // 古いロックが回収された（reaped）ということは、2 つ目の所有者がメールボックスを獲得したことを意味する:
        // その黙った双子としてポーリングを続けるのではなく停止し、永続化もやめる — 実行中の tick や
        // 終了時のドレインが、新しい所有者が保持する状態ファイルを書き換えてはならない（DingTalk R7-2 と同等、#17173）。
        this.ownershipLost = true;
        this.log(
          'Managed email state ownership was lost to another process; adapter stopped.',
        );
        this.stop();
      });
    } catch {
      throw new Error(
        'Email state is owned by another process; managed adapter not started.',
      );
    }
    try {
      const loaded = this.store.load();
      // The upgrade to per-registration ledgers strands the legacy
      // managed-state.json: make the drop explicit, never silent. Detect it
      // even when a keyed ledger already exists — a rollback to the
      // pre-upgrade build can stage fresh legacy claims after the upgrade. The
      // legacy ledger is not adopted — that would replay one registration's
      // pending into another. It is archived only once the start succeeds
      // (below), so a failed first start leaves the file for a rollback to
      // recover.
      //
      // 日本語
      // 登録ごとの台帳へのアップグレードは旧 managed-state.json を取り残す: その破棄を黙ってではなく明示する。
      // キー付き台帳が既にある場合でも検出する — アップグレード前のビルドへのロールバックが、アップグレード後に
      // 新しい旧形式の占有を準備し得るからである。旧台帳は採用しない — 採用すると、ある登録の pending を別の登録で
      // 再実行してしまう。退避は起動が成功してから（下で）行うので、最初の起動が失敗した場合はロールバックで
      // 回復できるようファイルは残る。
      const legacy = this.store.strandedLegacyLedger();
      this.state = loaded;
      // The stall flag is in-memory, so a restart zeroes it: derive the
      // stall from a persisted held claim, or the search re-opens behind
      // it and the mail the stall promised to keep is admitted to its
      // destruction. Keyed on a claim still pending, never a persisted
      // flag, so an epoch change that emptied pending starts the new
      // generation's stall clean.
      //
      // 日本語
      // 停止フラグはメモリ上にあるので再起動でゼロに戻る: 永続化された保持中の占有から停止状態を導出する。
      // そうしないと、その後ろで検索が再開され、停止が保持すると約束したメールが受理されて破棄されてしまう。
      // 永続化されたフラグではなく、まだ pending にある占有をキーにするので、pending を空にした世代変更では
      // 新しい世代の停止状態はクリーンに始まる。
      if (this.state?.pending.some((entry) => entry.held)) {
        this.instanceStalled = true;
        // A state file written before the streak persisted can hold a
        // claim with no count behind it: floor the streak past the
        // limit so the next verdict re-holds instead of dropping a
        // fresh message as a first occurrence.
        //
        // 日本語
        // 連続回数を永続化する前に書かれた状態ファイルには、回数の裏付けのない占有があり得る:
        // 連続回数を上限超えまで底上げし、次の判定で新しいメッセージを「初回」として破棄せず再保持させる。
        this.state.instanceRefusals = Math.max(
          this.state.instanceRefusals ?? 0,
          INSTANCE_REFUSAL_DROP_LIMIT + 1,
        );
        this.log(
          `Managed email stopped admitting for ${this.settings.address}: the instance's workspace binding is broken. Held mail is kept; check the instance's --workspace and --actor flags.`,
        );
      }
      this.parse = await this.deps.parse();
      this.smtp = await this.deps.createSmtp(this.settings);
      this.abort = new AbortController();
      this.running = true;
      this.registeredGeneration = undefined;
      await this.openMailbox();
      if (!this.running)
        throw new Error('Managed email adapter stopped during connection.');
      // openMailbox clamped a fresh or epoch-changed ledger to the durable
      // high-water before registering. A loaded ledger whose epoch already
      // matches can still lag the shared (tenant_id, channel_id) row — it missed
      // epoch changes another registration counted — so heal it here too. The
      // row is monotonic and >= every sibling generation, so when the high-water
      // sits above this ledger's generation its staged claims are already dead
      // (their generation can never be registered): drop them visibly — never
      // re-offer them at a raised generation, which would change their dedupe
      // key — and raise the counter, mirroring the epoch branch. An unreadable
      // generation source is named, not dropped silently. No cursor adoption.
      // openMailbox already named any unreadable generation source this start,
      // so the heal reads only the number (no second log line per start).
      //
      // 日本語
      // openMailbox は、新規または世代変更された台帳を、登録の前に永続的な最高値（high-water）まで引き上げた。
      // 世代が既に一致している読み込み済みの台帳でも、共有の (tenant_id, channel_id) 行より遅れていることが
      // あり得る — 別の登録が数えた世代変更を見逃した場合 — ので、ここでも修復する。その行は単調増加で
      // すべての兄弟の世代以上なので、最高値がこの台帳の世代より上にあるなら、準備済みの占有はすでに無効
      // （その世代が登録されることはない）: それらを目に見える形で破棄し — 上げた世代で再提示すると重複排除キーが
      // 変わってしまうので決してしない — カウンターを上げる（世代変更の分岐と同じ）。読めない世代の取得元は
      // 黙って落とさず名前を出す。カーソルの採用はしない。openMailbox がこの起動で読めない取得元を既に報告済みなので、
      // 修復は数値だけを読む（起動ごとに 2 行目のログを出さない）。
      const { generation: highWater } = this.store.highestSiblingGeneration();
      if (this.state && highWater > this.state.generation) {
        if (this.state.pending.length) {
          this.log(
            `Managed email account generation healed from ${this.state.generation} to ${highWater} to meet the shared control-plane row; ${this.state.pending.length} staged claim(s) of the old generation admit nothing further.`,
          );
          this.state.pending = [];
          this.state.instanceRefusals = 0;
          this.instanceStalled = false;
        }
        this.state.generation = highWater;
        this.persist();
      }
      // Report the stranded legacy now that the cursor is pinned, so the
      // offline-window clause consults the ACTUAL window: a fresh ledger pins to
      // the mailbox tip, and a quiescent upgrade whose tip equals the legacy
      // cursor skipped nothing — reporting a loss there would be a false alarm
      // on the common clean-shutdown path. The pending claims sit at/below the
      // legacy cursor (stranded once the cursor reaches it; always stranded on a
      // fresh upgrade). The offline window begins at legacy cursor + 1, so it is
      // skipped only when the pinned cursor is STRICTLY past it — at equality the
      // next poll admits that mail. These are reporting gates keyed on the
      // cursors, not on load-ness, so the retry after a failed first start (whose
      // ledger is already pinned to the tip) still reports; the cursor itself is
      // never seeded from the legacy.
      //
      // 日本語
      // カーソルが確定した今、取り残された旧台帳を報告する。これによりオフライン期間の文言が「実際の」期間を
      // 参照できる: 新しい台帳はメールボックスの末尾に固定されるので、末尾が旧カーソルと等しい静穏な
      // アップグレードでは何も読み飛ばしていない — そこで損失を報告すると、よくある正常終了の経路で誤報になる。
      // pending の占有は旧カーソル以下にある（カーソルがそこに達したら取り残される。新規アップグレードでは常に取り残される）。
      // オフライン期間は旧カーソル + 1 から始まるので、固定されたカーソルがそれを「厳密に」超えたときだけ
      // 読み飛ばされる — 等しければ次のポーリングがそのメールを受理する。これらは読み込みの有無ではなく
      // カーソルをキーにした報告条件なので、最初の起動に失敗した後の再試行（台帳は既に末尾に固定済み）でも報告される。
      // カーソル自体を旧台帳から初期化することは決してない。
      if (legacy) {
        const pendingLabel = legacy.readable ? legacy.pending : 'unknown';
        const outboundLabel = legacy.readable ? legacy.outbound : 'unknown';
        const cursor = legacy.lastUid;
        const pinned = this.state!.lastUid;
        const pendingStranded =
          loaded === undefined || (cursor !== undefined && pinned >= cursor);
        const offlineSkipped = cursor !== undefined && pinned > cursor;
        let consequence = '';
        if (!legacy.readable) {
          consequence =
            ' Its contents could not be read; restore or repair it before restarting — the account generation it carried is the only local copy, and any staged-but-unadmitted claims it held are stranded.';
        } else {
          if (legacy.pending > 0 && pendingStranded)
            consequence +=
              loaded === undefined
                ? ' Its staged-but-unadmitted claims are stranded; the fresh ledger starts at the current mailbox tip and does not re-fetch them.'
                : ` Its staged-but-unadmitted claims are stranded; this ledger's cursor (UID ${pinned}) is already past them, so they are not re-fetched.`;
          if (legacy.outbound > 0)
            consequence +=
              ' Its outbound segments with an unknown delivery status were dropped.';
          if (offlineSkipped)
            consequence += ` Mail between the legacy cursor (UID ${cursor}) and the pinned cursor (UID ${pinned}) was never listed and will not be admitted.`;
        }
        this.log(
          `Managed email upgraded to per-registration ledgers; the legacy ledger ${legacy.path} (${pendingLabel} pending, ${outboundLabel} outbound) is stranded and not replayed.${consequence}`,
        );
      }
      await this.ensureRegistered(this.state!);
      // Segments sent before a crash took their receipt: the provider may
      // hold them, so each is reported unknown — never sent again.
      // クラッシュ前に送信されたセグメントは受領確認を取得済み: プロバイダーがそれらを保持しているかもしれないので、
      // それぞれ unknown として報告し — 決して再送しない。
      await this.reportOrphanedOutbound();
      // A lock compromise can land during the awaits above. Re-check so
      // connect() rejects rather than resolving a healthy-looking start for a
      // stopped, deaf adapter the CLI would then park on.
      // 上の await の間にロックの侵害が起こり得る。再確認して、停止して何も聞いていないアダプターに対して
      // 健全に見える起動完了を返し、CLI がそこで待ち続ける、ということにならないよう connect() を reject させる。
      if (!this.running || this.ownershipLost)
        throw new Error('Managed email adapter stopped during connection.');
      // The start succeeded, so archive the reported legacy: a static legacy is
      // not re-announced on every later start, and a second registration of the
      // mailbox is not told the first registration's claims were its own. A
      // failed start above leaves it untouched for a rollback to recover; the
      // notice then simply repeats on the retry. An UNREADABLE legacy is kept in
      // place, not archived: the notice told the operator to repair it at that
      // path, and archiving would invalidate the instruction it printed.
      //
      // 日本語
      // 起動が成功したので、報告済みの旧台帳を退避する: 変化しない旧台帳を以後の起動のたびに再通知せず、
      // メールボックスの 2 つ目の登録に 1 つ目の登録の占有を自分のものだと伝えないためである。上で起動に
      // 失敗した場合はロールバックで回復できるよう手を付けず、再試行時に通知が繰り返されるだけになる。
      // 「読めない」旧台帳は退避せずその場に残す: 通知はそのパスで修復するよう運用者に伝えており、
      // 退避すると表示した指示が無効になってしまう。
      if (legacy && legacy.readable) {
        const archived = this.store.archiveStrandedLegacy();
        // The notice above names the legacy path, which this rename moves; name
        // the archived path too so an operator following the notice can still
        // find the preserved claims instead of hitting ENOENT.
        // 上の通知は旧台帳のパスを示しているが、このリネームでそれが移動する。退避先のパスも示し、
        // 通知に従った運用者が ENOENT に当たらず保存された占有を見つけられるようにする。
        if (archived) {
          this.log(
            `Managed email archived the legacy ledger to ${archived}; the claims it held are preserved there for inspection.`,
          );
        } else {
          this.log(
            `Managed email could not archive the legacy ledger ${legacy.path}; it remains in place and will be reported again on the next start.`,
          );
        }
      }
      if (this.pollLoop) this.loop = this.runLoop();
    } catch (error) {
      this.stop();
      await this.release();
      throw error;
    }
  }

  // 【補足】停止処理。ループ終了を待ち、制御プレーンへの切断通知を（失敗は無視して）済ませてから
  // ロックを解放する。順序が重要（下の英語コメント参照）。
  async disconnect(): Promise<void> {
    this.stop();
    await this.loop;
    // The remote close completes while this process still holds the
    // mailbox lock: freeing the lock first would let a replacement
    // register, and our delayed unfenced disconnect would then revoke
    // the fresh registration (R8 P1).
    //
    // 日本語
    // リモートの切断は、このプロセスがまだメールボックスのロックを保持している間に完了させる: 先にロックを
    // 解放すると後継プロセスが登録でき、こちらの遅れて届くフェンシングなしの切断がその新しい登録を
    // 取り消してしまう（R8 P1）。
    await this.controlPlane.disconnect().catch(() => undefined);
    await this.release();
  }

  /** One inbound poll and one outbound pull, for callers that drive the adapter. （アダプターを自分で駆動する呼び出し側向けの、受信ポーリング 1 回と送信取得 1 回） */
  async tick(): Promise<void> {
    if (!this.imap?.usable) await this.openMailbox();
    await this.poll();
    // A receipt whose HTTP answer died is re-driven from the persisted
    // outcome on every poll, not only at restart, so the window where
    // the ledger says unknown about a proven send stays far below the
    // claim lease.
    //
    // 日本語
    // HTTP 応答が失われた受領確認は、再起動時だけでなく毎回のポーリングで、永続化された結果から再送される。
    // これにより、台帳が「送信済みと証明された送信」を unknown と言っている時間が、占有のリース期間より十分短く保たれる。
    await this.reportOrphanedOutbound();
    await this.pullOutbox();
  }

  // 【補足】IMAP に接続してフォルダを読み取り専用で開き、状態を初期化または世代更新する。
  // - 状態が無い: 末尾（uidNext - 1）から開始する新しい台帳を作る。世代は max(1, 最高値)。
  // - UIDVALIDITY が変わった: 旧世代の処理中イベントを破棄し、世代を max(現世代+1, 最高値) に上げて再登録。
  private async openMailbox(): Promise<void> {
    const client = await this.deps.createImap(this.settings);
    this.imap = client;
    client.on('error', () => client.close());
    await client.connect();
    const mailbox = await client.mailboxOpen(this.settings.folder, {
      readOnly: true,
    });
    if (!this.running) {
      client.close();
      return;
    }
    const uidValidity = String(mailbox.uidValidity);
    // The control plane fences account_generation on a (tenant_id, channel_id)
    // row shared by every registration of the mailbox, so a ledger that missed
    // one or more epoch changes while down must jump to the durable high-water,
    // not merely +1, or its register is refused channel_generation_stale before
    // any later seed can heal it. Clamp both the fresh and the epoch generation
    // to it here, before this branch registers.
    //
    // 日本語
    // 制御プレーンは account_generation を、メールボックスのすべての登録が共有する (tenant_id, channel_id) 行で
    // フェンシングする。そのため停止中に 1 回以上の世代変更を見逃した台帳は、単に +1 ではなく永続的な最高値まで
    // 跳ばなければならない。さもないと、後の初期化で修復される前に、その登録は channel_generation_stale で拒否される。
    // 新規の世代と世代変更後の世代の両方を、この分岐が登録する前にここで最高値に引き上げる。
    const { generation: highWater, skipped } =
      this.store.highestSiblingGeneration();
    // Name every unreadable generation source here too: tick()/poll() re-enter
    // openMailbox without going through connect()'s own start path, so the
    // diagnostic must not live only in connect().
    // 読めない世代の取得元はここでもすべて名前を出す: tick()/poll() は connect() 自身の起動経路を通らずに
    // openMailbox に再入するので、この診断を connect() の中だけに置いてはならない。
    for (const path of skipped) {
      this.log(
        `Managed email could not read the generation source ${path}; its generation is not carried this start.`,
      );
    }
    if (!this.state) {
      this.state = {
        version: 1,
        uidValidity,
        generation: Math.max(1, highWater),
        lastUid: mailbox.uidNext - 1,
        pending: [],
        outbound: [],
        recent: [],
        routes: [],
      };
      this.persist();
      return;
    }
    if (this.state.uidValidity !== uidValidity) {
      // A mailbox epoch change is an account re-key: the old generation's
      // in-flight events cannot be re-fetched (their UIDs are gone), so
      // they are dropped visibly, and the next generation starts clean.
      // メールボックスの世代変更はアカウントの鍵の付け替えである: 旧世代の処理中イベントは再取得できない
      // （その UID は消えている）ので目に見える形で破棄し、次の世代はクリーンに始まる。
      if (this.state.pending.length) {
        this.log(
          `Managed email mailbox epoch changed with ${this.state.pending.length} in-flight event(s) of generation ${this.state.generation}; they admit nothing further.`,
        );
      }
      this.state = {
        ...this.state,
        uidValidity,
        generation: Math.max(this.state.generation + 1, highWater),
        lastUid: mailbox.uidNext - 1,
        instanceRefusals: 0,
        pending: [],
        recent: [],
      };
      this.persist();
      // The epoch change dropped every claim the stall held, so a stall
      // that kept gating the new epoch's search would wedge the mailbox
      // with nothing left to re-probe it: the streak starts clean.
      // 世代変更は停止が保持していた占有をすべて破棄したので、新しい世代の検索を止め続ける停止状態は、
      // 再検査する手段が何も残らないままメールボックスを詰まらせてしまう: 連続回数はクリーンに始める。
      this.instanceStalled = false;
      await this.ensureRegistered(this.state);
    }
  }

  // 【補足】現在の世代が未登録なら controlPlane.register() でアカウント（メールアドレス + 世代 + ポリシー）を登録する。
  // 登録済みならすぐ戻る（冪等）。失敗時はログを出して例外を再送出し、次のポーリングで再試行させる。
  private async ensureRegistered(state: ManagedEmailState): Promise<void> {
    if (this.registeredGeneration === state.generation) return;
    try {
      await this.controlPlane.register({
        platform: 'email',
        accountId: this.settings.address,
        accountGeneration: state.generation,
        policy: this.policy,
      });
      this.registeredGeneration = state.generation;
    } catch (error) {
      const status = (error as { status?: unknown }).status;
      // A 4xx verdict is a refusal, not an unanswered answer: say so
      // before throwing, or the log claims the exact opposite of a
      // deterministic 409.
      // 4xx の判定は「応答がなかった」のではなく拒否である: 例外を投げる前にそう明記しないと、ログが
      // 決定的な 409 とは正反対のことを主張してしまう。
      this.log(
        typeof status === 'number' && status >= 400 && status < 500
          ? `Managed email register of generation ${state.generation} was refused (${status}): ${String(error)}`
          : `Managed email register of generation ${state.generation} did not answer; the next poll re-drives it: ${String(error)}`,
      );
      throw error;
    }
  }

  private persist(): void {
    // Once the lock is compromised the state file belongs to another process;
    // never rewrite it, even from an in-flight tick's post-await persist.
    // ロックが侵害されたら状態ファイルは別プロセスのもの: 実行中の tick の await 後の永続化であっても決して書き換えない。
    if (this.ownershipLost) return;
    if (!this.state) throw new Error('Managed email state is unavailable.');
    this.store.save(this.state);
  }

  // 【補足】ポーリングループ（pollLoop 有効時）。tick() を繰り返し、失敗時は IMAP を閉じて次周で再接続する
  // （lastUid を進めないので未処理メールは失われない）。pollInterval の待機は abort で即中断できる。
  private async runLoop(): Promise<void> {
    try {
      while (this.running) {
        try {
          await this.tick();
        } catch (error) {
          if (this.running) {
            this.log(
              `Managed email polling failed; reconnecting without advancing unhandled mail: ${String(error)}`,
            );
            this.imap?.close();
          }
        }
        if (this.running)
          await delay(this.settings.pollInterval, undefined, {
            signal: this.abort.signal,
          }).catch(() => {});
      }
    } finally {
      // Ownership is never the run loop's to hand back: disconnect()
      // completes the remote close while this process still holds it, and
      // releases only after — otherwise a replacement can register while
      // the old owner's unfenced disconnect is still on the wire (R10).
      //
      // 日本語
      // 所有権を手放すのは決して実行ループの役目ではない: disconnect() は、このプロセスがまだ所有権を
      // 保持している間にリモートの切断を完了させ、その後でだけ解放する — さもないと、古い所有者の
      // フェンシングなしの切断がまだ通信中のうちに後継が登録できてしまう（R10）。
      this.stop();
    }
  }

  // 【補足】1 回分の受信ポーリング。レガシー版 EmailChannel.poll() と同じ UID 走査に加え、
  // 1. 登録の確認（ensureRegistered）→ 2. 応答が失われた処理中イベントの再投入（resubmitPending）を先に行い、
  // 3. 停止中（instanceStalled）や処理中が上限なら新着を検索しない。
  // 4. 受け付け中に登録拒否（registeredGeneration === 0）や停止が起きたら、lastUid をそこで止めて戻る。
  private async poll(): Promise<void> {
    const client = this.imap;
    const state = this.state;
    if (!client || !state) return;
    const mailbox = await client.status(this.settings.folder, {
      uidNext: true,
      uidValidity: true,
      messages: true,
    });
    if (
      !mailbox ||
      !Number.isSafeInteger(mailbox.uidNext) ||
      !mailbox.uidNext ||
      !mailbox.uidValidity
    )
      throw new Error('Email mailbox status is unavailable.');
    if (String(mailbox.uidValidity) !== state.uidValidity) {
      client.close();
      await this.openMailbox();
      return;
    }
    // Registration first: an event whose generation the control plane
    // never admitted is re-driven only once the server knows the account.
    // 登録が先: 制御プレーンが一度も受理していない世代のイベントは、サーバーがアカウントを知ってからでないと再送しない。
    await this.ensureRegistered(state);
    // In-flight events first: an admission whose answer was lost is
    // re-driven before any new mail, so the journal sees them in order.
    // 処理中のイベントが先: 応答が失われた受理は新しいメールより前に再送されるので、ジャーナルは順序どおりに受け取る。
    await this.resubmitPending();
    const upper = mailbox.uidNext - 1;
    // A stalled instance binding leaves the search at lastUid while it
    // holds a claim: the mail above it is re-searched once the held
    // claim's re-drive proves the binding answers again, never admitted
    // to its destruction meanwhile. The flag is true only while a held
    // claim is still pending — liftStallWhenNothingHeld clears it the
    // moment the claim leaves without proving the binding — and the
    // streak, still above the limit, re-holds the next instance-scoped
    // refusal without an extra drop.
    //
    // 日本語
    // インスタンスの結び付けが停止している間、占有を保持している限り検索は lastUid に留まる: その上のメールは、
    // 保持中の占有の再送で結び付けの回復が証明されたら再検索され、その間に受理されて破棄されることは決してない。
    // このフラグは保持中の占有がまだ pending にある間だけ true — 占有が結び付けを証明せずに消えた瞬間に
    // liftStallWhenNothingHeld が解除する — で、まだ上限を超えている連続回数により、次のインスタンス単位の
    // 拒否は余分な破棄なしに再保持される。
    if (
      upper <= state.lastUid ||
      state.pending.length >= MANAGED_PENDING_LIMIT ||
      this.instanceStalled
    )
      return;
    const found = await client.search(
      { uid: `${state.lastUid + 1}:${upper}` },
      { uid: true },
    );
    if (!found) throw new Error('Email UID search failed.');
    const uids = found
      .filter((uid) => uid > state.lastUid && uid <= upper)
      .sort((a, b) => a - b)
      .slice(0, 100);
    const batchEnd = uids.length === 100 ? uids[uids.length - 1] : upper;
    const messages = uids.length
      ? await client.fetchAll(uids, { uid: true, size: true }, { uid: true })
      : [];
    for (const message of messages.sort((a, b) => a.uid - b.uid)) {
      if (!this.running || state.pending.length >= MANAGED_PENDING_LIMIT)
        return;
      if (message.uid <= state.lastUid || message.uid > upper) continue;
      await this.admit(message.uid, message.size);
      // A registration refusal reset the generation, or the instance
      // stall engaged: no further submit converges this tick. Return —
      // never break: lastUid must stay at the last admitted message so
      // the next poll re-searches the rest.
      // 登録拒否で世代がリセットされたか、インスタンスの停止が発動した: この tick ではこれ以上の投入は収束しない。
      // break ではなく return する: 次のポーリングが残りを再検索できるよう、lastUid は最後に受理したメッセージに留めておく必要がある。
      if (this.registeredGeneration === 0 || this.instanceStalled) return;
    }
    if (this.running) {
      state.lastUid = batchEnd;
      this.persist();
    }
  }

  // 【補足】メール解析（email-channel.ts の EmailChannel.parsed() と同じ処理・同じ上限）。
  private async parsed(source: Buffer): Promise<ParsedMail> {
    const options = {
      skipHtmlToText: false,
      skipTextToHtml: true,
      skipImageLinks: true,
      maxHtmlLengthToParse: this.settings.maxMessageBytes,
      keepDeliveryStatus: true,
    };
    const mail = await this.parse!(source, options);
    if (!mail.text && mail.html) {
      const { convert } = await import('html-to-text');
      mail.text = convert(mail.html.slice(0, this.settings.maxMessageBytes), {
        wordwrap: false,
        limits: {
          maxInputLength: this.settings.maxMessageBytes,
          maxDepth: 64,
          maxChildNodes: 10000,
        },
      });
    }
    return mail;
  }

  // 【補足】送信者方針による判定。disabled は全拒否、open は全許可、それ以外は許可リストに含まれるかで判定。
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

  // 【補足】1 通のメールを受け付ける。送信者判定・重複排除・本文の再確認まではレガシー版 admit() と同じ。
  // 違いは、添付を一時ファイルに保存せず base64 でイベントに含め（上限は通信路の制約で抑える）、
  // ManagedInboundEvent を組み立てて、状態（routes / recent / pending / lastUid）を永続化した後に
  // submit() で制御プレーンへ投入する点。eventId は "UIDVALIDITY:UID" で、再投入時の冪等キーになる。
  private async admit(uid: number, size: number | undefined): Promise<void> {
    const state = this.state!;
    const skip = () => {
      if (this.running) {
        state.lastUid = uid;
        this.persist();
      }
    };
    if (!size || size > this.settings.maxMessageBytes) {
      skip();
      return;
    }
    const header = await this.imap!.fetchOne(
      uid,
      { headers: true },
      { uid: true },
    );
    if (!this.running) return;
    if (
      !header ||
      !header.headers ||
      header.uid !== uid ||
      header.headers.length > 64 * 1024
    ) {
      skip();
      return;
    }
    let mail: ParsedMail;
    try {
      mail = await this.parsed(header.headers);
    } catch {
      skip();
      return;
    }
    const sender = acceptedHeaderSender(mail, this.settings.address);
    if (!sender || !this.senderAllowed(sender)) {
      skip();
      return;
    }
    // The Legacy dedupe window: one (sender, Message-ID) is one message
    // even when the store delivers it under two UIDs.
    // レガシー版と同じ重複排除ウィンドウ: ストアが同じメールを 2 つの UID で届けても、(送信者, Message-ID) が同じなら 1 通とみなす。
    const identity = mail.messageId
      ? digest(`${sender}\0${mail.messageId}`)
      : undefined;
    if (identity && state.recent.includes(identity)) {
      skip();
      return;
    }
    const source = await this.imap!.fetchOne(
      uid,
      { source: { start: 0, maxLength: this.settings.maxMessageBytes + 1 } },
      { uid: true },
    );
    if (!this.running) return;
    if (
      !source ||
      source.uid !== uid ||
      !source.source ||
      source.source.length > this.settings.maxMessageBytes
    ) {
      skip();
      return;
    }
    try {
      mail = await this.parsed(source.source);
    } catch {
      skip();
      return;
    }
    if (
      acceptedHeaderSender(mail, this.settings.address) !== sender ||
      mail.attachments.some((attachment) =>
        /^(message\/|text\/calendar)/i.test(attachment.contentType),
      )
    ) {
      skip();
      return;
    }
    const eventId = `${state.uidValidity}:${uid}`;
    const route = replyRoute(
      mail,
      sender,
      eventId,
      state.routes,
      this.store.directory,
    );
    const text = this.fitInboundText(mail.text ?? '');
    const attachments = mail.attachments
      .slice(0, 16)
      .filter(
        (part) =>
          part.size <=
          Math.min(
            this.settings.maxAttachmentBytes,
            MAX_UPLOAD_ATTACHMENT_BYTES,
          ),
      )
      .map((part) => ({
        fileName: (part.filename ?? 'attachment')
          .replace(/[\r\n\0]/g, '')
          .slice(0, 128),
        mimeType: part.contentType,
        bytesBase64: part.content.toString('base64'),
      }));
    if (!text && !attachments.length) {
      skip();
      return;
    }
    const event: ManagedInboundEvent = {
      accountGeneration: state.generation,
      platformEventId: eventId,
      semanticRevision: 1,
      scope: {
        kind: 'chat_thread',
        senderId: null,
        chatId: sender,
        threadId: route.threadId,
      },
      senderId: sender,
      chatId: sender,
      threadId: route.threadId,
      subject: route.subject,
      text,
      attachments,
      replyContext: {
        to: sender,
        threadId: route.threadId,
        parent: route.parent,
        references: route.references,
        subject: route.subject,
      },
    };
    // The durable claim precedes the admission: a crash from here on
    // re-drives the same event, which the control plane answers by its
    // identity.
    // 永続的な占有を受理より先に行う: ここから先でクラッシュしても同じイベントが再送され、
    // 制御プレーンはその識別子に基づいて応答する（冪等）。
    state.routes = [
      ...state.routes.filter(
        (entry) => entry.threadId !== route.threadId || entry.sender !== sender,
      ),
      route,
    ].slice(-256);
    if (identity) state.recent = [...state.recent, identity].slice(-1024);
    state.pending.push({ uid, eventId });
    state.lastUid = uid;
    this.persist();
    await this.submit(uid, event);
  }

  // 【補足】エラーが「登録の喪失」（404 channel_not_found、409 channel_generation_unregistered /
  // channel_disconnected）かを判定する。これらはメッセージの問題ではなく再登録で治るので、メッセージを破棄しない。
  // `(error as { status?: unknown }).status` は unknown 型のエラーから任意のプロパティを安全に読むための型アサーション。
  private isRegistrationRefusal(error: unknown): boolean {
    const status = (error as { status?: unknown }).status;
    const code = (error as { code?: unknown }).code;
    return (
      (status === 404 && code === CHANNEL_NOT_FOUND) ||
      (status === 409 &&
        (code === 'channel_generation_unregistered' ||
          code === 'channel_disconnected'))
    );
  }

  // 【補足】イベントを制御プレーンへ投入し、結果に応じて占有を処理する。分岐:
  // 1. 成功: pending から外す。保持中の占有が「新規に」受理されたなら拒否連続回数をリセットし停止を解除。
  //    再送の応答（replayed）は以前の受理の冪等な返答なのでログだけ出す。
  // 2. 登録の喪失: registeredGeneration = 0 にし、イベントをキャッシュして次のポーリングで再登録・再送。
  // 3. インスタンス単位の拒否（INSTANCE_SCOPED_REFUSALS）: 連続回数を加算し、上限超過または保持中なら
  //    占有を held にして永続化し、ポーリングを停止（メールを破棄せず保持）。
  // 4. その他の決定的な拒否（400/403/409、分類済みコードの 404）: メッセージを破棄（ログに記録）。
  // 5. それ以外（タイムアウト・5xx・未分類の 404 など）: 応答なしとみなし、占有を残して次回再送。
  private async submit(uid: number, event: ManagedInboundEvent): Promise<void> {
    const state = this.state!;
    try {
      const admitted = await this.controlPlane.submitInbound(event);
      // The marker of the settling claim, captured before it leaves
      // pending: the held claim's fresh admission is the one proof the
      // instance's workspace binding answers again, so only it resets
      // the drop streak and lifts the stall, and the next poll's search
      // resumes above lastUid. Any other fresh admission resolves its
      // workspace through an existing binding row, which the broken
      // binding never decided, and a replayed answer is the idempotent
      // echo of an earlier admission: neither proves the binding, so
      // neither re-grants the episode's sacrifice (R10-1). A replay can
      // still settle the held claim itself — the admission whose own
      // answer was lost — and with nothing held the stall lifts, while
      // the streak stands.
      //
      // 日本語
      // 確定しようとしている占有の目印を、pending から外す前に取得しておく: 保持中の占有の「新規の」受理こそが、
      // インスタンスのワークスペースの結び付けが再び応答することの唯一の証明なので、それだけが破棄の連続回数を
      // リセットして停止を解除し、次のポーリングの検索が lastUid より上から再開される。それ以外の新規受理は、
      // 壊れた結び付けが決めたものではない既存の結び付け行を通じてワークスペースを解決しているし、再送の応答は
      // 以前の受理の冪等な反響にすぎない: どちらも結び付けを証明しないので、どちらもその状況の犠牲枠を再付与しない（R10-1）。
      // それでも再送は保持中の占有そのもの — 自身の応答が失われた受理 — を確定させることがあり、保持中のものが
      // 無くなれば停止は解除されるが、連続回数はそのまま残る。
      const wasHeld = state.pending.some(
        (entry) => entry.uid === uid && entry.held === true,
      );
      state.pending = state.pending.filter((entry) => entry.uid !== uid);
      if (!admitted.replayed && wasHeld) {
        state.instanceRefusals = 0;
        if (this.instanceStalled) {
          this.instanceStalled = false;
          this.log(
            `Managed email admission for ${this.settings.address} resumed; the instance's workspace answers again.`,
          );
        }
      } else {
        this.liftStallWhenNothingHeld();
      }
      this.persist();
      if (admitted.replayed) {
        this.log(
          `Managed email event ${event.platformEventId} was already admitted as ${admitted.inputId}.`,
        );
      }
    } catch (error) {
      const status = (error as { status?: unknown }).status;
      const code = (error as { code?: unknown }).code;
      if (this.isRegistrationRefusal(error)) {
        // The server lost our registration (a restart, a wipe) or an
        // unfenced disconnect flipped the instance under this adapter: a
        // fresh register is the only heal of `connected`, so that is a
        // poll-level claim — re-register before the next drive, never a
        // per-message drop. It is a refusal, not an unanswered answer:
        // say so, and keep the event so the re-drive never rebuilds it.
        //
        // 日本語
        // サーバーがこちらの登録を失った（再起動、消去）か、フェンシングなしの切断でこのアダプターの下の
        // インスタンスが切り替わった: `connected` を治すのは新たな登録だけなので、これはポーリング単位の問題 —
        // 次の送信の前に再登録する — であって、メッセージ単位の破棄では決してない。応答がなかったのではなく拒否なので
        // そう明記し、再送時に再構築しなくて済むようイベントを保持しておく。
        this.registeredGeneration = 0;
        this.log(
          `Managed email admission of ${event.platformEventId} was refused as not registered (${String(status)} ${String(code)}); the next poll re-registers and re-drives it.`,
        );
        this.pendingEvents.set(uid, event);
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
          const entry = state.pending.find((pending) => pending.uid === uid);
          if (
            entry?.held ||
            state.instanceRefusals > INSTANCE_REFUSAL_DROP_LIMIT
          ) {
            // Instance-scoped, so every message meets the verdict
            // identically and no retry heals it: the claim is held and
            // the poll stalls — the mail above lastUid stays
            // re-searchable — instead of dropping every inbound message
            // behind one routine log line while the channel reports
            // connected. The held claim's re-drive is the probe that
            // lifts the stall once the binding answers again.
            //
            // 日本語
            // インスタンス単位なので、すべてのメッセージが同じ判定を受け、再試行で治ることはない: チャンネルが
            // 接続中と報告している間にありふれたログ 1 行を残してすべての受信メッセージを破棄するのではなく、
            // 占有を保持してポーリングを停止する — lastUid より上のメールは再検索可能なまま残る。
            // 保持中の占有の再送が検査手段となり、結び付けが再び応答したら停止を解除する。
            this.pendingEvents.set(uid, event);
            if (!entry?.held) {
              // Persist the hold with the claim: the marker re-arms the
              // in-memory stall flag after a restart, and the claim
              // itself never drops while it is set — the mail the stall
              // promised to keep.
              // 保持状態を占有と一緒に永続化する: この目印が再起動後にメモリ上の停止フラグを再設定し、
              // これが設定されている間は占有自体が破棄されることはない — 停止が保持すると約束したメールである。
              state.pending = state.pending.map((pendingEntry) =>
                pendingEntry.uid === uid
                  ? { ...pendingEntry, held: true }
                  : pendingEntry,
              );
              this.persist();
            }
            if (!this.instanceStalled) {
              this.instanceStalled = true;
              this.log(
                `Managed email stopped admitting for ${this.settings.address}: every message is refused with ${status} ${String(code)}, so the workspace this channel instance binds to is gone, drained, or unreadable by its actor; check the instance's --workspace and --actor flags. Held mail is kept and admission resumes once the workspace answers.`,
              );
            }
            return;
          }
        }
        // A deterministic refusal (a failing body, a closed actor scope, a
        // dead route or generation, a route session or workspace gone
        // under a live instance): re-driving the identical event can
        // never converge, and a claim that outlives the pending limit
        // would stall the whole mailbox, so the event is dropped visibly
        // instead. A 404 drops only on a classified code: the
        // instance-gone one is the registration claim above, and an
        // unrecognized one says nothing about the mail, so it falls
        // through to the re-drive like a lost answer or a reset
        // listener.
        //
        // 日本語
        // 決定的な拒否（本文の不備、閉じたアクタースコープ、無効なルートや世代、稼働中のインスタンスの下で
        // ルートのセッションやワークスペースが消えた）: 同一のイベントを再送しても決して収束せず、pending の上限より
        // 長く残る占有はメールボックス全体を止めてしまうので、代わりにイベントを目に見える形で破棄する。
        // 404 は分類済みのコードの場合だけ破棄する: インスタンス消失のものは上の登録の問題であり、認識できないものは
        // メールについて何も語らないので、応答の喪失やリスナーのリセットと同様に再送へ回す。
        this.log(
          `Managed email admission of ${event.platformEventId} was refused (${status}); the message is skipped.`,
        );
        state.pending = state.pending.filter((entry) => entry.uid !== uid);
        this.pendingEvents.delete(uid);
        this.liftStallWhenNothingHeld();
        this.persist();
        return;
      }
      // The claim stays pending with its event; the next poll re-drives it.
      // 占有はイベントとともに pending に残り、次のポーリングが再送する。
      this.log(
        `Managed email admission of ${event.platformEventId} did not answer; it will be re-driven: ${String(error)}`,
      );
      this.pendingEvents.set(uid, event);
    }
  }

  // 【補足】UID → 投入用イベントのキャッシュ（メモリ上のみ）。再起動で失われた場合は rebuildEvent() で再構築する。
  // TS ではクラスのフィールド宣言をメソッドの間に書いてもよい（初期化はコンストラクタ実行時）。
  private readonly pendingEvents = new Map<number, ManagedInboundEvent>();

  /**
   * The stall exists to be lifted by the held claim's probe: when the
   * last held claim leaves without proving the binding — dropped on a
   * per-message verdict, settled by a replayed answer, or un-rebuildable
   * after a restart — no probe remains, and a flag kept armed would gate
   * every later poll to a single admit and pin settled events in the
   * cache behind resubmitPending's stall return. The refusal streak is
   * NOT reset here: only the held claim's fresh admission proves the
   * binding (R10-1), so the next instance-scoped refusal re-holds
   * without paying a new first-occurrence drop (R7-1).
   *
   * 日本語
   * 停止は保持中の占有の検査によって解除されるために存在する: 最後の保持中の占有が結び付けを証明せずに
   * 消えた — メッセージ単位の判定で破棄された、再送された応答で確定した、再起動後に再構築できなかった —
   * ときは検査手段が残らず、フラグを立てたままにすると以後のポーリングを 1 件の受け付けに制限し続け、
   * resubmitPending の停止時の return の後ろで確定済みイベントをキャッシュに留めてしまう。
   * 拒否の連続回数はここではリセット「しない」: 結び付けを証明するのは保持中の占有の新規受理だけ（R10-1）なので、
   * 次のインスタンス単位の拒否は新たな初回破棄を払わずに再保持する（R7-1）。
   */
  private liftStallWhenNothingHeld(): void {
    if (
      this.instanceStalled &&
      !this.state!.pending.some((entry) => entry.held === true)
    ) {
      this.instanceStalled = false;
      this.log(
        `Managed email admission for ${this.settings.address} resumed; no claim remains held, and the refusal streak still stands for the next instance-scoped refusal.`,
      );
    }
  }

  // 【補足】pending に残っている（応答が失われた・再起動前の）イベントを再投入する。
  // キャッシュに無ければ IMAP から再構築し、再構築できなければ占有を破棄。投入後も pending に残っていれば
  // SUBMIT_RETRY_MS 待ってから次へ（サーバーへの連打を避ける）、確定したらキャッシュから消す。
  private async resubmitPending(): Promise<void> {
    const state = this.state!;
    // Probe held claims first: the stall lifts only on a held claim's
    // fresh admission, and the held entry is always the last push (the
    // admit that armed the stall), so push order lets an earlier claim
    // whose answer never comes shadow the one probe per poll — wedging
    // the mailbox across restarts (R9-1). The sort is stable: unheld
    // claims keep their uid order.
    //
    // 日本語
    // 保持中の占有を先に検査する: 停止は保持中の占有の新規受理でしか解除されず、保持中のエントリは常に最後に
    // push されたもの（停止を発動させた受け付け）なので、push 順のままだと、応答が返ってこない先行の占有が
    // ポーリングごとに 1 回の検査を覆い隠し — 再起動をまたいでメールボックスを詰まらせてしまう（R9-1）。
    // ソートは安定ソートなので、保持中でない占有は uid の順を保つ。
    // 【補足】`Number(true)` は 1、`Number(false)` は 0。b - a の降順で held な要素が先頭に来る。
    for (const entry of [...state.pending].sort(
      (a, b) => Number(b.held === true) - Number(a.held === true),
    )) {
      if (!this.running) return;
      let event = this.pendingEvents.get(entry.uid);
      if (event === undefined) {
        // A restart: re-fetch the immutable platform copy and rebuild the
        // same event; a message gone from the store leaves a visible gap.
        // 再起動の場合: 変更不能なプラットフォーム側のコピーを再取得して同じイベントを再構築する。
        // ストアから消えたメッセージは目に見える欠落として残す。
        event = await this.rebuildEvent(entry.uid);
        if (event === undefined) {
          this.log(
            `Managed email event ${entry.eventId} can no longer be rebuilt from the platform copy; its claim drops.`,
          );
          state.pending = state.pending.filter(
            (pending) => pending.uid !== entry.uid,
          );
          this.liftStallWhenNothingHeld();
          this.persist();
          continue;
        }
      }
      await this.submit(entry.uid, event);
      // A registration refusal reset the generation, or the instance
      // stall engaged: no further submit converges this tick — the next
      // poll re-registers or re-probes, then re-drives. The stall also
      // skips the retry delay: one probe per poll is what lifts it.
      // 登録拒否で世代がリセットされたか、インスタンスの停止が発動した: この tick ではこれ以上の投入は収束しない —
      // 次のポーリングが再登録または再検査してから再送する。停止中は再試行の待機も省く: 停止を解除するのはポーリングごとの 1 回の検査である。
      if (this.registeredGeneration === 0 || this.instanceStalled) return;
      if (state.pending.some((pending) => pending.uid === entry.uid)) {
        await delay(SUBMIT_RETRY_MS, undefined, {
          signal: this.abort.signal,
        }).catch(() => {});
      } else {
        this.pendingEvents.delete(entry.uid);
      }
    }
  }

  // 【補足】再起動後などキャッシュが無いとき、IMAP から同じ UID のメールを再取得して同じイベントを組み立て直す
  // （admit() と同じ変換。eventId も同じなので制御プレーン側で重複にならない）。送信者が現在の方針で
  // 許可されない、または禁止された添付がある場合は undefined を返し、呼び出し側が占有を破棄する。
  private async rebuildEvent(
    uid: number,
  ): Promise<ManagedInboundEvent | undefined> {
    const state = this.state!;
    const source = await this.imap!.fetchOne(
      uid,
      { source: { start: 0, maxLength: this.settings.maxMessageBytes + 1 } },
      { uid: true },
    );
    if (
      !source ||
      source.uid !== uid ||
      !source.source ||
      source.source.length > this.settings.maxMessageBytes
    )
      return undefined;
    const mail = await this.parsed(source.source);
    const sender = acceptedHeaderSender(mail, this.settings.address);
    if (!sender) return undefined;
    const eventId = `${state.uidValidity}:${uid}`;
    if (!this.senderAllowed(sender)) {
      // The policy moved on since the claim: the pending event drops
      // visibly rather than drive a Session the current policy forbids.
      // 占有の後でポリシーが変わった: 現在のポリシーが禁じる Session を動かすのではなく、処理中のイベントを目に見える形で破棄する。
      this.log(
        `Managed email event ${eventId} is refused by the current sender policy; its claim drops.`,
      );
      return undefined;
    }
    if (
      mail.attachments.some((attachment) =>
        /^(message\/|text\/calendar)/i.test(attachment.contentType),
      )
    ) {
      return undefined;
    }
    const route = replyRoute(
      mail,
      sender,
      eventId,
      state.routes,
      this.store.directory,
    );
    return {
      accountGeneration: state.generation,
      platformEventId: eventId,
      semanticRevision: 1,
      scope: {
        kind: 'chat_thread',
        senderId: null,
        chatId: sender,
        threadId: route.threadId,
      },
      senderId: sender,
      chatId: sender,
      threadId: route.threadId,
      subject: route.subject,
      text: this.fitInboundText(mail.text ?? ''),
      attachments: mail.attachments
        .slice(0, 16)
        .filter(
          (part) =>
            part.size <=
            Math.min(
              this.settings.maxAttachmentBytes,
              MAX_UPLOAD_ATTACHMENT_BYTES,
            ),
        )
        .map((part) => ({
          fileName: (part.filename ?? 'attachment')
            .replace(/[\r\n\0]/g, '')
            .slice(0, 128),
          mimeType: part.contentType,
          bytesBase64: part.content.toString('base64'),
        })),
      replyContext: {
        to: sender,
        threadId: route.threadId,
        parent: route.parent,
        references: route.references,
        subject: route.subject,
      },
    };
  }

  /**
   * F2: a multibyte input can sit under the character line yet overflow
   * the Harness's 64 KiB *byte* envelope at submit. Clamp by bytes with a
   * code-point cut, mirroring the character cap's own silent slice — so an
   * in-bound email is admitted truncated instead of refused deterministically.
   *
   * 日本語
   * F2: マルチバイトの入力は文字数の上限内にあっても、投入時に Harness の 64 KiB の「バイト」エンベロープを
   * 超えることがある。文字数上限の黙った切り詰めと同様に、コードポイント境界で切ってバイト数で制限する —
   * これにより上限を超えたメールは決定的に拒否されるのではなく、切り詰められて受理される。
   * 【補足】UTF-8 の継続バイトは上位 2 ビットが 10（`& 0xc0 === 0x80`）なので、切断位置が継続バイトの間は
   * 後退させ、文字の途中で切らないようにしている。
   */
  private fitInboundText(text: string): string {
    const bounded = boundedText(
      text,
      Math.min(this.settings.maxTextLength, MAX_WIRE_TEXT_CHARS),
    );
    const byteLimit = ENVELOPE_BYTE_LIMIT - TEXT_ENVELOPE_OVERHEAD_BYTES;
    if (Buffer.byteLength(bounded, 'utf8') <= byteLimit) return bounded;
    const bytes = Buffer.from(bounded, 'utf8');
    let end = byteLimit;
    while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
    return bytes.subarray(0, end).toString('utf8');
  }

  // 【補足】台帳に残っている送信セグメント（受領確認が未報告のもの）を制御プレーンに報告する。
  // 受領確認が保存済みならそれを再送し、無ければ unknown として報告する（再送信は決してしない）。
  // 登録喪失なら次回に回し、決定的な拒否なら破棄、それ以外のエラーは例外として tick を失敗させる。
  private async reportOrphanedOutbound(): Promise<void> {
    const state = this.state!;
    for (const entry of [...state.outbound]) {
      // A segment whose send produced a persisted receipt replays that
      // receipt — the control plane may already hold it (its answer was
      // lost) and settles idempotently. Only a segment whose send never
      // produced an outcome settles unknown.
      // 送信によって受領確認が永続化されたセグメントはその受領確認を再送する — 制御プレーンが既にそれを
      // 持っている（その応答が失われた）可能性があり、冪等に確定する。送信が結果を一度も生まなかったセグメントだけが unknown で確定する。
      try {
        await this.controlPlane.receipt(
          entry.deliveryId,
          entry.receipt ?? { outcome: 'unknown' },
        );
      } catch (error) {
        const status = (error as { status?: unknown }).status;
        const code = (error as { code?: unknown }).code;
        // The instance row is gone — the same poll-level registration
        // claim the submit and claim routes arm. Keep the entry and reset
        // the generation: the next poll re-registers first, the re-driven
        // receipt then settles or meets the deterministic drop below, and
        // this tick's pull still runs.
        // インスタンスの行が消えている — 投入や占有の経路が発動させるのと同じ、ポーリング単位の登録の問題。
        // エントリを残して世代をリセットする: 次のポーリングがまず再登録し、再送された受領確認はそこで確定するか
        // 下の決定的な破棄に当たる。この tick の取得（pull）はそのまま実行される。
        if (this.isRegistrationRefusal(error)) {
          this.registeredGeneration = 0;
          this.log(
            `Managed email receipt for ${entry.deliveryId} was refused as not registered (${String(status)} ${String(code)}); it re-drives after the next poll re-registers.`,
          );
          return;
        }
        // A deterministic refusal (the route Session closed, the delivery
        // is unknown to the control plane) never converges on re-drive, and
        // a held entry runs before every outbox pull: it would stall every
        // later delivery and fail the next connect. Drop it visibly; the
        // lease reconciler records the delivery unknown.
        // 決定的な拒否（ルートの Session が閉じた、配信を制御プレーンが知らない）は再送しても決して収束せず、
        // 残ったエントリはすべての送信箱の取得の前に実行されるので、以後のすべての配信を止め、次の接続も失敗させてしまう。
        // 目に見える形で破棄する。リース調停処理（lease reconciler）がその配信を unknown として記録する。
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
          `Managed email receipt for ${entry.deliveryId} was refused (${String(status)}); it is dropped.`,
        );
      }
      state.outbound = state.outbound.filter(
        (candidate) => candidate !== entry,
      );
      this.persist();
    }
  }

  // 【補足】制御プレーンから送信待ちの配信を最大 CLAIM_BATCH 件占有して取り出し、順に send() する。
  // 登録喪失による拒否ならこの回の取得はスキップし、次のポーリングで再登録してから再開する。
  private async pullOutbox(): Promise<void> {
    if (!this.running || !this.state) return;
    let claimed: ManagedClaimedDelivery[];
    try {
      claimed = await this.controlPlane.claimDeliveries(CLAIM_BATCH);
    } catch (error) {
      // The claim answers with the same poll-level refusal shape as an
      // inbound submit: an unfenced disconnect flips the instance under
      // this adapter, and only a fresh register heals `connected`. Skip
      // this pull — the next poll's ensureRegistered re-registers and the
      // claim resumes with it; the claim lease keeps this tick alive
      // either way (R3-3's outbound half).
      //
      // 日本語
      // 占有の取得は受信の投入と同じ形のポーリング単位の拒否で応答する: フェンシングなしの切断がこのアダプターの
      // 下のインスタンスを切り替え、`connected` を治すのは新たな登録だけである。この取得はスキップする —
      // 次のポーリングの ensureRegistered が再登録し、それとともに占有の取得も再開する。いずれにせよ
      // 占有のリースがこの tick を生かしておく（R3-3 の送信側の半分）。
      const status = (error as { status?: unknown }).status;
      const code = (error as { code?: unknown }).code;
      if (this.isRegistrationRefusal(error)) {
        this.registeredGeneration = 0;
        this.log(
          `Managed email outbox claim was refused (${String(status)} ${String(code)}); the next poll re-registers first.`,
        );
        return;
      }
      throw error;
    }
    for (const delivery of claimed) {
      if (!this.running) return;
      await this.send(delivery);
    }
  }

  // 【補足】1 件の配信（複数セグメント）を SMTP で送信し、セグメントごとに受領確認を報告する。手順:
  // 1. replyContext の宛先が不正・不許可・no-reply なら、推測で送らず rejected を報告して終了。
  // 2. 各セグメント: Message-ID を生成してスレッドの ids に登録 → outbound に記録して永続化 → SMTP 送信。
  // 3. 結果: 成功は accepted、SMTP 5xx は rejected、その他（タイムアウト等）は unknown（再試行しない）。
  // 4. 結果を台帳に保存してから controlPlane.receipt() で報告。報告に失敗したら次の tick で受領確認だけ再送。
  // 5. 報告できたら outbound から外す。accepted 以外なら残りのセグメントは送らない（順序を保つため）。
  private async send(delivery: ManagedClaimedDelivery): Promise<void> {
    const state = this.state!;
    const context = delivery.replyContext as Partial<EmailReplyContext> | null;
    const recipient = context?.to;
    if (
      !recipient ||
      !this.senderAllowed(recipient) ||
      noReplyAddress(recipient) ||
      typeof context.parent !== 'string' ||
      !Array.isArray(context.references)
    ) {
      // The committed target is the only target: anything else is a
      // definitive refusal, never a guess at a recipient.
      // 確定済みの宛先だけが宛先である: それ以外はすべて確定的な拒否とし、宛先を推測することは決してしない。
      await this.controlPlane.receipt(delivery.deliveryId, {
        outcome: 'rejected',
      });
      return;
    }
    for (const segment of delivery.segments) {
      if (!this.running || !this.smtp) return;
      const messageId = `<${randomUUID()}@${this.settings.address.split('@')[1]}>`;
      // The thread route learns our Message-ID before the send, so a reply
      // referencing it maps back to the same thread.
      // スレッドのルートは送信前にこちらの Message-ID を覚える。これにより、それを参照する返信が同じスレッドに対応付けられる。
      for (const route of state.routes) {
        if (
          route.sender === recipient &&
          (typeof context.threadId === 'string'
            ? route.threadId === context.threadId
            : route.parent === context.parent)
        ) {
          route.ids = [
            route.ids[0],
            ...[...route.ids.slice(1), messageId].slice(-63),
          ];
        }
      }
      state.outbound = [
        ...state.outbound,
        {
          deliveryId: delivery.deliveryId,
          ordinal: segment.ordinal,
          messageId,
        },
      ].slice(-MANAGED_OUTBOUND_LIMIT);
      this.persist();
      let outcome: ManagedReceipt;
      try {
        await this.smtp.sendMail({
          from: {
            name: 'Qwen Code Agent',
            address: this.settings.address,
          },
          to: recipient,
          envelope: { from: this.settings.address, to: [recipient] },
          subject: `Re: ${String(context.subject ?? '').replace(/^Re:\s*/i, '')}`,
          text: segment.text,
          messageId,
          inReplyTo: context.parent,
          references: context.references,
          headers: {
            'Auto-Submitted': 'auto-replied',
            'X-Qwen-Code-Agent': 'email-channel',
            'X-Auto-Response-Suppress': 'All',
          },
          disableFileAccess: true,
          disableUrlAccess: true,
        });
        outcome = {
          outcome: 'accepted',
          ordinal: segment.ordinal,
          providerMessageId: messageId,
          acceptedAt: (this.deps.now ?? Date.now)(),
        };
      } catch (error) {
        // A definitive SMTP refusal (5xx) rejects; anything else — a
        // timeout, a dropped connection — leaves the provider's state
        // unknown, and nothing retries it.
        // 確定的な SMTP の拒否（5xx）は rejected とする。それ以外 — タイムアウト、接続の切断 — はプロバイダー側の
        // 状態を不明のままにし、何もそれを再試行しない。
        const code = (error as { responseCode?: unknown }).responseCode;
        outcome =
          typeof code === 'number' && code >= 500 && code < 600
            ? { outcome: 'rejected' }
            : { outcome: 'unknown' };
      }
      // The receipt is persisted before it crosses the wire: a crash in
      // the delivery's answer replays this outcome on restart instead of
      // settling a delivered delivery unknown.
      // 受領確認は通信路に出る前に永続化する: 配信の応答中にクラッシュしても、配信済みの配信を unknown で
      // 確定させるのではなく、再起動時にこの結果を再送する。
      const entry = state.outbound.find(
        (candidate) =>
          candidate.deliveryId === delivery.deliveryId &&
          candidate.ordinal === segment.ordinal,
      );
      if (entry) entry.receipt = outcome;
      this.persist();
      try {
        await this.controlPlane.receipt(delivery.deliveryId, outcome);
      } catch (error) {
        // One delivery's unreportable receipt never aborts the claimed
        // batch: the entry stays outbound with the outcome persisted, so
        // every later tick re-drives exactly this receipt — never the
        // SMTP send — and the remaining claimed deliveries still send
        // (R8 P1). Its remaining segments wait behind the settled one,
        // the same ordering the !accepted arm already owns.
        //
        // 日本語
        // ある配信の受領確認が報告できなくても、占有したバッチ全体を中断することはない: エントリは結果を永続化したまま
        // outbound に残るので、以後の各 tick はまさにこの受領確認だけを再送し — SMTP 送信は決して再送しない —
        // 残りの占有済みの配信も送信される（R8 P1）。その配信の残りのセグメントは確定したものの後ろで待つ。
        // これは accepted でない場合の分岐が既に採っているのと同じ順序付けである。
        this.log(
          `Managed email receipt for ${delivery.deliveryId} could not be reported (${String(error)}); it re-drives on the next tick.`,
        );
        return;
      }
      state.outbound = state.outbound.filter(
        (entry) =>
          !(
            entry.deliveryId === delivery.deliveryId &&
            entry.ordinal === segment.ordinal
          ),
      );
      this.persist();
      if (outcome.outcome !== 'accepted') return;
    }
  }

  // 【補足】停止: running を落とし、待機を中断し、IMAP/SMTP を閉じる。ロックは release() で別途解放する。
  private stop(): void {
    this.running = false;
    this.abort.abort();
    this.imap?.close();
    this.smtp?.close();
  }

  private async release(): Promise<void> {
    this.stop();
    const release = this.releaseLock;
    this.releaseLock = undefined;
    await release?.();
  }
}
