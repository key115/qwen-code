/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Minimal socket abstraction shared by the realtime client and its tests.
 *
 * Ported verbatim from packages/cli/src/ui/voice/voice-stream-session.ts so
 * the ported realtime client (and its FakeSocket-based tests) keep the exact
 * injection seam they were written against.
 *
 * 日本語
 * Realtime クライアントとそのテストで共有する、最小限のソケット抽象。
 * packages/cli/src/ui/voice/voice-stream-session.ts からそのまま移植しており、移植後の
 * Realtime クライアント（と FakeSocket を使うテスト）が、元々想定していた差し込み口（injection seam）を
 * そのまま使えるようにしている。
 * 【補足】ws ライブラリの WebSocket が持つメンバーのうち、使うものだけを列挙した構造的型（structural type）。
 * TypeScript は Java と違い「implements 宣言」がなくても形が合えば代入できるため、本物の WebSocket も
 * テスト用の偽物も、この型として扱える。利用箇所: realtime/realtime-session.ts、proactive/realtime-monitor.ts。
 * - readyState / OPEN: 接続状態と「接続中」を表す定数（readyState === OPEN で送信可能か判定する）。
 * - bufferedAmount: 未送信のまま溜まっているバイト数（送信の詰まり検知に使う）。
 * - on(event, cb): 'open' / 'message' / 'close' / 'error' などのイベント購読（Node の EventEmitter 形式）。
 */
export interface SocketLike {
  readyState: number;
  OPEN: number;
  bufferedAmount?: number;
  send: (data: string | Uint8Array) => void;
  close: () => void;
  on: (event: string, cb: (...args: unknown[]) => void) => void;
}

/**
 * Derive the WebSocket origin for a DashScope-style HTTP base URL: swap the
 * scheme and strip a trailing `/compatible-mode/v1` or `/v1` path prefix.
 *
 * 日本語
 * DashScope 形式の HTTP ベース URL から WebSocket の接続先ベースを求める。スキームを
 * ws/wss に差し替え、末尾の `/compatible-mode/v1` または `/v1` のパスを取り除く。
 * 【補足】例: `https://dashscope.aliyuncs.com/compatible-mode/v1` → `wss://dashscope.aliyuncs.com`。
 * 呼び出し元は realtime-session.ts で、この戻り値に Realtime 用のパスを付けて接続 URL を作る。
 */
export function deriveWebSocketBase(baseUrl: string): string {
  const url = new URL(baseUrl);
  const wsScheme = url.protocol === 'https:' ? 'wss:' : 'ws:';
  let prefix = url.pathname.replace(/\/+$/, '');
  if (prefix.endsWith('/compatible-mode/v1')) {
    prefix = prefix.slice(0, -'/compatible-mode/v1'.length);
  } else if (prefix.endsWith('/v1')) {
    prefix = prefix.slice(0, -'/v1'.length);
  }
  return `${wsScheme}//${url.host}${prefix}`;
}
