/**
 * WeChat iLink Bot API protocol types.
 *
 * 日本語
 * WeChat iLink Bot API のプロトコル型定義。
 */

// 【補足】このファイルの役割: iLink Bot API の HTTP JSON リクエスト/レスポンスの形を TypeScript の型で表す。
// - api.ts（HTTP 呼び出し）、monitor.ts（受信ループ）、send.ts（送信）、WeixinAdapter.ts から import される
// - フィールド名が snake_case なのは API の JSON をそのまま写しているため
// - ほぼ全フィールドが `?`（optional）なのは、サーバーが省略する可能性に備えて呼び出し側で存在確認させるため【推測】
// - interface は実行時には消える（型チェック専用）。Java の interface と違い、構造が合えば実装宣言なしで代入できる
//   （構造的型付け / structural typing）。

// 【補足】enum の代わりに「オブジェクト + as const」で定数を定義している。as const により各値が
// リテラル型（0, 1, 2）かつ readonly になる。TypeScript の enum より出力 JS が単純で、ESM と相性が良い。
// MessageType: メッセージの送り手の種別（USER=ユーザー発、BOT=ボット発）。
export const MessageType = {
  NONE: 0,
  USER: 1,
  BOT: 2,
} as const;

// 【補足】MessageItem.type に入る値。1 メッセージの item_list は複数の要素（テキスト・画像など）を持てる。
export const MessageItemType = {
  NONE: 0,
  TEXT: 1,
  IMAGE: 2,
  VOICE: 3,
  FILE: 4,
  VIDEO: 5,
} as const;

// 【補足】メッセージの生成状態。send.ts は常に FINISH（完結済み）で送る。GENERATING はストリーミング途中を表す【推測】。
export const MessageState = {
  NEW: 0,
  GENERATING: 1,
  FINISH: 2,
} as const;

export interface BaseInfo {
  channel_version?: string;
}

// 【補足】CDN 上の暗号化メディアへの参照。encrypt_query_param で CDN からダウンロードし、aes_key で復号する
// （media.ts の downloadAndDecrypt() / parseAesKey() を参照）。
export interface CDNMedia {
  encrypt_query_param?: string;
  aes_key?: string;
  encrypt_type?: number;
}

export interface TextItem {
  text?: string;
}

export interface ImageItem {
  media?: CDNMedia;
  thumb_media?: CDNMedia;
  aeskey?: string;
  url?: string;
  mid_size?: number;
}

export interface VoiceItem {
  media?: CDNMedia;
  text?: string;
}

export interface FileItem {
  media?: CDNMedia;
  file_name?: string;
  md5?: string;
  len?: string;
}

export interface VideoItem {
  media?: CDNMedia;
  video_size?: number;
}

// 【補足】引用（返信元）メッセージ。MessageItem と相互に参照し合う再帰的な型になっている。
export interface RefMessage {
  message_item?: MessageItem;
  title?: string;
}

export interface MessageItem {
  type?: number;
  text_item?: TextItem;
  image_item?: ImageItem;
  voice_item?: VoiceItem;
  file_item?: FileItem;
  video_item?: VideoItem;
  ref_msg?: RefMessage;
}

// 【補足】getUpdates で受信・sendMessage で送信する 1 件のメッセージ。context_token は返信時に
// 必要なトークンで、monitor.ts がユーザーごとにキャッシュし send.ts の送信で使う。
export interface WeixinMessage {
  seq?: number;
  message_id?: number;
  from_user_id?: string;
  to_user_id?: string;
  client_id?: string;
  create_time_ms?: number;
  session_id?: string;
  message_type?: number;
  message_state?: number;
  item_list?: MessageItem[];
  context_token?: string;
}

// 【補足】ロングポーリング受信 API（getupdates）の要求/応答。get_updates_buf はサーバー発行のカーソルで、
// 次回のリクエストに渡すと続きから受信できる。longpolling_timeout_ms はサーバーが指定する待ち時間。
export interface GetUpdatesReq {
  get_updates_buf?: string;
  base_info?: BaseInfo;
}

export interface GetUpdatesResp {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  msgs?: WeixinMessage[];
  get_updates_buf?: string;
  longpolling_timeout_ms?: number;
}

export interface SendMessageReq {
  msg?: WeixinMessage;
  base_info?: BaseInfo;
}

// 【補足】「入力中…」表示の開始（TYPING）/取り消し（CANCEL）。WeixinAdapter.ts が応答生成中に送る。
// 送るには GetConfigResp で得る typing_ticket が必要。
export const TypingStatus = {
  TYPING: 1,
  CANCEL: 2,
} as const;

export interface GetConfigResp {
  ret?: number;
  errmsg?: string;
  typing_ticket?: string;
}

export interface SendTypingReq {
  ilink_user_id?: string;
  typing_ticket?: string;
  status?: number;
  base_info?: BaseInfo;
}

export interface SendTypingResp {
  ret?: number;
  errmsg?: string;
}
