/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { statSync } from 'node:fs';
import { posix } from 'node:path';

// 【補足】このファイルの役割: Browser Use の「ブリッジ」プロトコルの共有定義。
// 通信経路は 3 者構成:
//   SDK（ChromeExtensionTransport, Node REPL カーネル内）
//     ⇄ UNIX ソケット / 名前付きパイプ（4 バイト長 + JSON のフレーム, transport/framing.ts）
//   Native Host（native-host/index.ts, Chrome が起動する別プロセス）
//     ⇄ Chrome Native Messaging（stdin/stdout, 同じ長さプレフィックス形式）
//   Chrome 拡張（packages/chrome-extension/src/background/browser-use-bridge.js）
// ここではプロトコル版数・Host 名・信頼する拡張 ID・フレーム上限・既定ソケットパスの導出と、
// やり取りするメッセージ型（hello / request / response / event）を定義する。
// 両端（CLI 側と Host 側）が同じ定数・同じ導出規則を使うことが前提になっている。

// 【補足】ブリッジのプロトコル版。CLI・Host・拡張の三者で一致しないと
// EXTENSION_VERSION_MISMATCH エラーになる。
export const CHROME_BRIDGE_PROTOCOL_VERSION = 3;
// Protocol 3 registers under its own host name and launcher. Qwen Code
// releases speaking protocol 2 re-register `com.qwen.browser` (and its
// `native-host.sh` launcher) on every first use, so sharing that name would
// let any older CLI point Chrome back at a protocol 2 Host.
//
// 日本語
// プロトコル 3 は独自の Host 名と起動スクリプト（launcher）で登録する。プロトコル 2 を話す
// Qwen Code のリリースは、初回利用のたびに `com.qwen.browser`（とその `native-host.sh`
// launcher）を再登録するため、同じ名前を共有すると古い CLI が Chrome の参照先を
// プロトコル 2 の Host に戻せてしまう。
export const CHROME_NATIVE_HOST_NAME = 'com.qwen.browser_use';
// Bump whenever the Host changes without a protocol change. First use reuses
// an installed Host of the same protocol, so without a higher revision a Host
// fix would never reach a user who already installed one.
//
// 日本語
// プロトコルを変えずに Host を変更したときは必ずこの値を上げる。初回利用時は同じプロトコルの
// インストール済み Host を再利用するので、リビジョンを上げないと、既にインストール済みの
// ユーザーには Host の修正が永遠に届かない。
export const CHROME_NATIVE_HOST_REVISION = 2;
// The id an unpacked build keeps, pinned by the manifest key, and the id the
// Chrome Web Store assigned the listing, which rejects that key. A user's
// extension carries one or the other, so both reach the Host. Adding an id
// here means bumping CHROME_NATIVE_HOST_REVISION in the same change: the Host
// bundles this set, and an installed Host of the same revision is reused
// rather than replaced, so without the bump it would keep rejecting the id.
//
// 日本語
// 1 つ目は展開（unpacked）ビルドが持つ ID で、マニフェストの key によって固定される。
// 2 つ目は Chrome ウェブストアが掲載物に割り当てた ID で、ストアはその key を受け付けない。
// ユーザーの拡張はどちらか一方を持つため、両方が Host に到達できるようにする。
// ここに ID を追加する場合は、同じ変更で CHROME_NATIVE_HOST_REVISION も上げること。
// Host はこの ID 集合を同梱しており、同じリビジョンのインストール済み Host は置き換えられずに
// 再利用されるので、上げないと Host はその ID を拒否し続ける。
export const CHROME_EXTENSION_ID = 'idkijaaipeeinemigojbjkmfmabokbdk';
export const CHROME_WEB_STORE_EXTENSION_ID = 'hdhmmjclhibojdddmancfgbkleahfaph';
// Where users install the extension. The store resolves any slug to the
// listing's current one by id, so this link survives a rename.
// ユーザーが拡張をインストールする場所。ストアは任意のスラッグ（URL 中の名前部分）を ID から
// 掲載物の現在のものへ解決するので、このリンクは名称変更後も有効。
export const CHROME_WEB_STORE_URL =
  'https://chromewebstore.google.com/detail/qwen-code/' +
  CHROME_WEB_STORE_EXTENSION_ID;
export const CHROME_EXTENSION_IDS: readonly string[] = [
  CHROME_EXTENSION_ID,
  CHROME_WEB_STORE_EXTENSION_ID,
];
// 【補足】1 フレームの最大バイト数（16 MiB）。framing.ts の encode/decode 両方で検査し、
// 異常に大きい長さヘッダーによるメモリ枯渇を防ぐ。
export const MAX_BRIDGE_FRAME_BYTES = 16 * 1024 * 1024;

// Operation deadlines (core/schemas.ts timeoutMs) may reach 120s, and every
// Playwright CDP command rides one bridge request: the request must outlive
// the operation's own timeout so the caller's deadline reports first.
//
// 日本語
// 操作の期限（core/schemas.ts の timeoutMs）は最大 120 秒になりうる。Playwright の CDP コマンドは
// 1 つずつブリッジのリクエストに載るので、リクエストは操作自身のタイムアウトより長く生きる
// 必要がある。そうすれば呼び出し側の期限切れが先に報告される（より分かりやすいエラーになる）。
export const CDP_REQUEST_TIMEOUT_MS = 130_000;

// 【補足】既定のブリッジソケットパスを求める。優先順位:
//   1. 環境変数 QWEN_BROWSER_USE_SOCKET_PATH（テストや managed-chrome.ts が上書きに使う）
//   2. Windows: ユーザー名入りの名前付きパイプ \\.\pipe\qwen-browser-use-<user>
//   3. それ以外: defaultChromeBridgeSocketDirectory(uid)/bridge.sock
// 呼び出し元: discovery.ts の chromeDiscoveryDirectory()、ChromeExtensionTransport のコンストラクター、
// native-host/index.ts（上書き時）。
export function defaultChromeBridgeSocketPath(
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const configured = environment.QWEN_BROWSER_USE_SOCKET_PATH?.trim();
  if (configured) return configured;
  if (process.platform === 'win32') {
    const identity =
      environment.USERNAME?.replace(/[^a-zA-Z0-9_.-]/g, '_') || 'default';
    return `\\\\.\\pipe\\qwen-browser-use-${identity}`;
  }
  const uid =
    typeof process.getuid === 'function' ? process.getuid() : 'default';
  // The win32 branch returned above; keep the remaining join POSIX so the
  // derived path is a pure function of uid and platform on every host.
  // win32 の分岐は上で return 済み。残りの結合は POSIX 形式に固定し、導出されるパスが
  // どのホストでも uid とプラットフォームだけで決まる純粋関数になるようにする。
  return posix.join(defaultChromeBridgeSocketDirectory(uid), 'bridge.sock');
}

interface DirectoryStat {
  isDirectory(): boolean;
  uid: number;
  mode: number;
}

// The world-writable temp root lets any local user squat a predictable
// socket name (or its recovery lock) and deny the bridge permanently.
// Prefer a per-user directory when the platform offers one; otherwise fall
// back to a per-user directory directly under the sticky temp root, which
// the bridge server creates 0700 and verifies before binding. A shared
// intermediate directory would belong to whichever user created it first,
// so the fallback never inserts one. The choice must stay a pure
// function of uid and platform — never of $TMPDIR/$XDG_RUNTIME_DIR — so the
// CLI and the Chrome-launched native host derive the same path without
// sharing an environment.
//
// 日本語
// 誰でも書き込める一時ディレクトリ直下だと、ローカルの任意のユーザーが予測可能なソケット名
// （またはその復旧用ロック）を先取り（squat）して、ブリッジを恒久的に使えなくできてしまう。
// プラットフォームがユーザー専用ディレクトリを提供していればそれを優先し、無ければ
// スティッキービット付き一時ルート直下のユーザー専用ディレクトリにフォールバックする。
// このディレクトリはブリッジのサーバーが 0700 で作成し、bind 前に検証する。共有の中間
// ディレクトリを挟むと最初に作ったユーザーの所有になってしまうため、フォールバックでは
// 中間ディレクトリを一切作らない。この選択は uid とプラットフォームだけの純粋関数で
// なければならず、$TMPDIR や $XDG_RUNTIME_DIR に依存してはならない。CLI と、Chrome が起動する
// Native Host は環境変数を共有しないが、それでも同じパスを導出できる必要があるため。
//
// 【補足】/run/user/<uid> は、存在し・ディレクトリで・所有者が本人で・group/other に権限が無い
// （mode & 0o077 === 0）場合にだけ採用する。stat は引数で差し替え可能（テスト用）。
export function defaultChromeBridgeSocketDirectory(
  uid: number | 'default',
  platform: NodeJS.Platform = process.platform,
  stat: (path: string) => DirectoryStat | undefined = statDirectory,
): string {
  if (platform !== 'win32' && typeof uid === 'number') {
    const runtimeDir = `/run/user/${uid}`;
    const info = stat(runtimeDir);
    if (
      info !== undefined &&
      info.isDirectory() &&
      info.uid === uid &&
      (info.mode & 0o077) === 0
    )
      return runtimeDir;
  }
  const base = platform === 'darwin' ? '/private/tmp' : '/tmp';
  return posix.join(base, `qwen-browser-use-${uid}`);
}

// 【補足】存在しないなど stat に失敗したら undefined を返す（例外にしない）。
function statDirectory(path: string): DirectoryStat | undefined {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}

// 【補足】接続確立時の挨拶メッセージ。拡張 → Host（stdin）で最初に送られ、Host はそこに
// hostInstanceId と接続ごとの browserSessionId を付け足して SDK クライアントへ返す。
// extensionInstanceId は Chrome プロファイルごとの拡張インスタンスを識別する。
export interface BridgeHello {
  type: 'hello';
  protocolVersion: number;
  extensionId: string;
  extensionInstanceId: string;
  hostInstanceId?: string;
  browserSessionId?: string;
}

// 【補足】SDK → Host → 拡張へのリクエスト。id で応答（BridgeResponse）と対応付ける。
// browserSessionId は、1 つの Host を共有する複数の SDK クライアントを区別するためのもの。
export interface BridgeRequest {
  type: 'request';
  browserSessionId?: string;
  id: string;
  method: string;
  params: Record<string, unknown>;
}

// 【補足】リクエストへの応答。ok=false のとき error.code は拡張側のエラーコードで、
// chrome-extension-transport.ts の bridgeRuntimeErrorCode() で RuntimeErrorCode に変換される。
export interface BridgeResponse {
  type: 'response';
  browserSessionId?: string;
  id: string;
  ok: boolean;
  result?: unknown;
  error?: { code?: string; message?: string };
}

/**
 * Pushed by the extension without a request: CDP events for an attached tab
 * (method/params as Chrome emits them) plus extension lifecycle notices
 * (`qwenBrowser.detached`, `qwenBrowser.tabRemoved`).
 *
 * 日本語
 * 拡張がリクエスト無しで送ってくる（push する）メッセージ。アタッチ済みタブの CDP イベント
 * （method/params は Chrome が出したまま）と、拡張のライフサイクル通知
 * （`qwenBrowser.detached`、`qwenBrowser.tabRemoved`）がある。
 */
export interface BridgeEvent {
  type: 'event';
  browserSessionId?: string;
  tabId: number;
  method: string;
  params: unknown;
  /** Present for events from a child target session (out-of-process iframe). （子ターゲットセッション（別プロセスの iframe）からのイベントのときだけ存在する） */
  sessionId?: string;
}

// 【補足】判別可能なユニオン型（discriminated union）。`type` フィールドの値で
// switch/if すると TypeScript が該当するインターフェースに型を絞り込む。
export type BridgeMessage =
  | BridgeHello
  | BridgeRequest
  | BridgeResponse
  | BridgeEvent;
