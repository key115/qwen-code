/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: desktop-relay（手元の Mac をリモートの Qwen Code セッションに
// 貸し出す機能）全体で共有する定数とパスを定義する。cli.ts（install/uninstall/status）、
// runtime.ts（ループバックポート、同意ダイアログのロック用ポート）、mcp-child-relay.ts
// （中継応答サイズ・タイムアウト上限）、acp-relay.ts（登録用サーバー名）から参照される。
import os from 'node:os';
import path from 'node:path';

/**
 * Loopback port launchd listens on. The Web Shell dials the same number
 * (`packages/web-shell/client/desktop-relay/desktop-relay-client.ts`).
 *
 * 日本語
 * launchd が待ち受けるループバック（127.0.0.1）のポート番号。Web Shell も同じ番号に接続する
 * （`packages/web-shell/client/desktop-relay/desktop-relay-client.ts`）。
 * 【補足】値を変える場合は Web Shell 側と同時に変更する必要がある。
 */
export const DESKTOP_RELAY_PORT = 47821;

// 【補足】launchd のジョブラベル（LaunchAgent の plist ファイル名にも使われる）。
export const DESKTOP_RELAY_LABEL = 'com.qwencode.desktop-relay';

/**
 * Keep the reverse-channel registration distinct from a configured node-repl
 * server. The daemon deliberately rejects client MCP servers that shadow
 * settings, and remote hosts commonly already have node-repl configured.
 *
 * 日本語
 * 逆方向チャネル（reverse channel）での登録名を、設定済みの node-repl サーバーと区別する。
 * デーモンは設定（settings）と名前が衝突するクライアント側 MCP サーバーを意図的に拒否し、
 * またリモートホストには node-repl がすでに設定されていることが多いため。
 */
export const DESKTOP_RELAY_SERVER_NAME = 'desktop-node-repl';

/** Same version as the standalone runtime and its SDK dependency. （スタンドアロン版ランタイムおよびその SDK 依存と同じバージョン。install 時に一緒に入れる @qwen-code/cua-sdk のバージョン） */
export const DESKTOP_RELAY_CUA_SDK_VERSION = '0.27.0';

/**
 * The daemon drops `/acp` frames above 10 MB; leave room for the
 * `mcp_message` envelope around a reply.
 *
 * 日本語
 * デーモンは 10MB を超える `/acp` フレームを破棄するため、応答を包む `mcp_message`
 * エンベロープ分の余裕を残しておく（9MiB）。
 * 【補足】mcp-child-relay.ts の fitToFrame() がこの値を超える応答をエラーに置き換える。
 */
export const MAX_RELAYED_REPLY_BYTES = 9 * 1024 * 1024;

/** Leaves cancellation grace and transport time within the daemon's 30 s limit. （デーモンの 30 秒制限の中に、キャンセル猶予と転送時間を残すための上限） */
// 【補足】mcp-child-relay.ts の clampExecutionTime() が `js` ツールの timeout_ms をこの値に切り詰める。
export const MAX_RELAYED_TIMEOUT_MS = 20_000;

// 【補足】ランタイム（npm install 先）と状態ファイル active.json を置く既定ディレクトリ ~/.qwen/desktop-relay。
export function defaultRelayHome(): string {
  return path.join(os.homedir(), '.qwen', 'desktop-relay');
}

// 【補足】ユーザーの LaunchAgent plist の配置先（~/Library/LaunchAgents/<label>.plist）。
export function launchAgentPlistPath(): string {
  return path.join(
    os.homedir(),
    'Library',
    'LaunchAgents',
    `${DESKTOP_RELAY_LABEL}.plist`,
  );
}
