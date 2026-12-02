// 【補足】このファイルの役割: チャネル（Telegram / DingTalk / WeCom / Feishu / QQ などのチャットプラットフォーム連携）の
// 共通型定義をまとめたファイル。主な内容:
//   - 設定型: ChannelConfig（チャネル 1 つ分の設定）、GroupConfig、各種ポリシーの文字列リテラル型
//   - メッセージ型: Envelope（アダプターが受信したメッセージを ChannelBase に渡す共通形式）、Attachment
//   - エージェント実行との接点: 出力セグメント・権限要求・ユーザー入力要求・タスクのライフサイクルイベント
//   - PR バインディング（デーモンのセッションと GitHub PR の対応）とバウンドセッションへの配信 API
//   - チャネルメモリ（チャット単位の記憶）のコールバックと意図分類
//   - 設定 UI 用の項目記述子（ChannelConfigFieldDescriptor）と、プラグイン登録用の ChannelPlugin
// 実装は ChannelBase.ts / SessionRouter.ts / 各アダプター（packages/channels/*/src）、
// 利用側は packages/cli/src/commands/channel/ や packages/cli/src/serve/ など。index.ts から再エクスポートされる。
// TypeScript の `type X = 'a' | 'b'` は文字列リテラルのユニオン型で、Java の enum に近い役割を
// 実行時オブジェクトなしで果たす（コンパイル後は消える）。
import type { RequestPermissionResponse } from '@agentclientprotocol/sdk';
import type { ChannelAgentBridge } from './ChannelAgentBridge.js';
import type { ChannelBase, ChannelBaseOptions } from './ChannelBase.js';
import type { ChannelWebhookConfig } from './ChannelWebhookTask.js';

/** @deprecated Use PrivatePolicy. （PrivatePolicy を使うこと） */
export type SenderPolicy = 'allowlist' | 'pairing' | 'open';
// 【補足】SessionScope: どの単位でエージェントのセッションを分けるか（SessionRouter.ts の routingKey() 参照）。
//   user=チャット内の送信者ごと（既定）、chat_thread=チャット（＋スレッド）ごと、single=チャネル全体で 1 セッション、
//   thread=スレッド（無ければチャット）ごと（旧設定互換）。
// DispatchMode: ターン実行中に新しいメッセージが届いたときの扱い（ChannelBase.handleInbound 参照）。
//   steer=実行中ターンをキャンセルして新メッセージを実行、collect=溜めて終了後にまとめて 1 ターン、
//   followup=キューに並べて順番に処理、inject=実行中ターンに差し込んで同じターン内で読ませる。
export type SessionScope = 'user' | 'thread' | 'chat_thread' | 'single';
export type ChannelType = string;
export type GroupPolicy = 'disabled' | 'allowlist' | 'pairing' | 'open';
export type PrivatePolicy = 'disabled' | 'allowlist' | 'pairing' | 'open';
/** Members who may speak inside an admitted group. （受け入れ済みのグループ内で発言してよいメンバー） */
export type GroupSenderPolicy = 'open' | 'allowlist';
/** @deprecated Use PrivatePolicy. （PrivatePolicy を使うこと） */
export type DmPolicy = 'disabled' | 'open';
export type DispatchMode = 'collect' | 'steer' | 'followup' | 'inject';
export type ChannelOutputMode = 'per_task' | 'per_response' | 'per_turn';

// 【補足】チャネル（bot）自身の識別情報。ChannelIdentityConfig は設定ファイル上の任意項目、
// ChannelRuntimeIdentity は既定値を埋めた実行時の確定値（readonly = 生成後に変更しない）。
export interface ChannelIdentityConfig {
  id?: string;
  displayName?: string;
  description?: string;
}

export interface ChannelRuntimeIdentity {
  readonly id: string;
  readonly displayName: string;
  readonly description?: string;
}

// 【補足】チャネルメモリの保存範囲（namespace）とモード。現状モードは 'metadata-only' のみ。
export type ChannelMemoryScopeMode = 'metadata-only';

export interface ChannelMemoryScopeConfig {
  namespace?: string;
  mode?: ChannelMemoryScopeMode;
}

export interface ChannelRuntimeMemoryScope {
  readonly namespace: string;
  readonly mode: ChannelMemoryScopeMode;
}

export interface GroupConfig {
  requireMention?: boolean; // default: true （既定では true になる）
  dispatchMode?: DispatchMode;
  groupHistoryLimit?: number;
  /** Who may speak in the group. Default: `open`. （グループ内で誰が発言できるか。既定: `open`） */
  senders?: GroupSenderPolicy;
  /** Members allowed to speak when `senders` is `allowlist`. （`senders` が `allowlist` のときに発言を許可するメンバー） */
  allowedUsers?: string[];
}

// 【補足】セッションの自動切り替え条件（ターン数上限・経過時間上限）。超えると新しいセッションに切り替わる。
export interface SessionRotationConfig {
  maxTurns?: number;
  maxAgeHours?: number;
}

// 【補足】チャネル 1 つ分の設定（settings の channels セクションから読み込まれる）。`?` 付きは任意項目。
// アダプター固有の追加項目は `ChannelConfig & Record<string, unknown>` として ChannelPlugin.createChannel() に渡される。
export interface ChannelConfig {
  type: ChannelType;
  token: string;
  clientId?: string;
  clientSecret?: string;
  privatePolicy?: PrivatePolicy;
  /** @deprecated Use privatePolicy. Read only as a private-access fallback. （privatePolicy を使うこと。プライベートアクセスのフォールバックとしてのみ読み取る） */
  senderPolicy?: SenderPolicy;
  allowedUsers: string[];
  /** Channel routing scope. `thread` is retained for existing configurations only. （チャネルのルーティング範囲。`thread` は既存の設定のためだけに残している） */
  sessionScope: SessionScope;
  sessionRotation?: SessionRotationConfig;
  /** Retain an owner-scoped catalog of named sessions in daemon-managed mode. （デーモン管理モードで、所有者単位の名前付きセッション一覧を保持する） */
  multiSession?: boolean;
  cwd: string;
  approvalMode?: string;
  instructions?: string;
  /** Exact message prefixes mapped to first-turn session instructions. （完全一致のメッセージ接頭辞 → 最初のターンで与えるセッション指示 の対応表） */
  messageRoutes?: Record<string, string>;
  /** Configured route used for messages without a matching prefix. （一致する接頭辞が無いメッセージに使う、設定済みのルート） */
  defaultMessageRoute?: string;
  identity?: ChannelIdentityConfig;
  memoryScope?: ChannelMemoryScopeConfig;
  webhooks?: ChannelWebhookConfig;
  model?: string;
  /** Output grouping for opted-in adapters. Defaults to `per_turn`. （対応を表明したアダプター向けの出力のまとめ方。既定は `per_turn`） */
  outputMode?: ChannelOutputMode;
  groupPolicy: GroupPolicy; // default: "disabled" （既定: "disabled"）
  /** @deprecated Use privatePolicy. Read only as a private-access fallback. （privatePolicy を使うこと。プライベートアクセスのフォールバックとしてのみ読み取る） */
  dmPolicy?: DmPolicy;
  /**
   * Who may operate a shared session (/approve, /cancel, /clear, /loop, ...).
   * Unset or empty grants no shared-session operator permissions.
   * An attended request owner may still approve once or deny their own request.
   *
   * 日本語
   * 共有セッションを操作（/approve、/cancel、/clear、/loop など）してよいユーザー。
   * 未設定または空の場合、共有セッションのオペレーター権限は誰にも与えられない。
   * ただし、その場にいる要求の所有者は、自分の要求を 1 回だけ承認する、または拒否することはできる。
   */
  operators?: string[];
  groupHistoryLimit?: number;
  groups: Record<string, GroupConfig>; // "*" for defaults, group IDs for overrides （"*" は既定値、グループ ID は個別の上書き設定）

  /** Dispatch mode for concurrent messages. Default: 'steer' (resolved in ChannelBase.handleInbound). （同時に届いたメッセージの振り分けモード。既定: 'steer'（ChannelBase.handleInbound で決定）） */
  dispatchMode?: DispatchMode;

  /** Poll interval in ms for polling adapters. Default: 60000. （ポーリング型アダプターのポーリング間隔（ミリ秒）。既定: 60000） */
  pollInterval?: number;
}

// 【補足】受信メッセージの添付ファイル。小さなものは data（Base64）、大きなものはディスクに保存して filePath で渡す。
export interface Attachment {
  /** Content category. （内容の種別） */
  type: 'image' | 'file' | 'audio' | 'video';
  /** Base64-encoded data (for images or small files). （Base64 エンコードされたデータ（画像や小さなファイル用）） */
  data?: string;
  /** Absolute path to a local file (for large files saved to disk). （ローカルファイルの絶対パス（ディスクに保存した大きなファイル用）） */
  filePath?: string;
  /** MIME type (e.g. "image/jpeg", "application/pdf"). （MIME タイプ（例: "image/jpeg"、"application/pdf"）） */
  mimeType: string;
  /** Original file name from the platform. （プラットフォーム上の元のファイル名） */
  fileName?: string;
}

// 【補足】Envelope: アダプター（各プラットフォーム実装）が受信したメッセージを、プラットフォーム非依存の形に
// 詰め直して ChannelBase.handleInbound() に渡すための共通メッセージ型（「封筒」）。ChannelBase はこれを基に
// アクセス制御（ポリシー）・メッセージルート・サニタイズ・送信者帰属の付与を行い、エージェントのプロンプトにする。
// `?: true` という型は「プロパティが無いか、true のどちらか」を表すフラグの書き方。
export interface Envelope {
  channelName: string;
  senderId: string;
  senderName: string;
  /**
   * Adapter-supplied marker identifying an automated sender (e.g. a peer bot
   * in a bot-to-bot conversation), rendered as `[tag] ` in front of the
   * sender attribution.
   *
   * Carried on the envelope instead of inside `text` because ChannelBase owns
   * the sender prefix only after message routing and prompt sanitization run:
   * a leading `[tag]` in `text` would either stop `matchMessageRoute` from
   * matching (the route prefix must lead the text) or lose its brackets to
   * `unwrapStartOfLineTags`. ChannelBase renders it only where it composes
   * that prefix; self-prefixing adapters (`alreadyPrefixed`) render it
   * themselves.
   *
   * A tagged envelope's text is prose, never a command: slash-command
   * dispatch, `!` shell execution and channel-memory intents are skipped for
   * it, because an automated peer is not an operator and its command-shaped
   * text is model input.
   *
   * 日本語
   * 自動化された送信者（例: bot 同士の会話における相手の bot）を識別するためにアダプターが付ける印で、
   * 送信者帰属の前に `[tag] ` として表示される。
   *
   * `text` の中ではなく Envelope に持たせているのは、ChannelBase が送信者接頭辞を扱うのはメッセージルーティングと
   * プロンプトのサニタイズが終わった後だからである: `text` の先頭に `[tag]` があると、`matchMessageRoute` が
   * 一致しなくなる（ルートの接頭辞は本文の先頭になければならない）か、`unwrapStartOfLineTags` によって
   * 角括弧が失われてしまう。ChannelBase はその接頭辞を組み立てる箇所でのみこれを表示し、自分で接頭辞を付ける
   * アダプター（`alreadyPrefixed`）は自分で表示する。
   *
   * タグ付きの Envelope の本文は単なる文章であり、決してコマンドではない: スラッシュコマンドの処理、`!` による
   * シェル実行、チャネルメモリの意図判定はスキップされる。自動化された相手はオペレーターではなく、
   * コマンドのように見える本文もモデルへの入力として扱うべきだからである。
   */
  senderTag?: string;
  chatId: string;
  chatName?: string;
  text: string;
  /** Selected by the channel's route matcher, never by the remote sender. （チャネルのルート照合器が設定する値で、リモートの送信者が設定することはない） */
  messageRoute?: string;
  /** Internal provider events that are not user-authored messages. （ユーザーが書いたメッセージではない、プロバイダー内部のイベント） */
  bypassMessageRoutes?: true;
  /**
   * `text` is an adapter-synthesized placeholder (`(image)`, `(voice
   * message)`, `(file: …)`) rather than something the user typed.
   *
   * It is never recorded as quoted group history, where it would reach
   * the next prompt as if a member had typed it.
   *
   * 日本語
   * `text` がユーザーの入力ではなく、アダプターが合成したプレースホルダー（`(image)`、`(voice
   * message)`、`(file: …)`）であることを示す。
   *
   * 引用されるグループ履歴には決して記録しない。記録すると、メンバーが入力したかのように次のプロンプトに
   * 届いてしまうため。
   */
  syntheticText?: true;
  threadId?: string;
  /** Platform-specific message ID for response correlation. （応答の対応付けに使うプラットフォーム固有のメッセージ ID） */
  messageId?: string;
  isGroup: boolean;
  isMentioned: boolean;
  /**
   * The message text names the bot itself (an explicit mention), as opposed
   * to `isMentioned`, which an adapter also sets for an implicitly directed
   * event (a thread the account owns, an aggregate digest). Only an explicit
   * mention proves a sender is waiting for an answer, so adapters gate a
   * public failure receipt on this flag.
   *
   * 日本語
   * メッセージ本文が bot 自身を名指ししている（明示的なメンション）ことを示す。これに対して `isMentioned` は、
   * 暗黙的に bot 宛てとみなせるイベント（アカウントが所有するスレッド、集約ダイジェスト）でもアダプターが設定する。
   * 送信者が返答を待っていると確実に言えるのは明示的なメンションだけなので、アダプターは公開の失敗通知を
   * このフラグで制御する。
   */
  isExplicitMention?: boolean;
  isReplyToBot: boolean;
  /** Text of the message being replied to (quoted/referenced message). （返信先のメッセージ（引用/参照されたメッセージ）の本文） */
  referencedText?: string;
  /**
   * Stable identifiers (staffId preferred, platform ID fallback) of non-bot
   * members mentioned alongside the bot in a group message, deduplicated and
   * excluding the bot itself. Kept separate from `text` (like `metadata`) so
   * slash-command parsing sees the message body alone; ChannelBase renders it
   * as a `[Mentioned …]` wrapper AFTER prompt sanitization so the delivered
   * format stays uniform regardless of the identifier list length.
   * Rendered only when sender attribution is rendered (group/single-scope,
   * not `alreadyPrefixed`, not a recognized slash command) — self-prefixing
   * adapters must render it themselves. Group history backfill records the
   * message body only; mention IDs are intentionally not persisted.
   *
   * 日本語
   * グループメッセージで bot と一緒にメンションされた、bot 以外のメンバーの安定した識別子（staffId を優先し、
   * 無ければプラットフォーム ID）。重複を除き、bot 自身は除外する。スラッシュコマンドの解析が本文だけを
   * 見るよう（`metadata` と同様に）`text` とは別に保持する。ChannelBase はプロンプトのサニタイズの「後」に
   * `[Mentioned …]` ラッパーとして表示するので、識別子リストの長さに関係なく配信形式が一定に保たれる。
   * 表示されるのは送信者帰属が表示される場合のみ（グループ/single スコープで、`alreadyPrefixed` でなく、
   * 認識されたスラッシュコマンドでもない場合）— 自分で接頭辞を付けるアダプターは自分で表示しなければならない。
   * グループ履歴の補完では本文だけを記録し、メンション ID は意図的に永続化しない。
   */
  mentionedMemberIds?: string[];
  /** Base64-encoded image data (e.g. from WeChat CDN download). （Base64 エンコードされた画像データ（例: WeChat CDN からのダウンロード）） */
  imageBase64?: string;
  /** MIME type for the image (e.g. "image/jpeg", "image/png"). （画像の MIME タイプ（例: "image/jpeg"、"image/png"）） */
  imageMimeType?: string;
  /** Structured attachments (images, files, audio, video). （構造化された添付ファイル（画像、ファイル、音声、動画）） */
  attachments?: Attachment[];
  /**
   * Contextual metadata (e.g. issue type, title, URL) kept separate from `text`
   * so slash-command parsing operates on the comment body alone. Appended to
   * the prompt after command parsing, sanitized via sanitizePromptText.
   *
   * 日本語
   * 文脈となるメタデータ（例: issue の種別、タイトル、URL）。スラッシュコマンドの解析がコメント本文だけを
   * 対象にするよう、`text` とは別に保持する。コマンド解析の後にプロンプトへ追加され、sanitizePromptText で
   * サニタイズされる。
   */
  metadata?: string;
  /**
   * Marks an envelope whose `text` ALREADY carries its `[sender]` attribution, so
   * handleInbound must NOT re-prefix it. Set in two places: on a synthetic
   * collect-mode re-entry (coalesced text already carries each message's prefix), AND
   * by the QQ adapter on a REAL inbound it self-prefixes as `[name]: …`. QQ
   * neutralizes that embedded name with sanitizeSenderName at the source (QQChannel),
   * so the self-prefixed name reaching the prompt is already sanitized — setting this
   * flag does not bypass sanitization.
   *
   * 日本語
   * `text` が「既に」`[sender]` の送信者帰属を含んでいる Envelope であることを示し、handleInbound が
   * 再度接頭辞を付けないようにする。設定されるのは 2 箇所: collect モードの合成された再投入（まとめられた本文には
   * 既に各メッセージの接頭辞が付いている）と、QQ アダプターが `[name]: …` と自分で接頭辞を付けた「実際の」受信
   * メッセージ。QQ は埋め込む名前を発生源（QQChannel）で sanitizeSenderName により無害化しているので、
   * プロンプトに届く自前接頭辞の名前は既にサニタイズ済みであり、このフラグを設定してもサニタイズを
   * 迂回することにはならない。
   */
  alreadyPrefixed?: true;
  /**
   * Marks the synthetic envelope a collect-buffer drain replays. The replay
   * MUST become its own turn: `inject` must not hand it back to a running turn
   * (that would fold parked messages into somebody else's turn, or destroy
   * them if the re-offer is rejected against the now-empty buffer).
   *
   * 日本語
   * collect バッファの排出時に再生される合成 Envelope であることを示す。この再生は必ずそれ自身のターンに
   * ならなければならない: `inject` で実行中のターンに渡してはいけない（保留していたメッセージを他人のターンに
   * 混ぜ込むことになるか、再投入が空になったバッファに対して拒否された場合はメッセージを失ってしまうため）。
   */
  collectReplay?: true;
}

// 【補足】セッションの宛先（どのチャネルの、どのチャット/スレッドの、誰の会話か）。SessionRouter.ts がこれから
// セッションのキーを作り、応答の送信先にも使う。
export interface SessionTarget {
  channelName: string;
  messageRoute?: string;
  senderId: string;
  chatId: string;
  threadId?: string;
  isGroup?: boolean;
}

/**
 * The closed role vocabulary of role-aware bound delivery. Core owns the
 * sidecar copy (`PR_BINDING_ROLES` in session-pr-service); the channel
 * packages cannot depend on core, so this mirror is the channel-side
 * source. A cross-package pin test (cli's session-pr-bindings.test.ts,
 * which imports the real core) keeps the two lists identical.
 *
 * 日本語
 * 役割を考慮したバウンド配信（role-aware bound delivery）で使う、閉じた役割の語彙。サイドカーの正本は core が
 * 持っている（session-pr-service の `PR_BINDING_ROLES`）が、チャネル系パッケージは core に依存できないため、
 * この複製がチャネル側の情報源になる。パッケージ横断の固定テスト（実際の core を import する cli の
 * session-pr-bindings.test.ts）で 2 つのリストが一致し続けるようにしている。
 * 【補足】`as const` で配列を readonly のリテラル型タプルにし、下の PrBindingRole で
 * `(typeof PR_BINDING_ROLES)[number]` と書くことで 'review' | 'verify' | 'fix' のユニオン型を導出している
 * （実行時の配列と型を 1 か所で定義する TypeScript の定番パターン）。
 */
export const PR_BINDING_ROLES = ['review', 'verify', 'fix'] as const;

export type PrBindingRole = (typeof PR_BINDING_ROLES)[number];

/** One PR binding mirrored from a daemon session's PR sidecar. （デーモンセッションの PR サイドカーから複製した 1 件の PR バインディング） */
export interface PrBindingEntry {
  number: number;
  url: string;
  state?: 'open' | 'merged' | 'closed';
  /**
   * The job the bound session does for the PR (role-aware delivery).
   * Absent means untyped; the adapter groups untyped followers separately.
   *
   * 日本語
   * バインドされたセッションがその PR に対して行う仕事（役割を考慮した配信）。
   * 無い場合は役割なしを意味し、アダプターは役割なしのフォロワーを別にまとめる。
   */
  role?: PrBindingRole;
  /**
   * Whether the session holds an active watch on THIS PR (an `/autofix-pr`
   * watch or a `/verify-pr --watch` standing trigger), derived by the daemon
   * at scan time. Absent means unknown — watch detection failed or the
   * daemon predates the field — and consumers must treat unknown as
   * eligible: the watch gate is a noise filter, not a security boundary.
   *
   * 日本語
   * セッションがこの PR に対して有効な監視（`/autofix-pr` の監視、または `/verify-pr --watch` の常駐トリガー）を
   * 持っているか。デーモンがスキャン時に導出する。無い場合は不明を意味する — 監視の検出に失敗したか、
   * デーモンがこのフィールドより古い — ので、利用側は不明を対象として扱わなければならない:
   * 監視ゲートはノイズを減らすフィルターであり、セキュリティ境界ではないため。
   */
  watching?: boolean;
}

/**
 * A daemon session with PR bindings, as returned by the daemon's
 * `GET /sessions/pr-bindings` reverse-lookup route.
 *
 * 日本語
 * PR バインディングを持つデーモンセッション。デーモンの `GET /sessions/pr-bindings` 逆引きルートが返す形式。
 */
export interface PrBindingSummary {
  sessionId: string;
  workspaceCwd: string;
  sourceType?: string;
  updatedAt?: string;
  prs: PrBindingEntry[];
}

/**
 * Result of a PR-binding reverse lookup. `partial` means the daemon could
 * not read part of the catalog — a registry entry with no runtime, a chats
 * directory it could not list, a sidecar or transcript it could not read,
 * or a live session list it could not fetch — or that the channel worker
 * dropped a malformed binding row from the daemon's answer. A
 * directory-listing snapshot is complete regardless of session count;
 * consumers must not treat a
 * missing entry in a partial answer as an authoritative absence — in
 * particular they must not destroy state keyed by bindings.
 *
 * 日本語
 * PR バインディング逆引きの結果。`partial` は、デーモンがカタログの一部を読めなかった — ランタイムの無い
 * レジストリ項目、一覧を取得できなかった chats ディレクトリ、読めなかったサイドカーやトランスクリプト、
 * 取得できなかったライブセッション一覧 — か、チャネルワーカーがデーモンの応答から不正な形式の
 * バインディング行を除外したことを意味する。ディレクトリ一覧のスナップショットは、セッション数に関係なく
 * 完全なものである。利用側は、部分的な応答に項目が無いことを確定的な不在として扱ってはならない —
 * 特に、バインディングをキーとする状態を破棄してはならない。
 */
export interface PrBindingsSnapshot {
  bindings: PrBindingSummary[];
  partial: boolean;
}

/**
 * Daemon-backed delivery into sessions the channel does not own. Provided by
 * the daemon channel worker; absent in standalone ACP mode, where adapters
 * must keep their normal channel-session behavior.
 *
 * 日本語
 * チャネルが所有していないセッションへの、デーモン経由の配信。デーモンのチャネルワーカーが提供する。
 * スタンドアロンの ACP モードでは存在せず、その場合アダプターは通常のチャネルセッションの挙動を保たなければならない。
 */
export interface ChannelBoundSessions {
  listPrBindings(): Promise<PrBindingsSnapshot>;
  /**
   * Inject a prompt into an existing session. Resolves once the daemon
   * accepts the prompt into the session's queue; does not wait for the turn.
   * Throws `BoundSessionGoneError` when the session no longer exists,
   * `BoundSessionQueueFullError` when the session's prompt queue is full,
   * and `BoundSessionUnavailableError` when the session or its workspace is
   * temporarily unavailable (draining, session limit, restore in progress,
   * rate limited). The latter two are backpressure: defer without consuming
   * the failure budget.
   *
   * `idempotencyKey` identifies the delivery attempt's EVENT (the adapter
   * derives it from the source chat and message id, so it survives task
   * re-creation after a crash): the daemon deduplicates repeated admissions
   * of the same key, and a retry after a lost acceptance mark or a lost
   * response re-injects nothing within the daemon's lifetime. Dedupe is
   * best-effort under two FIFO caps — 128 keys per session and 1024
   * sessions — and a key can be evicted while its queue is still live (the
   * per-session cap bites in a single long-lived session, the ordinary
   * case), so a retry after such an eviction re-injects. The ring also dies
   * with the in-memory queue: a daemon restart loses both, making
   * re-injection the correct recovery there.
   *
   * 日本語
   * 既存のセッションにプロンプトを注入する。デーモンがセッションのキューにプロンプトを受け入れた時点で
   * 解決し、ターンの完了は待たない。セッションが既に存在しない場合は `BoundSessionGoneError`、
   * セッションのプロンプトキューが満杯の場合は `BoundSessionQueueFullError`、セッションまたはその
   * ワークスペースが一時的に利用できない場合（ドレイン中、セッション数上限、復元処理中、レート制限）は
   * `BoundSessionUnavailableError` を投げる。後の 2 つはバックプレッシャー（backpressure）なので、
   * 失敗の予算を消費せずに延期すること。
   *
   * `idempotencyKey` は配信試行の「イベント」を識別する（アダプターが送信元のチャットとメッセージ ID から
   * 導出するので、クラッシュ後にタスクが作り直されても変わらない）: デーモンは同じキーの重複した受け入れを
   * 排除するので、受理マークや応答が失われた後の再試行でも、デーモンの稼働中は何も再注入されない。
   * 重複排除は 2 つの FIFO 上限 — セッションあたり 128 キー、1024 セッション — の下でのベストエフォートであり、
   * キューがまだ生きている間にキーが追い出されることもある（セッションあたりの上限は、普通のケースである
   * 長寿命の単一セッションで効いてくる）ので、そうした追い出しの後の再試行は再注入する。このリングは
   * メモリ上のキューと運命を共にする: デーモンの再起動で両方が失われるので、その場合は再注入が正しい復旧になる。
   */
  deliverPrompt(
    sessionId: string,
    prompt: string,
    idempotencyKey?: string,
  ): Promise<void>;
  /**
   * The set of GitHub comment identifiers the session has itself posted,
   * canonical as `ic:<id>` (conversation comment) or `rc:<id>` (inline review
   * comment). The bound PR comment watch uses it to withhold a comment from
   * the session that wrote it while delivering every other author's comment,
   * including the same GitHub account used by a different session/agent.
   * Fail-open: an unavailable lookup resolves to an empty set so delivery is
   * never suppressed on missing evidence. Optional: absent in standalone
   * mode, where no suppression is applied.
   *
   * 日本語
   * そのセッション自身が投稿した GitHub コメントの識別子の集合。正規形は `ic:<id>`（会話コメント）または
   * `rc:<id>`（インラインのレビューコメント）。バインドされた PR のコメント監視はこれを使い、コメントを
   * 書いたセッション自身にはそのコメントを渡さず、他のすべての作者のコメント（別のセッション/エージェントが
   * 使う同じ GitHub アカウントのものも含む）を配信する。
   * フェイルオープン（fail-open）: 参照できない場合は空集合に解決し、根拠が無いまま配信が抑止されることはない。
   * 任意: スタンドアロンモードでは存在せず、その場合は抑止を行わない。
   */
  postedCommentIds?(sessionId: string): Promise<ReadonlySet<string>>;
}

// 【補足】ここから Observed* 型: チャネルが実際に観測した連絡先（ユーザー・グループ・トピック）の記録。
// 【推測】管理 UI で送信先や許可リストの候補を選ばせるために使われる。
export interface ObservedChannelIdentity {
  id: string;
  label: string;
}

export interface ObservedChannelContactObservation {
  user: ObservedChannelIdentity;
  group?: ObservedChannelIdentity;
  topic?: ObservedChannelIdentity;
}

export interface ObservedChannelContact extends ObservedChannelIdentity {
  channelName: string;
  lastObservedAt: string;
}

export interface ObservedChannelRelatedContact extends ObservedChannelIdentity {
  lastObservedAt: string;
}

export interface ObservedChannelTopic extends ObservedChannelRelatedContact {
  users: ObservedChannelRelatedContact[];
}

export interface ObservedChannelGroup extends ObservedChannelContact {
  users: ObservedChannelRelatedContact[];
  topics: ObservedChannelTopic[];
}

export interface ObservedChannelContactGraph {
  users: ObservedChannelContact[];
  groups: ObservedChannelGroup[];
}

// 【補足】ここから、エージェント実行中のインタラクション（ユーザー入力要求・権限要求・出力セグメント）を
// アダプターに提示するための型。ChannelPromptOwner はそのプロンプト（実行）を始めたチャネルユーザー。
export interface ChannelPromptOwner {
  kind: 'channel_user';
  id: string;
}

export type UserInputPresentationResult =
  | { kind: 'presented' }
  | { kind: 'handled' }
  | { kind: 'unsupported' };

export type UserInputSettlementReason =
  | 'resolved_outside_presenter'
  | 'cancelled'
  | 'run_cancelled';

// 【補足】`A & B` は交差型（intersection type）で、A と B の両方のプロパティを持つ型。ACP の権限応答に
// 質問への回答（answers）を足したもの。
export type ChannelUserInputResponse = RequestPermissionResponse & {
  answers?: Record<string, string>;
};

export interface ChannelUserQuestion {
  answerKey: string;
  header: string;
  question: string;
  options: Array<{
    label: string;
    description: string;
  }>;
  multiSelect: boolean;
}

// 【補足】エージェントがユーザーに質問するときにアダプターへ渡される文脈。respond() で回答を返し、
// onSettled() で「別経路で解決された/キャンセルされた」通知を購読する（戻り値は購読解除関数）。
export interface ChannelUserInputRequestContext {
  requestId: string;
  sessionId: string;
  runId: string;
  owner: ChannelPromptOwner;
  target: SessionTarget;
  sourceLabel?: string;
  precedingSegmentId?: string;
  questions: ChannelUserQuestion[];
  submitOptionId: string;
  onSettled(listener: (reason: UserInputSettlementReason) => void): () => void;
  respond(response: ChannelUserInputResponse): Promise<boolean>;
}

// 【補足】ツール実行の権限要求（例: シェルコマンド実行の承認）に対する決定と、その要求をアダプターが
// ボタン等で提示するための文脈。
export type ChannelPermissionDecision = 'allow_once' | 'allow_always' | 'deny';

export interface ChannelPermissionRequestContext {
  requestId: string;
  sessionId: string;
  runId: string;
  owner: ChannelPromptOwner;
  target: SessionTarget;
  precedingSegmentId?: string;
  title: string;
  decisions: Array<{
    kind: ChannelPermissionDecision;
    label: string;
  }>;
  onSettled(listener: (reason: UserInputSettlementReason) => void): () => void;
  respond(decision: ChannelPermissionDecision): Promise<boolean>;
}

// 【補足】エージェント出力の 1 区切り（セグメント）の文脈。セグメントが閉じる理由が ChannelOutputSegmentEndReason で、
// output-turn.ts の ChannelOutputTurn.close() がこれを基に送信内容を決める。
export interface ChannelOutputSegmentContext {
  channelName: string;
  sessionId: string;
  runId: string;
  segmentId: string;
  owner: ChannelPromptOwner;
  target: SessionTarget;
  sourceLabel?: string;
  messageId?: string;
  partial?: boolean;
}

export type ChannelOutputSegmentEndReason =
  | 'response_boundary'
  | 'input_requested'
  | 'completed'
  | 'failed'
  | 'cancelled';

// 【補足】ユーザーからのメッセージを待たずにチャネルから能動的に送る（proactive）ときの送信先。
export interface ChannelProactiveTarget {
  channelName: string;
  type: 'user' | 'chat';
  id: string;
}

// 【補足】タスク（1 回のプロンプト実行）のライフサイクルイベント共通部分。下の ChannelTaskLifecycleEvent は
// type で判別する判別共用体（discriminated union）で、started → (text_chunk / tool_call)* → 終了イベント
// （completed / cancelled / failed のいずれか 1 つ）の順に通知される。アダプターはこれで入力中表示や
// リアクションを更新する。
export interface ChannelTaskLifecycleBase {
  channelName: string;
  chatId: string;
  sessionId: string;
  messageId?: string;
  runId?: string;
  owner?: ChannelPromptOwner;
  identity: ChannelRuntimeIdentity;
  memoryScope: ChannelRuntimeMemoryScope;
}

/**
 * Whitelist of tool-call fields exposed to lifecycle consumers. Kept explicit
 * (not derived from ToolCallEvent) so a new bridge field can't leak through.
 *
 * 日本語
 * ライフサイクルの購読者に公開するツール呼び出しのフィールドの許可リスト。（ToolCallEvent から導出せず）
 * 明示的に列挙しているのは、ブリッジに新しいフィールドが追加されても漏れ出さないようにするため。
 */
export interface SanitizedToolCallEvent {
  sessionId: string;
  toolCallId: string;
  kind: string;
  title: string;
  status: string;
}

/** 'dropped' = loop was disabled/deleted mid-run (not user-cancelled). （'dropped' = 実行中にループが無効化/削除された（ユーザーによるキャンセルではない）） */
export type ChannelTaskCancellationReason =
  | 'cancel_command'
  | 'runtime_cancelled'
  | 'clear'
  | 'steer'
  | 'timeout'
  | 'dropped';

export type ChannelTaskLifecycleEvent =
  | (ChannelTaskLifecycleBase & { type: 'started' })
  /** `chunk` is raw model output — content, not metadata; deliberately unsanitized. （`chunk` はモデルの生出力 — メタデータではなく内容なので、意図的にサニタイズしていない） */
  | (ChannelTaskLifecycleBase & { type: 'text_chunk'; chunk: string })
  | (ChannelTaskLifecycleBase & {
      type: 'tool_call';
      toolCall: SanitizedToolCallEvent;
    })
  | (ChannelTaskLifecycleBase & {
      type: 'cancelled';
      reason: ChannelTaskCancellationReason;
    })
  | (ChannelTaskLifecycleBase & { type: 'completed' })
  | (ChannelTaskLifecycleBase & {
      type: 'failed';
      error: string;
      /** Where the turn failed: agent generation vs delivery to the platform. （ターンが失敗した場所: エージェントの生成処理か、プラットフォームへの配信か） */
      phase: 'agent' | 'delivery';
    });

/** Terminal lifecycle event types — exactly one is expected per task. （終了を表すライフサイクルイベントの種別 — タスクごとにちょうど 1 つ発生する想定） */
export function isTerminalTaskLifecycleType(
  type: ChannelTaskLifecycleEvent['type'],
): type is 'completed' | 'cancelled' | 'failed' {
  // 【補足】戻り値の型 `type is ...` は型述語（type predicate）。true を返した後、呼び出し側では引数の型が
  // 終了系の 3 種類に絞り込まれる（Java の instanceof パターンマッチの「ユーザー定義版」に相当）。
  // 呼び出し元: TelegramAdapter.ts / FeishuAdapter.ts / DingtalkAdapter.ts / WeixinAdapter.ts のライフサイクル処理。
  return type === 'completed' || type === 'cancelled' || type === 'failed';
}

// 【補足】ここからチャネルメモリ（チャット/スレッド単位でエージェントに覚えさせる情報）の型。
// ChannelMemoryCallbacks は保存先への読み書き操作で、expectedText は楽観的排他制御（他の更新と競合したら変更しない）用。
// ChannelMemoryIntentClassifierResult は「覚えて」「忘れて」などの自然文を意図に分類した結果。
// `memories?: never` は「このバリアントでは memories を持たない」ことを型で表す書き方で、memory と memories の
// どちらか一方だけを持つことを保証している。
export interface ChannelMemoryTarget {
  channelName: string;
  chatId: string;
  threadId?: string;
}

export interface ChannelMemoryEntry {
  id: string;
  text: string;
  createdAt?: string;
  updatedAt?: string;
  createdBy?: string;
}

export interface ChannelMemoryCallbacks {
  readChannelMemory(target: ChannelMemoryTarget): Promise<string>;
  getChannelMemoryRevision?(target: ChannelMemoryTarget): Promise<string>;
  listChannelMemoryEntries(
    target: ChannelMemoryTarget,
  ): Promise<ChannelMemoryEntry[]>;
  addChannelMemoryEntries(
    target: ChannelMemoryTarget,
    texts: readonly string[],
    createdBy?: string,
  ): Promise<{
    changed: boolean;
    added: ChannelMemoryEntry[];
    duplicateIds: string[];
  }>;
  updateChannelMemoryEntry(
    target: ChannelMemoryTarget,
    mutation: { id: string; text: string; expectedText?: string },
  ): Promise<{ changed: boolean; entry?: ChannelMemoryEntry }>;
  removeChannelMemoryEntries(
    target: ChannelMemoryTarget,
    mutation: {
      ids: readonly string[];
      expectedTextById?: Readonly<Record<string, string>>;
    },
  ): Promise<{ changed: boolean; removed: ChannelMemoryEntry[] }>;
  clearChannelMemory(target: ChannelMemoryTarget): Promise<{
    changed: boolean;
  }>;
}

export type ChannelMemoryIntentClassifierResult =
  | {
      intent: 'remember';
      memory: string;
      memories?: never;
      confidence: number;
    }
  | {
      intent: 'remember';
      memory?: never;
      memories: string[];
      confidence: number;
    }
  | { intent: 'list'; targetIds?: string[]; confidence: number }
  | { intent: 'inspect' | 'remove'; targetIds: string[]; confidence: number }
  | {
      intent: 'update';
      targetIds: string[];
      memory: string;
      confidence: number;
    }
  | { intent: 'clear_all' | 'none'; confidence: number };

export interface ChannelMemoryIntentClassifier {
  classifyChannelMemoryIntent(
    text: string,
    entries?: readonly ChannelMemoryEntry[],
  ): Promise<ChannelMemoryIntentClassifierResult>;
}

// 【補足】ここから設定 UI（Web の管理画面や `qwen channel` 系 CLI）向けの設定項目記述子。
// kind ごとに別インターフェースにし、使えない属性を `?: never` で禁止することで、不正な組み合わせ
// （例: enum に envResolvable を付ける）をコンパイル時に弾く。
export type ChannelConfigFieldKind =
  | 'string'
  | 'secret'
  | 'boolean'
  | 'number'
  | 'enum'
  | 'string-list'
  | 'record'
  | 'object';

/**
 * One selectable value of a config field. `description` explains the value
 * in management UIs; `group` buckets related values under one picker
 * section. Both are optional display metadata — validators only ever read
 * `value`.
 *
 * 日本語
 * 設定項目の選択可能な値 1 つ分。`description` は管理 UI でその値を説明し、`group` は関連する値を
 * 選択肢の 1 つのセクションにまとめる。どちらも任意の表示用メタデータで、バリデーターが読むのは `value` だけ。
 */
export interface ChannelConfigFieldOption {
  value: string;
  label: string;
  description?: string;
  group?: string;
}

interface ChannelConfigFieldDescriptorBase {
  key: string;
  label: string;
  options?: readonly ChannelConfigFieldOption[];
  default?: string;
  description?: string;
}

export interface ChannelConfigValueFieldDescriptor
  extends ChannelConfigFieldDescriptorBase {
  kind: 'string' | 'secret';
  required?: boolean;
  envResolvable?: boolean;
  /** Render the field as a multi-line text area in management UIs. （管理 UI でこの項目を複数行のテキストエリアとして表示する） */
  multiline?: boolean;
  properties?: never;
}

export interface ChannelConfigPlainValueFieldDescriptor
  extends ChannelConfigFieldDescriptorBase {
  kind: 'boolean' | 'string-list' | 'record';
  required?: boolean;
  envResolvable?: never;
  multiline?: never;
  properties?: never;
}

export interface ChannelConfigEnumFieldDescriptor
  extends ChannelConfigFieldDescriptorBase {
  kind: 'enum';
  required?: boolean;
  envResolvable?: never;
  multiline?: never;
  options: readonly ChannelConfigFieldOption[];
  properties?: never;
}

export interface ChannelConfigNumberFieldDescriptor
  extends ChannelConfigFieldDescriptorBase {
  kind: 'number';
  required?: boolean;
  envResolvable?: never;
  multiline?: never;
  /** Exclusive lower bound: the value must be strictly greater than this. （排他的な下限: 値はこれより厳密に大きくなければならない） */
  exclusiveMinimum?: number;
  /**
   * Inclusive lower bound: the value may equal this. Needed because a field
   * whose real floor is 0 cannot express it with `exclusiveMinimum` — writing
   * -1 to admit 0 also admits (-1, 0), which the editor then accepts and the
   * adapter rejects at save. When both are declared the stricter one wins.
   *
   * 日本語
   * 包含的な下限: 値はこれと等しくてもよい。実際の下限が 0 の項目は `exclusiveMinimum` では表現できないため
   * 必要 — 0 を許可するために -1 と書くと (-1, 0) の範囲も許可してしまい、エディターはそれを受け入れるが
   * アダプターが保存時に拒否する。両方が宣言されている場合は、より厳しい方が優先される。
   */
  minimum?: number;
  /** Inclusive upper bound. A poll interval above Node's 32-bit timer range is
   * clamped to 1ms, so an unbounded interval field can persist a hot loop.
   * （包含的な上限。Node の 32 ビットのタイマー範囲を超えるポーリング間隔は 1ms に丸められるため、
   * 上限の無い間隔の項目だと、空回りするループ（hot loop）が永続化されうる） */
  maximum?: number;
  properties?: never;
}

export interface ChannelConfigObjectFieldDescriptor
  extends ChannelConfigFieldDescriptorBase {
  kind: 'object';
  required?: false;
  envResolvable?: never;
  multiline?: never;
  properties: readonly ChannelConfigNestedFieldDescriptor[];
}

// 【補足】object 型の項目の中に入れ子で置ける項目記述子。`Omit<T, K>` は T から K のプロパティを除いた型、
// `Exclude<U, X>` はユニオン U から X を除いた型（どちらも TypeScript 組み込みのユーティリティ型）。
// 入れ子では secret（秘密情報）や環境変数参照は使えないようにしている。
export type ChannelConfigNestedFieldDescriptor =
  | (Omit<
      ChannelConfigValueFieldDescriptor,
      'kind' | 'envResolvable' | 'multiline'
    > & {
      kind: Exclude<
        ChannelConfigFieldKind,
        'secret' | 'enum' | 'number' | 'object'
      >;
      envResolvable?: never;
      multiline?: never;
    })
  | (Omit<ChannelConfigEnumFieldDescriptor, 'kind' | 'envResolvable'> & {
      kind: 'enum';
      envResolvable?: never;
    })
  | (Omit<ChannelConfigNumberFieldDescriptor, 'kind' | 'envResolvable'> & {
      kind: 'number';
      envResolvable?: never;
    })
  | ChannelConfigObjectFieldDescriptor;

export type ChannelConfigFieldDescriptor =
  | ChannelConfigValueFieldDescriptor
  | ChannelConfigPlainValueFieldDescriptor
  | ChannelConfigEnumFieldDescriptor
  | ChannelConfigNumberFieldDescriptor
  | ChannelConfigObjectFieldDescriptor;

/**
 * Handlers an adapter drives during an interactive QR login. The daemon owns
 * the session lifecycle and the transport; the adapter owns the protocol.
 *
 * 日本語
 * 対話的な QR ログインの間にアダプターが呼び出すハンドラー。セッションのライフサイクルと通信経路は
 * デーモンが持ち、プロトコルはアダプターが持つ。
 */
export interface ChannelQrLoginHandlers {
  /** A fresh QR payload URL is ready to render. Never carries a secret. （表示用の新しい QR ペイロード URL の準備ができた。秘密情報は決して含まない） */
  onQrCode(url: string): void;
  /** The current QR expired; a replacement is being requested. （現在の QR が期限切れになり、代わりを要求中） */
  onExpired(): void;
  /**
   * Login succeeded. Values are keyed by management field key so the daemon can
   * persist them through the shared config/secret path without knowing which
   * platform produced them.
   *
   * 日本語
   * ログイン成功。値は管理用の項目キーをキーとしているので、デーモンはどのプラットフォームが生成したかを
   * 知らなくても、共通の設定/秘密情報の経路で永続化できる。
   */
  onSuccess(values: Readonly<Record<string, string>>): void;
  onFailure(error: Error): void;
}

export interface ChannelQrLoginDescriptor {
  /**
   * Begin the login handshake. Returns a dispose function that must stop all
   * upstream polling. Aborting `signal` has the same effect.
   *
   * 日本語
   * ログインのハンドシェイクを開始する。上流へのポーリングをすべて止める破棄関数を返す。
   * `signal` を中断（abort）しても同じ効果がある。
   */
  start(handlers: ChannelQrLoginHandlers, signal: AbortSignal): () => void;
}

export interface ChannelManagementDescriptor {
  fields: readonly ChannelConfigFieldDescriptor[];

  /**
   * Opt in to browser-rendered QR login. Adapters without it can only be
   * configured by supplying credentials directly.
   *
   * 日本語
   * ブラウザで表示する QR ログインを有効にする。これを持たないアダプターは、認証情報を直接入力することでしか
   * 設定できない。
   */
  qrLogin?: ChannelQrLoginDescriptor;

  /**
   * Cross-field validation applied to the resolved config during managed
   * upserts, after secret updates. Return an error message to reject the
   * update, or undefined to accept it.
   *
   * 日本語
   * 管理画面からの upsert（作成または更新）時に、秘密情報の更新の後で、解決済みの設定に適用される
   * 項目横断のバリデーション。更新を拒否するならエラーメッセージを、受け入れるなら undefined を返す。
   */
  validateConfig?: (
    config: Readonly<Record<string, unknown>>,
  ) => string | undefined;
}

/**
 * A channel plugin registers a channel type and provides a factory
 * to create adapter instances. Both built-in adapters and external
 * plugins conform to this interface.
 *
 * 日本語
 * チャネルプラグインはチャネル種別を登録し、アダプターのインスタンスを生成するファクトリーを提供する。
 * 組み込みのアダプターも外部プラグインも、このインターフェースに従う。
 * 【補足】createChannel() は packages/cli/src/commands/channel/runtime.ts の createChannel() から呼ばれ、
 * `qwen channel start`（packages/cli/src/commands/channel/start.ts）などでアダプターが起動される。
 */
export interface ChannelPlugin {
  /** Unique channel type ID (e.g., "telegram", "tmcp-dingtalk"). （一意なチャネル種別 ID（例: "telegram"、"tmcp-dingtalk"）） */
  channelType: string;

  /** Human-readable name for CLI output. （CLI 出力用の人間が読める名前） */
  displayName: string;

  /**
   * Config fields required by this channel type, beyond the shared
   * ChannelConfig fields. Validated at startup.
   *
   * 日本語
   * 共通の ChannelConfig の項目に加えて、このチャネル種別が必須とする設定項目。起動時に検証される。
   */
  requiredConfigFields?: string[];

  /** Optional config fields whose string values may reference environment vars. （文字列値で環境変数を参照してよい任意の設定項目） */
  envResolvableConfigFields?: string[];

  /** Opt in to shared task, response, and turn output grouping. （タスク単位・応答単位・ターン単位の共通の出力まとめ機能に対応することを表明する） */
  supportsOutputMode?: boolean;

  /** Sends notifications without receiving messages or creating conversations. （メッセージを受信せず会話も作らずに、通知の送信だけを行う） */
  outboundOnly?: boolean;

  /** Adapter-owned logical destination; endpoint credentials stay in config. （アダプターが持つ論理的な送信先。エンドポイントの認証情報は config 側に置く） */
  defaultDeliveryTarget?: {
    type: 'user' | 'chat';
    id: string;
    label?: string;
  };

  /** Serializable metadata for safe configuration management. （安全な設定管理のためのシリアライズ可能なメタデータ） */
  management?: ChannelManagementDescriptor;

  /**
   * Default Channel routing scope (applied when config omits sessionScope).
   * `thread` is retained for existing configurations only.
   *
   * 日本語
   * 既定のチャネルルーティング範囲（設定で sessionScope が省略されたときに適用される）。
   * `thread` は既存の設定のためだけに残している。
   */
  defaultSessionScope?: SessionScope;

  /** Create a channel adapter instance. （チャネルアダプターのインスタンスを生成する） */
  createChannel(
    name: string,
    config: ChannelConfig & Record<string, unknown>,
    bridge: ChannelAgentBridge,
    options?: ChannelBaseOptions,
  ): ChannelBase;
}
