/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Minimal JSON-RPC 2.0 helpers for the ACP-over-HTTP transport
 * (`packages/cli/src/serve/acp-http/`). The official ACP Streamable HTTP
 * transport (RFD #721) frames every message as a JSON-RPC 2.0 object;
 * this module owns the wire types + parse/validate/serialize so the
 * dispatcher stays focused on bridge routing.
 *
 * We hand-roll framing (rather than reuse `@agentclientprotocol/sdk`'s
 * `ndJsonStream`) because the RFD splits a single logical connection
 * across multiple long-lived SSE streams (connection-scoped + one per
 * session), so outbound frames must be demultiplexed to the right
 * stream — something a single duplex `Connection` can't express.
 *
 * 日本語
 * ACP-over-HTTP トランスポート（`packages/cli/src/serve/acp-http/`）向けの最小限の JSON-RPC 2.0
 * ヘルパー。公式の ACP Streamable HTTP トランスポート（RFD #721）はすべてのメッセージを
 * JSON-RPC 2.0 オブジェクトとしてフレーム化する。このモジュールが通信形式の型と
 * パース／検証／シリアライズを受け持ち、ディスパッチャーはブリッジへのルーティングに専念できる。
 *
 * フレーム化を自前で実装している（`@agentclientprotocol/sdk` の `ndJsonStream` を再利用しない）のは、
 * RFD では 1 つの論理接続が複数の長寿命 SSE ストリーム（接続単位 1 本 + セッションごとに 1 本）に
 * 分かれるため、送信フレームを正しいストリームへ振り分け（demultiplex）る必要があり、
 * 単一の双方向 `Connection` ではそれを表現できないからである。
 *
 * 【補足】このファイルの役割（呼び出し元）: index.ts（POST /acp と WS メッセージのパース・
 * エラー応答生成・ログ用サニタイズ）、dispatch.ts（メソッドごとの応答／通知の生成）、
 * connection-registry.ts（logSafe）から使われる。JSON-RPC 2.0 のメッセージは 3 種類:
 *   - リクエスト: id と method を持つ（応答が必要）
 *   - 通知（notification）: method はあるが id が無い（応答不要）
 *   - 応答（response）: id と、result か error のどちらか一方を持つ（method は無い）
 * ACP では双方向にリクエストが流れる（例: デーモン→クライアントへの権限確認リクエスト）ため、
 * 受信側でも応答メッセージを受け付ける必要がある。
 */

/**
 * Vendor extension namespace. ACP reserves any `_`-prefixed method for
 * extensions (the ONLY hard rule); the spec's `_zed.dev/…` example shows a
 * domain-style segment by convention, but `qwen` is distinctive enough that
 * we use the shorter bare form `_qwen/…`. Vendor data on standard messages
 * goes under `_meta` keyed by the same name (`_meta: { "qwen": … }`).
 *
 * 日本語
 * ベンダー拡張の名前空間。ACP は `_` で始まるメソッドをすべて拡張用に予約している（唯一の厳格な規則）。
 * 仕様の `_zed.dev/…` の例は慣習としてドメイン形式の区切りを示しているが、`qwen` は十分に
 * 識別しやすいので短い素の形式 `_qwen/…` を使う。標準メッセージに付けるベンダー固有データは、
 * 同じ名前をキーとして `_meta` の下に置く（`_meta: { "qwen": … }`）。
 */
export const QWEN_METHOD_NS = '_qwen/';
/** Key for vendor `_meta` blocks (capabilities + per-message data). （ベンダー用 `_meta` ブロックのキー。capabilities とメッセージごとのデータに使う） */
export const QWEN_META_KEY = 'qwen';

// 【補足】JSON-RPC の id は数値または文字列（ユニオン型）。null は応答の id でのみ許される
// （パース不能なリクエストへのエラー応答など。JsonRpcError.id を参照）。
export type JsonRpcId = number | string;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

export interface JsonRpcSuccess {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcError {
  jsonrpc: '2.0';
  id: JsonRpcId | null;
  error: JsonRpcErrorObject;
}

// 【補足】方向別のユニオン型。Outbound = デーモンからクライアントへ自発的に送るもの（リクエスト／通知）、
// Inbound = クライアントから受け取り得るもの（リクエスト／通知／デーモン発リクエストへの応答）。
export type JsonRpcOutbound = JsonRpcRequest | JsonRpcNotification;
export type JsonRpcResponse = JsonRpcSuccess | JsonRpcError;
export type JsonRpcInbound =
  | JsonRpcRequest
  | JsonRpcNotification
  | JsonRpcResponse;

// 【補足】`as const` により各値が number ではなくリテラル型（-32700 など）かつ readonly になる。
// Java の static final 定数群に近い使い方。
/** Standard JSON-RPC 2.0 error codes. （JSON-RPC 2.0 標準のエラーコード） */
export const RPC = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

// 【補足】以下の is* 関数は「型ガード（type guard）」。戻り値型 `v is T` により、true を返した
// 分岐の中では引数が T 型として扱われる（Java の instanceof + キャストを 1 つにしたもの）。
// JSON から来た unknown 値を安全に絞り込むために使う。
export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// 【補足】リクエスト判定: method が文字列で、id が null ではない数値／文字列であること。
export function isRequest(m: unknown): m is JsonRpcRequest {
  return (
    isObject(m) &&
    m['jsonrpc'] === '2.0' &&
    typeof m['method'] === 'string' &&
    'id' in m &&
    m['id'] !== null &&
    (typeof m['id'] === 'number' || typeof m['id'] === 'string')
  );
}

// 【補足】通知判定: method はあるが id キー自体が存在しないこと（`id: null` は通知ではなく不正扱い）。
export function isNotification(m: unknown): m is JsonRpcNotification {
  return (
    isObject(m) &&
    m['jsonrpc'] === '2.0' &&
    typeof m['method'] === 'string' &&
    !('id' in m)
  );
}

export function isResponse(m: unknown): m is JsonRpcResponse {
  return (
    isObject(m) &&
    m['jsonrpc'] === '2.0' &&
    !('method' in m) &&
    'id' in m &&
    // JSON-RPC 2.0 §5: EXACTLY one of result/error (XOR). Accepting both
    // would let a buggy client's approval (result + error) be misread as a
    // cancellation by the `'error' in msg` check downstream. A dual-field
    // message therefore fails isRequest/isNotification/isResponse →
    // `parseInbound` rejects it → the POST handler returns 400 (logged by the
    // malformed-request path in index.ts), so the client is told its vote was
    // not accepted (not a silent drop); it can retry with a valid response,
    // and teardown still releases the pending entry if it doesn't.
    //
    // 日本語
    // JSON-RPC 2.0 §5: result と error は「ちょうど一方だけ」（排他的論理和 XOR）。両方を受け入れると、
    // バグのあるクライアントの承認（result + error）が、下流の `'error' in msg` 判定でキャンセルと
    // 誤読されてしまう。そのため両方を持つメッセージは isRequest/isNotification/isResponse の
    // いずれにも該当せず → `parseInbound` が拒否 → POST ハンドラーが 400 を返す（index.ts の
    // 不正リクエストのログ経路で記録される）。こうしてクライアントには自分の投票が受理されなかったことが
    // 伝わり（黙って捨てられるのではない）、正しい応答で再試行できる。再試行しなくても、
    // 接続の後始末（teardown）で保留中エントリは解放される。
    // 【補足】`'result' in m !== 'error' in m` は真偽値同士の不等比較で XOR を表している。
    'result' in m !== 'error' in m
  );
}

// 【補足】ログ汚染に使われ得る文字の正規表現: C0/C1 制御文字（改行・ESC 含む）、ゼロ幅文字、
// 行区切り/段落区切り（U+2028/2029）、双方向テキスト制御文字（U+202A–202E, U+2066–2069）、BOM。
// String.raw を使うのは `\x00` などのエスケープを文字列としてではなく正規表現にそのまま渡すため。
const LOG_SAFE_RE = new RegExp(
  String.raw`[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]`,
  'g',
);

/**
 * Strip terminal control chars from values interpolated into operator-facing
 * stderr logs, so a client-controlled `sessionId`/`method`/error string can't
 * forge or split log lines (log injection). Shared by the transport modules.
 *
 * 日本語
 * オペレーター向けの stderr ログに埋め込む値から端末制御文字を取り除き、クライアントが制御できる
 * `sessionId`／`method`／エラー文字列でログ行を偽造・分割されないようにする（ログインジェクション対策）。
 * トランスポートの各モジュールで共有する。
 */
export function logSafe(s: string): string {
  return s.replace(LOG_SAFE_RE, ' ');
}

// 【補足】以下は JSON-RPC 2.0 メッセージのファクトリ関数群。
//   success: 成功応答、error: エラー応答、notification: 通知、request: リクエスト（デーモン→クライアント）。
// error() の `...(data !== undefined ? { data } : {})` は、data があるときだけプロパティを追加する
// スプレッド構文の定石（undefined のキーを JSON に出さないため）。
export function success(id: JsonRpcId, result: unknown): JsonRpcSuccess {
  return { jsonrpc: '2.0', id, result };
}

export function error(
  id: JsonRpcId | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcError {
  return {
    jsonrpc: '2.0',
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  };
}

export function notification(
  method: string,
  params: unknown,
): JsonRpcNotification {
  return { jsonrpc: '2.0', method, params };
}

export function request(
  id: JsonRpcId,
  method: string,
  params: unknown,
): JsonRpcRequest {
  return { jsonrpc: '2.0', id, method, params };
}

/**
 * Parse a request body into a JSON-RPC message. Returns `{ ok: false }`
 * with a ready-to-send error on malformed JSON or a non-conforming
 * envelope (batch arrays are rejected per RFD §"batch → 501", surfaced
 * here as INVALID_REQUEST since we never reach the 501 path).
 *
 * 日本語
 * リクエストボディを JSON-RPC メッセージとして解釈する。不正な JSON や仕様に沿わないエンベロープの
 * 場合は、そのまま送信できるエラーを持つ `{ ok: false }` を返す（バッチ配列は RFD の
 * 「batch → 501」に従い拒否されるが、ここに 501 の経路は無いので INVALID_REQUEST として返す）。
 *
 * 【補足】戻り値は `ok` を判別子にした判別可能ユニオン（discriminated union）。呼び出し側で
 * `if (!parsed.ok)` と判定すると、以降は `parsed.message` が型安全に参照できる
 * （Java の Result/Either 型に相当）。呼び出し元は index.ts の POST /acp ハンドラー（handleAcpPost）と
 * WS メッセージ処理（handleWsMessage）の 2 か所で、どちらも配列を事前に弾いてから呼ぶため、
 * ここの配列分岐は防御的な保険になっている。
 */
export function parseInbound(
  raw: unknown,
): { ok: true; message: JsonRpcInbound } | { ok: false; error: JsonRpcError } {
  if (Array.isArray(raw)) {
    return {
      ok: false,
      error: error(null, RPC.INVALID_REQUEST, 'JSON-RPC batch not supported'),
    };
  }
  if (isRequest(raw) || isNotification(raw) || isResponse(raw)) {
    return { ok: true, message: raw };
  }
  return {
    ok: false,
    error: error(null, RPC.INVALID_REQUEST, 'Malformed JSON-RPC message'),
  };
}
