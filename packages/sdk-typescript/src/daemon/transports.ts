/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Opt-in transport surface: `@qwen-code/sdk/daemon/transports`.
 *
 * The default `@qwen-code/sdk/daemon` barrel deliberately ships only the
 * `DaemonTransport` interface and the lightweight `RestSseTransport` *type*
 * so its browser bundle stays under budget (see `scripts/build.js`
 * `MAX_DAEMON_BROWSER_BUNDLE_BYTES`). The concrete ACP transports —
 * `AcpHttpTransport` (native `supportsReplay` + `Last-Event-ID` resume),
 * `AcpWsTransport`, the `AutoReconnectTransport` wrapper, and the
 * `negotiateTransport` factory — pull in their own framing/SSE code, so
 * they live behind this separate subpath. Consumers that only need REST
 * never pay for them; consumers that want resumable ACP-over-HTTP opt in
 * with one import:
 *
 * ```ts
 * import {
 *   negotiateTransport,
 *   AcpHttpTransport,
 * } from '@qwen-code/sdk/daemon/transports';
 *
 * const transport = await negotiateTransport(baseUrl, token);
 * const client = new DaemonClient({ baseUrl, token, transport });
 * ```
 *
 * 日本語
 * オプトイン（必要な人だけが使う）の transport 群の公開窓口: `@qwen-code/sdk/daemon/transports`。
 *
 * 既定の `@qwen-code/sdk/daemon` のバレル（barrel = まとめて再エクスポートするファイル）は、
 * ブラウザ向けバンドルのサイズを予算内に収めるため（`scripts/build.js` の
 * `MAX_DAEMON_BROWSER_BUNDLE_BYTES` 参照）、`DaemonTransport` インターフェースと軽量な
 * `RestSseTransport` の *型* だけを意図的に含めている。具体的な ACP transport —
 * `AcpHttpTransport`（ネイティブの `supportsReplay` と `Last-Event-ID` による再開に対応）、
 * `AcpWsTransport`、`AutoReconnectTransport` ラッパー、`negotiateTransport` ファクトリ — は
 * 独自のフレーミング/SSE コードを含むため、この別サブパスに置いている。REST だけを使う利用者は
 * そのコストを払わずに済み、再開可能な ACP-over-HTTP を使いたい利用者は上の例のように 1 つの import で導入できる。
 */

// 【補足】このファイルの役割: 上記のとおり、各 transport 実装クラスを再エクスポートするだけ。
// package.json の exports でサブパス `./daemon/transports` に割り当てられている。
// transport は DaemonClient がデーモン（qwen serve）と通信する手段（REST+SSE / ACP over HTTP / WebSocket）。

export { AcpHttpTransport } from './AcpHttpTransport.js';
export { AcpWsTransport } from './AcpWsTransport.js';
export {
  AutoReconnectTransport,
  type TransportFactory,
} from './AutoReconnectTransport.js';
export { RestSseTransport } from './RestSseTransport.js';
export {
  negotiateTransport,
  type NegotiateTransportOptions,
} from './negotiateTransport.js';
