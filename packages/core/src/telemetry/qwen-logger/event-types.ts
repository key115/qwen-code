// RUM Protocol Data Structures
// RUM（Real User Monitoring）プロトコルのデータ構造
//
// 【補足】このファイルの役割: Qwen 独自の利用状況テレメトリ（qwen-logger）が送信する
// RUM ペイロードの型定義だけを集めたファイル。実行時コードは持たない（interface のみ）。
// - packages/core/src/telemetry/qwen-logger/qwen-logger.ts の QwenLogger が
//   RumEvent 系オブジェクトを組み立て、RumPayload にまとめて HTTP POST で送信する。
// - フィールド名がスネークケース（snake_case）なのは、受信側 RUM サーバーの JSON
//   スキーマに合わせているため【推測】。TypeScript の命名規約より外部仕様を優先している。
// - TypeScript の interface は Java の interface と違い「オブジェクトの形」を表す構造的型で、
//   `?` 付きプロパティは省略可能（undefined 可）を意味する。
export interface RumApp {
  id: string;
  env: string;
  version: string;
  type: 'cli' | 'extension';
  channel?: string;
}

export interface RumUser {
  id: string;
}

export interface RumSession {
  id: string;
}

export interface RumView {
  id: string;
  name: string;
}

export interface RumOS {
  type?: string;
  version?: string;
  container?: string;
  container_version?: string;
}

export interface RumDevice {
  id?: string;
  name?: string;
  type?: string;
  brand?: string;
  model?: string;
}

export interface RumEvent {
  timestamp?: number;
  event_type?: 'view' | 'action' | 'exception' | 'resource';
  type: string; // Event type （イベント種別）
  name: string; // Event name （イベント名）
  snapshots?: string; // JSON string of event snapshots （イベントのスナップショットを JSON 文字列化したもの）
  properties?: Record<string, unknown>;
  // [key: string]: unknown;
  // （インデックスシグネチャ: 任意キーを許可する定義。コメントアウトにより無効化されている）
}

// 【補足】以下 4 つは RumEvent を継承（extends）した event_type 別の派生型。
// qwen-logger.ts では主に RumActionEvent（ユーザー操作・ツール呼び出し等）と
// RumExceptionEvent（エラー）が使われる。
export interface RumViewEvent extends RumEvent {
  view_type?: string; // View rendering type （ビューの描画種別）
  time_spent?: number; // Time spent on current view in ms （現在のビューに滞在した時間。ミリ秒）
}

export interface RumActionEvent extends RumEvent {
  target_name?: string; // Element user interacted with (for auto-collected actions only) （ユーザーが操作した要素。自動収集されたアクションのみ）
  duration?: number; // Action duration in ms （アクションの所要時間。ミリ秒）
  method_info?: string; // Action callback, e.g.: onClick() （アクションのコールバック。例: onClick()）
}

export interface RumExceptionEvent extends RumEvent {
  source?: string; // Error source, e.g.: console, event （エラーの発生源。例: console, event）
  file?: string; // Error file （エラーが起きたファイル）
  subtype?: string; // Secondary classification of error type （エラー種別の第 2 分類）
  message?: string; // Concise, readable message explaining the event （イベントを説明する簡潔で読みやすいメッセージ）
  stack?: string; // Stack trace or supplemental information about the error （スタックトレース、またはエラーの補足情報）
  caused_by?: string; // Exception cause （例外の原因）
  line?: number; // Line number where exception occurred （例外が発生した行番号）
  column?: number; // Column number where exception occurred （例外が発生した列番号）
  thread_id?: string; // Thread ID （スレッド ID）
  binary_images?: string; // Error source （エラーの発生源。【推測】本来はネイティブのバイナリイメージ情報用の欄で、説明文は流用と思われる）
}

// 【補足】ブラウザの PerformanceResourceTiming に由来するフィールド群。CLI では
// HTTP リクエスト計測に流用できる形として定義されている【推測】。
export interface RumResourceEvent extends RumEvent {
  method?: string; // HTTP request method: POST, GET, etc. （HTTP リクエストメソッド: POST, GET など）
  status_code?: string; // Resource status code （リソースのステータスコード）
  message?: string; // Error message content, corresponds to resource.error_msg （エラーメッセージ本文。resource.error_msg に対応）
  url?: string; // Resource URL （リソースの URL）
  provider_type?: string; // Resource provider type: first-party, cdn, ad, analytics （リソース提供元の種別: first-party, cdn, ad, analytics）
  trace_id?: string; // Resource request TraceID （リソースリクエストのトレース ID）
  success?: number; // Resource loading success: 1 (default) success, 0 failure （読み込み成否: 1（既定）が成功、0 が失敗）
  duration?: number; // Total time spent loading resource in ms (responseEnd - redirectStart) （リソース読み込みの総時間。ミリ秒）
  size?: number; // Resource size in bytes, corresponds to decodedBodySize （リソースサイズ（バイト）。decodedBodySize に対応）
  connect_duration?: number; // Time spent establishing connection to server in ms (connectEnd - connectStart) （サーバーとの接続確立にかかった時間。ミリ秒）
  ssl_duration?: number; // Time spent on TLS handshake in ms (connectEnd - secureConnectionStart), 0 if no SSL （TLS ハンドシェイク時間。SSL なしなら 0）
  dns_duration?: number; // Time spent resolving DNS name in ms (domainLookupEnd - domainLookupStart) （DNS 名前解決にかかった時間。ミリ秒）
  redirect_duration?: number; // Time spent on HTTP redirects in ms (redirectEnd - redirectStart) （HTTP リダイレクトにかかった時間。ミリ秒）
  first_byte_duration?: number; // Time waiting for first byte of response in ms (responseStart - requestStart) （レスポンス最初の 1 バイトまでの待ち時間 = TTFB。ミリ秒）
  download_duration?: number; // Time spent downloading response in ms (responseEnd - responseStart) （レスポンスのダウンロード時間。ミリ秒）
  timing_data?: string; // JSON string of PerformanceResourceTiming （PerformanceResourceTiming を JSON 文字列化したもの）
  trace_data?: string; // Trace information snapshot JSON string （トレース情報スナップショットの JSON 文字列）
}

// 【補足】1 回の送信単位。app/user/session/view などの共通コンテキストと、
// バッファにためた events 配列をまとめて送る。_v はプロトコルのバージョン文字列。
// QwenLogger.createRumPayload() で組み立てられる。
export interface RumPayload {
  app: RumApp;
  user: RumUser;
  session: RumSession;
  view: RumView;
  os?: RumOS;
  device?: RumDevice;
  events: RumEvent[];
  properties?: Record<string, unknown>;
  _v: string;
}
