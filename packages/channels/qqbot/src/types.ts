/**
 * QQ Bot API protocol types.
 * Reference: https://bot.q.qq.com/wiki/develop/api-v2/
 *
 * 日本語
 * QQ Bot API のプロトコル型定義。
 * 参考: https://bot.q.qq.com/wiki/develop/api-v2/
 */

// 【補足】このファイルの役割: QQ Bot の WebSocket ゲートウェイ（opcode・intent）と、
// 受信イベント（メッセージ・添付ファイル・グループへの Bot 追加/削除など）のペイロード型、
// およびチャネル設定 QQChannelConfig を定義する。実行コードはほぼ無く、型と定数のみ。
// 主な利用元: packages/channels/qqbot/src/QQChannel.ts（ゲートウェイ接続・イベント処理・設定読み込み）。
// フィールド名がスネークケース（user_openid 等）なのは QQ API の JSON をそのまま型付けしているため。

// 【補足】WebSocket ゲートウェイのオペコード（op フィールドの値）。QQChannel.ts の
// メッセージ処理で switch される（HELLO を受けたらハートビート開始・IDENTIFY/RESUME 送信、
// DISPATCH はイベント本体、RECONNECT/INVALID_SESSION は再接続など）。
// `as const` を付けるとプロパティが readonly かつ数値リテラル型になり、Java の enum に近い使い方ができる。

export const OpCode = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RESUME: 6,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
} as const;

/** QQ Bot WebSocket intents. （QQ Bot の WebSocket インテント） */
// 【補足】intent は「どの種類のイベントを購読するか」を表すビットフラグ。IDENTIFY 送信時に
// ビット OR（|）で組み合わせて送る（QQChannel.ts の identify 処理を参照）。
// GROUP_MESSAGE（@ 無しも含むグループ全量メッセージ）は groupAllPolicy などで必要なときだけ付ける。
export const Intent = {
  C2C_MESSAGE: 1 << 12, // C2C 消息 （C2C（1 対 1 のプライベート）メッセージ）
  GROUP_AT_MESSAGE: 1 << 25, // 群聊 @ 消息事件 （グループチャットで Bot が @ メンションされたメッセージのイベント）
  GROUP_MESSAGE: 1 << 26, // 群聊全量消息事件 (GROUP_MESSAGE_CREATE) （グループチャットの全メッセージのイベント）
} as const;

// 【補足】受信メッセージに付く添付ファイル 1 件分。content_type は 'image/png' 等の MIME 型のほか、
// 'file' や 'voice' といった QQ 独自の値も取る（media.ts の classifyQQAttachment で分類）。
export interface QQMessageAttachment {
  url: string;
  content_type?: string;
  /** Present on `content_type: voice`: the SILK-converted WAV file URL. （`content_type: voice` のときに存在する。SILK 形式から変換された WAV ファイルの URL） */
  voice_wav_url?: string;
  filename?: string;
  size?: number;
  width?: number;
  height?: number;
}

// 【補足】C2C（プライベート）とグループの両方に共通する受信メッセージイベントのペイロード。
// id は返信時に msg_id として渡す元メッセージ ID（受動返信に使う）。
export interface QQMessageEvent {
  id: string;
  author: {
    /** C2C: user_openid (present). Group: member_openid (present). （C2C: user_openid が存在する。グループ: member_openid が存在する） */
    user_openid?: string;
    /** Group messages (both @ and all): the member's openid. （グループメッセージ（@ 付き・全量の両方）: メンバーの openid） */
    member_openid?: string;
    /** Group: member role. （グループ: メンバーの役割） */
    member_role?: string;
    /** Group: whether the author is a bot. （グループ: 送信者が Bot かどうか） */
    bot?: boolean;
    /** Legacy field — may not be present in all event types. （旧来のフィールド — すべてのイベント種別に存在するとは限らない） */
    id?: string;
    /** Legacy field — may not be present in all event types. （旧来のフィールド — すべてのイベント種別に存在するとは限らない） */
    username?: string;
  };
  content: string;
  attachments?: QQMessageAttachment[];
}

/** Extended fields available on group message events. （グループメッセージイベントで追加で使えるフィールド） */
// 【補足】`A & { ... }` は交差型（intersection type）。QQMessageEvent の全フィールドに
// group_openid・mentions を足した型になる（Java ならサブクラスで拡張するところを型合成で表す）。
// mentions[].is_you が true なら Bot 自身へのメンション、scope: 'all' は全員メンション。
export type QQGroupMessageEvent = QQMessageEvent & {
  group_openid: string;
  mentions?: Array<{
    id?: string;
    member_openid?: string;
    username?: string;
    is_you?: boolean;
    bot?: boolean;
    scope?: 'all' | 'single';
  }>;
};

// 【補足】QQ チャネル固有の設定項目。settings の channels セクションから読み込まれ、
// QQChannel のコンストラクタで解釈される。index.ts の management.fields が Web 管理画面に出す項目と
// 概ね対応する（moderationTools / fileTools / forwardBotMessages などは画面に出ない設定ファイル専用項目）。
export interface QQChannelConfig {
  appID?: string;
  appSecret?: string;
  sandbox?: boolean;
  /**
   * GROUP_MESSAGE_CREATE handling policy:
   * - 'log' (default): log only, no LLM
   * - 'keyword': trigger LLM when content includes any keywordTriggers entry
   * - 'all': trigger LLM on every group message
   *
   * 日本語
   * GROUP_MESSAGE_CREATE（@ 無しのグループメッセージ）の処理方針:
   * - 'log'（既定）: ログに記録するだけで LLM は呼ばない
   * - 'keyword': 本文が keywordTriggers のいずれかを含むときに LLM を起動する
   * - 'all': すべてのグループメッセージで LLM を起動する
   */
  groupAllPolicy?: 'log' | 'keyword' | 'all';
  /** Case-insensitive keyword triggers. Only used when groupAllPolicy='keyword'. （大文字小文字を区別しないキーワードトリガー。groupAllPolicy='keyword' のときのみ使われる） */
  keywordTriggers?: string[];
  /**
   * When true (default), raw `<@OPENID>` tags are preserved in group messages
   * sent to the LLM, allowing the model to @mention group members.
   * When false, `<@OPENID>` tags are stripped before reaching the LLM.
   *
   * 日本語
   * true（既定）の場合、LLM に送るグループメッセージ内の生の `<@OPENID>` タグを残し、
   * モデルがグループメンバーを @ メンションできるようにする。
   * false の場合、`<@OPENID>` タグは LLM に届く前に取り除かれる。
   */
  allowMention?: boolean;
  /**
   * Deliver messages authored by another bot to the agent with a `[bot]`
   * prefix on the sender line, letting the model decide whether to reply.
   * Default false: such messages are dropped before they reach the agent.
   *
   * Bot-to-bot conversation is a feature, not a defect, and this switch is its
   * whole boundary: QQ delivers message events for user-authored messages only
   * — a bot's own sends come back in the send API's response (a message the bot
   * itself sent is referenced through the response's ext_info.ref_idx, not
   * through a message event) — so the only bot-authored traffic is another bot
   * talking in the group. Turning the switch on is an explicit operator
   * tradeoff — there is deliberately no automatic rate cap on top; the group's
   * human members and the model's own silence rules are the guard, and the
   * operator who enables it owns that tradeoff.
   *
   * 日本語
   * 別の Bot が書いたメッセージを、送信者行に `[bot]` 接頭辞を付けてエージェントに渡し、
   * 返信するかどうかをモデルに判断させる。既定は false: そのようなメッセージはエージェントに届く前に破棄される。
   *
   * Bot 同士の会話は欠陥ではなく機能であり、このスイッチがその境界のすべてである:
   * QQ はユーザーが書いたメッセージについてのみメッセージイベントを配信する — Bot 自身の送信は
   * 送信 API のレスポンスで返ってくる（Bot 自身が送ったメッセージはメッセージイベントではなく、
   * レスポンスの ext_info.ref_idx で参照される）— したがって Bot が書いたトラフィックは、
   * グループで発言している「別の」Bot のものだけである。このスイッチをオンにするのは運用者による
   * 明示的なトレードオフであり、意図的にその上に自動のレート制限は設けていない。グループの人間メンバーと
   * モデル自身の「沈黙ルール」が歯止めであり、有効にした運用者がそのトレードオフの責任を負う。
   */
  forwardBotMessages?: boolean;
  /** Route overrides for chat IDs that haven't been seen inbound yet.
   *  Key: chat openid (group_openid or user_openid).
   *  Value: 'group' or 'c2c'.
   *  Used by resolveRoute() as fallback when chatTypeMap has no entry.
   *  Essential for cron/scheduled messages to known groups.
   *
   * 日本語
   * まだ受信したことのないチャット ID に対するルートの上書き設定。
   *  キー: チャットの openid（group_openid または user_openid）。
   *  値: 'group' または 'c2c'。
   *  chatTypeMap にエントリが無いときに resolveRoute() がフォールバックとして使う。
   *  既知のグループへの cron／スケジュールメッセージに不可欠。
   * 【補足】QQ では C2C とグループで送信 API のエンドポイントが異なるため、
   * 一度も受信していないチャットにはどちらの API を使うべきか判断できない。そのための手動指定。
   */
  chatTypes?: Record<string, 'c2c' | 'group'>;
  /** Enable experimental cron-msg features. Use at your own risk. （実験的な cron メッセージ機能を有効にする。自己責任で使うこと） */
  // 【補足】キー名にハイフンを含むため、プロパティ名を文字列リテラル（'...'）で宣言している。
  'cron-msg-experimental'?: boolean;
  /**
   * Expose the QQ group-management tools to the agent in this channel's
   * sessions. Default false: the tools are destructive and run with the bot's
   * own token, so an existing deployment keeps them off until an operator sets
   * `true`. The platform's own rules still apply once enabled: recalling a
   * member's message needs the bot to be a group admin.
   *
   * 日本語
   * このチャネルのセッションで、QQ グループ管理ツールをエージェントに公開する。
   * 既定は false: これらのツールは破壊的で Bot 自身のトークンで実行されるため、既存のデプロイでは
   * 運用者が `true` を設定するまでオフのままにする。有効化した後もプラットフォーム自身のルールは適用される:
   * メンバーのメッセージを撤回（recall）するには Bot がグループ管理者である必要がある。
   * 【補足】ツールの実装は moderation-tools.ts。
   */
  moderationTools?: boolean;
  /**
   * How long, in milliseconds, the channel keeps an inbound message in the
   * per-chat history the recall tool resolves a member's last message from.
   * - `-1` (default): no time limit; entries are bounded only by the per-chat
   *   count cap.
   * - `0`: disable member-targeted recall. The history is not recorded and
   *   `member_openid` is rejected; an explicit `message_id` still works.
   * - `N > 0`: keep an entry for N milliseconds.
   * A non-integer or a value below -1 warns on stderr and falls back to `-1`.
   *
   * 日本語
   * 撤回ツールが「メンバーの最後のメッセージ」を解決するために使う、チャットごとの受信履歴に
   * 受信メッセージを保持しておく時間（ミリ秒）。
   * - `-1`（既定）: 時間制限なし。エントリ数はチャットごとの件数上限のみで抑えられる。
   * - `0`: メンバー指定の撤回を無効にする。履歴は記録されず、`member_openid` 指定は拒否される。
   *   明示的な `message_id` 指定は引き続き使える。
   * - `N > 0`: エントリを N ミリ秒保持する。
   * 整数でない値や -1 未満の値は stderr に警告を出し、`-1` にフォールバックする。
   */
  moderationRecallWindowMs?: number;
  /**
   * Expose the outbound file tool (`qq_send_file`) to the agent in this
   * channel's sessions. Default false: the tool lets the model hand a local
   * file to QQ under the bot's own identity, so it stays off until the channel
   * opts in. Only files inside the session workspace or the system temporary
   * directory, non-empty and at most 20 MB, can be sent.
   *
   * 日本語
   * このチャネルのセッションで、送信用ファイルツール（`qq_send_file`）をエージェントに公開する。
   * 既定は false: このツールはモデルがローカルファイルを Bot 自身の名義で QQ に渡せるようにするため、
   * チャネルが明示的にオプトインするまでオフのままにする。送信できるのは、セッションのワークスペースまたは
   * システムの一時ディレクトリ内にあり、空でなく 20 MB 以下のファイルだけである。
   * 【補足】ツールの実装は file-tools.ts。
   * 【注意: 実装との差異】英語コメントは `qq_send_file` のみを挙げているが、実際にはこのフラグで
   * qq_send_file / qq_send_image / qq_send_video / qq_send_voice の 4 ツールがまとめて登録される
   * （file-tools.ts の buildFileTools()、QQChannel.ts の registerFileTools()）。
   */
  fileTools?: boolean;

  /** Max buffer chars before forcing an immediate flush (stream+cron). Default 4096. （即時フラッシュを強制するまでにバッファする最大文字数（ストリーム＋cron）。既定 4096） */
  bufferFlushLength?: number;
  /** Max reconnect attempts before giving up. Default 20. 0 = unlimited. （諦めるまでの最大再接続回数。既定 20。0 = 無制限） */
  maxReconnectAttempts?: number;
  /**
   * Max flush retries for streaming message delivery. Default 3. 0 =
   * unlimited on the background/fire-and-forget flush paths; the final
   * segment of a completed turn is awaited inside that turn, so it is capped
   * at 3 attempts, then reports the loss rather than holding the turn lock.
   *
   * 日本語
   * ストリーミングメッセージ配信のフラッシュ最大リトライ回数。既定 3。0 = バックグラウンド／
   * 投げっぱなし（fire-and-forget）のフラッシュ経路では無制限。完了したターンの最後のセグメントは
   * そのターンの中で await されるため 3 回に制限され、それを超えるとターンのロックを持ち続けずに
   * 欠落を報告する。
   */
  maxFlushRetries?: number;
  /** Max gateway retries per reconnect cycle. Default 5. 0 = unlimited. （再接続サイクルごとのゲートウェイ最大リトライ回数。既定 5。0 = 無制限） */
  maxGwRetries?: number;
  /**
   * Delete this channel's legacy single-scope `<channel>:__single__` key and
   * legacy user-scope `<channel>:<senderId>:<chatId>` routes when the current
   * `sessionScope` can never route to them. Default false: the default scope
   * changing is not the operator asking to delete persisted conversations.
   * Enabling it also releases the routes' daemon-side sessions.
   *
   * 日本語
   * 現在の `sessionScope` では決してルーティングされない、このチャネルの旧形式の single スコープキー
   * `<channel>:__single__` と旧形式の user スコープのルート `<channel>:<senderId>:<chatId>` を削除する。
   * 既定は false: 既定スコープが変わったことは、運用者が保存済みの会話の削除を求めたことを意味しないため。
   * 有効にすると、それらのルートに対応するデーモン側のセッションも解放する。
   */
  purgeLegacySessions?: boolean;
}

/** Robot added to a group. （Bot がグループに追加された） */
// 【補足】ゲートウェイの GROUP_ADD_ROBOT イベントのペイロード。op_member_openid は操作したメンバー。
export interface GroupAddRobotEvent {
  group_openid: string;
  op_member_openid: string;
  timestamp: number;
}

/** Robot removed from a group. （Bot がグループから削除された） */
export interface GroupDelRobotEvent {
  group_openid: string;
  op_member_openid: string;
  timestamp: number;
}

/** Active message permission toggle. （能動メッセージ（Bot からの自発送信）の許可の切り替え） */
// 【補足】GROUP_MSG_REJECT / GROUP_MSG_RECEIVE イベントのペイロード。グループが Bot からの
// 能動送信（受信メッセージへの返信でない送信。cron 等）を拒否／許可したことを通知する。
export interface GroupMsgToggleEvent {
  group_openid: string;
  op_member_openid: string;
  timestamp: number;
}
