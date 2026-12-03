/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SDK クライアントがデーモン（`qwen serve`）と通信する方式
// （トランスポート）を自動選択する negotiateTransport() を提供する。
// - デーモンの GET /capabilities が返す `transports` 配列を見て、
//   acp-ws（WebSocket）> acp-http > rest（REST + SSE）の優先順で使えるものを選ぶ。
// - デーモン側の広告は packages/cli/src/serve/routes/capabilities.ts で行われる。
// - 戻り値の DaemonTransport は DaemonClient のコンストラクタ（transport オプション）に渡す想定。
// どれも失敗した場合は常に存在する REST へフォールバックするので、例外を投げずに必ず何かを返す。

import type { DaemonTransport } from './DaemonTransport.js';

// ---------------------------------------------------------------------------
// Transport negotiation
// ---------------------------------------------------------------------------
// トランスポートのネゴシエーション（自動選択）

/** Options for {@link negotiateTransport}. （{@link negotiateTransport} のオプション） */
export interface NegotiateTransportOptions {
  /** Timeout for the complete capabilities body and WS handshake. Default 5000ms. （capabilities 応答本体の受信と WS ハンドシェイクそれぞれのタイムアウト。既定 5000ms） */
  probeTimeoutMs?: number;
  /**
   * `fetch` implementation used for the capabilities probe and threaded
   * into the constructed REST / ACP-HTTP transport. Defaults to the
   * global `fetch`. Supply this to inject auth headers, a proxy agent, or
   * a test double in environments where the global isn't what you want.
   *
   * 日本語
   * capabilities の探査（probe）に使い、さらに生成する REST / ACP-HTTP トランスポートにも
   * 引き継がれる `fetch` 実装。既定はグローバルの `fetch`。認証ヘッダーの注入、
   * プロキシエージェントの利用、テスト用の差し替え（test double）などが必要な環境で指定する。
   */
  fetchFn?: typeof globalThis.fetch;
}

/**
 * Auto-detect the best available transport by probing the daemon's
 * `GET /capabilities` endpoint and inspecting the `transports` array.
 *
 * Preference order: `acp-ws` > `acp-http` > `rest`.
 *
 * For `acp-ws`, a WebSocket probe with timeout is performed. If the
 * probe fails (timeout, connection refused, etc.), the next-best
 * transport is tried.
 *
 * When the daemon's `/capabilities` response does not include a
 * `transports` field, the factory falls back to REST (the universal
 * baseline).
 *
 * Usage:
 * ```ts
 * const transport = await negotiateTransport(baseUrl, token);
 * const client = new DaemonClient({ baseUrl, token, transport });
 * ```
 *
 * 日本語
 * デーモンの `GET /capabilities` エンドポイントを探査し、`transports` 配列を調べて
 * 利用可能な最良のトランスポートを自動検出する。
 *
 * 優先順位: `acp-ws` > `acp-http` > `rest`。
 *
 * `acp-ws` の場合はタイムアウト付きで WebSocket の接続確認を行い、失敗したら
 * （タイムアウト、接続拒否など）次に良いトランスポートを試す。
 *
 * `/capabilities` の応答に `transports` フィールドが無い場合は、どのデーモンでも使える
 * 共通の基本方式である REST にフォールバックする。
 *
 * 【補足】処理の流れ:
 * 1. /capabilities を fetch して transports 配列を得る（失敗しても空配列のまま続行）。
 * 2. 'acp-ws' があれば WS トランスポートを作り、実際に 1 リクエスト流して疎通確認する。
 * 3. だめなら 'acp-http' があればそれを返す（疎通確認なし）。
 * 4. 最後に RestSseTransport を返す。
 * token は `Authorization: Bearer <token>` として送られる。
 */
export async function negotiateTransport(
  baseUrl: string,
  token?: string,
  opts?: NegotiateTransportOptions,
): Promise<DaemonTransport> {
  const fetchFn = opts?.fetchFn ?? globalThis.fetch.bind(globalThis);
  const probeTimeoutMs = opts?.probeTimeoutMs ?? 5_000;

  // Lazy imports to avoid circular module initialization. These
  // modules are always available at runtime (same package), but we
  // don't want to eagerly load ACP transports when the caller never
  // negotiates.
  //
  // 日本語
  // モジュール初期化時の循環参照を避けるため遅延 import（動的 import()）にしている。
  // これらは同一パッケージ内なので実行時には必ず存在するが、ネゴシエーションを
  // 行わない呼び出し元にまで ACP トランスポートを先読みさせたくない。
  // 【補足】`await import(...)` は ESM の動的 import で、Java の Class.forName による
  // 遅延ロードに近い。戻り値はモジュールオブジェクトなので分割代入でクラスを取り出す。
  const { RestSseTransport } = await import('./RestSseTransport.js');

  // Probe capabilities.
  // capabilities を探査する。
  const headers: Record<string, string> = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;

  let transports: string[] = [];
  try {
    // 【補足】AbortController でタイムアウトを実装する。probeTimeoutMs 経過で abort() すると
    // fetch が AbortError で reject され、下の catch に落ちて REST へフォールバックする。
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), probeTimeoutMs);
    try {
      const res = await fetchFn(`${baseUrl}/capabilities`, {
        headers,
        signal: ctrl.signal,
      });
      if (res.ok) {
        const caps = (await res.json()) as {
          transports?: string[];
          [key: string]: unknown;
        };
        transports = Array.isArray(caps.transports) ? caps.transports : [];
      }
    } catch {
      // Probe failed — fall through to REST.
      // 探査失敗 — REST へフォールバックする。
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // Outer catch for timer setup errors (unlikely).
    // タイマー設定時のエラー用の外側の catch（まず起きない）。
  }

  // Try best available in preference order.
  // 優先順位に従って、利用可能な最良のものを試す。
  if (transports.includes('acp-ws')) {
    try {
      const { AcpWsTransport } = await import('./AcpWsTransport.js');
      // Convert http(s) → ws(s) for the WS URL.
      // WS 用の URL にするため http(s) → ws(s) へ変換する。
      const wsUrl = baseUrl.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:');
      const transport = new AcpWsTransport(wsUrl + '/acp', token, fetchFn);
      // Probe: try to connect with a timeout.
      // 探査: タイムアウト付きで接続を試みる。
      // 【補足】Promise.race で「WS 経由の実リクエスト」と「probeTimeoutMs 後に null を返すタイマー」
      // を競わせる。先に応答が来れば WS が使えると判断して採用し、null（時間切れ）なら破棄する。
      let probeTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const probeRes = await Promise.race([
          transport.fetch(`${baseUrl}/capabilities`, { method: 'GET' }),
          new Promise<null>((resolve) => {
            probeTimer = setTimeout(() => resolve(null), probeTimeoutMs);
          }),
        ]);
        if (probeRes) {
          return transport;
        }
        // Probe timed out — dispose and try next.
        // 探査がタイムアウト — 破棄して次を試す。
        // 【補足】dispose しないと WebSocket 接続や再接続タイマーが残り、プロセスが終了しなくなる恐れがある。
        try {
          transport.dispose();
        } catch {
          /* ignore dispose errors （dispose 時のエラーは無視する） */
        }
      } catch {
        // WS probe failed — dispose and try next.
        // WS の探査に失敗 — 破棄して次を試す。
        try {
          transport.dispose();
        } catch {
          /* ignore dispose errors （dispose 時のエラーは無視する） */
        }
      } finally {
        clearTimeout(probeTimer);
      }
    } catch {
      // WS import/creation failed — try next.
      // WS の import か生成に失敗 — 次を試す。
    }
  }

  if (transports.includes('acp-http')) {
    try {
      const { AcpHttpTransport } = await import('./AcpHttpTransport.js');
      return new AcpHttpTransport(baseUrl, token, fetchFn);
    } catch {
      // ACP-HTTP creation failed — fall back to REST.
      // ACP-HTTP の生成に失敗 — REST へフォールバックする。
    }
  }

  // Universal fallback.
  // どのデーモンでも使える最終フォールバック。
  return new RestSseTransport(baseUrl, token, fetchFn);
}
