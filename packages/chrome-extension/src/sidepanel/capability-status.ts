/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サイドパネルが表示する「ブラウザ連携の状態バナー」の状態を、
// デーモンの /health・/capabilities・/workspace/mcp の結果から導出する純粋関数を提供する。
// config/esbuild.background.config.js でグローバル名 `QwenCapabilityStatus` の IIFE として
// バンドルされ、public/sidepanel.html の <script> で読み込まれる。主な呼び出し元は
// packages/chrome-extension/public/sidepanel.js の probeState()（約 2 秒ごとのポーリング）。
// 副作用がない（chrome API も fetch も使わない）ので、capability-status.test.ts で単体テストしやすい。

// Server name the daemon registers for the runtime adapter. Matched by string
// across the package boundary; capability-status.test.ts pins it against
// CHROME_DEVTOOLS_MCP_SERVER_NAME in packages/cli/src/serve/acp-http/index.ts.
// 日本語
// デーモンがランタイムアダプタ（chrome-devtools MCP サーバー）を登録するときのサーバー名。
// パッケージ境界をまたいで文字列で照合しているため、capability-status.test.ts で
// packages/cli/src/serve/acp-http/index.ts の CHROME_DEVTOOLS_MCP_SERVER_NAME と一致することを固定している。
export const CHROME_DEVTOOLS_SERVER_NAME = 'chrome-devtools';

// Tunnel-endpoint path pattern; capability-status.test.ts pins the same
// literal in run-real-chrome.mjs's acceptance wait.
// トンネルのエンドポイントパスのパターン。capability-status.test.ts で、run-real-chrome.mjs の
// 受け入れ待機処理と同じリテラルであることを固定している。
// 【補足】`/cdp` の直後が文字列末尾・`/`・`?`・`#` のいずれかの場合にマッチする（`/cdpx` は除外）。
export const CDP_TUNNEL_ENDPOINT_PATTERN = /\/cdp(?:$|[/?#])/;

// 【補足】文字列リテラルのユニオン型。Java の enum に相当するが、実体はただの文字列。
// 'down'=デーモン到達不能、'needs-allow-origin'=拡張機能の origin 許可が必要、'chat-only'=CDP トンネル無効、
// 'tunnel-only'=トンネルはあるがブラウザ操作 MCP なし、'automation-*'=ブラウザ操作 MCP の各状態
// （configured=未確認、connected=接続済み、pending=未接続、shadowed=既存設定が優先、unavailable=確認失敗）。
export type CapabilityStatusState =
  | 'down'
  | 'needs-allow-origin'
  | 'chat-only'
  | 'tunnel-only'
  | 'automation-configured'
  | 'automation-connected'
  | 'automation-pending'
  | 'automation-shadowed'
  | 'automation-unavailable';

// 【補足】導出結果。shellReady はデーモン Web UI（チャット画面）を表示してよいか、
// warning はバナーに出す警告文（なければ null）。
export interface CapabilityStatus {
  state: CapabilityStatusState;
  shellReady: boolean;
  warning: string | null;
}

// 【補足】デーモンの `GET /workspace/mcp` 応答のうち、ここで参照する部分だけを表した型。
// 全プロパティを省略可能にして、応答形式が欠けていても安全に扱えるようにしている。
export interface WorkspaceMcpSnapshot {
  initialized?: boolean;
  discoveryState?: string;
  servers?: ReadonlyArray<{
    name?: string;
    mcpStatus?: string;
    config?: { args?: readonly string[] };
  }>;
}

// 【補足】判定の優先順位（上から順に評価し、最初に当てはまったものを返す）:
//   1. デーモン到達不能 → 'down'
//   2. features に 'allow_origin' がない → 'needs-allow-origin'
//   3. 'cdp_tunnel_over_ws' がない → 'chat-only'
//   4. 'browser_automation_mcp' がない → 'tunnel-only'
//   5. mcpSnapshot が null（取得失敗）→ 'automation-unavailable'
//   6. スナップショットがあれば chrome-devtools サーバーの有無・接続先・接続状態を調べる
//   7. undefined（まだ取得していない）→ 'automation-configured'
// mcpSnapshot は null（取得失敗）と undefined（未取得）を区別している点に注意。
export function deriveCapabilityStatus(
  daemonReachable: boolean,
  features: readonly string[],
  mcpSnapshot?: WorkspaceMcpSnapshot | null,
  baseUrl?: string,
): CapabilityStatus {
  if (!daemonReachable) {
    return { state: 'down', shellReady: false, warning: null };
  }
  if (!features.includes('allow_origin')) {
    return {
      state: 'needs-allow-origin',
      shellReady: false,
      warning: null,
    };
  }
  if (!features.includes('cdp_tunnel_over_ws')) {
    return {
      state: 'chat-only',
      shellReady: true,
      warning: 'Browser bridge is disabled for this daemon.',
    };
  }
  if (!features.includes('browser_automation_mcp')) {
    return {
      state: 'tunnel-only',
      shellReady: true,
      warning:
        'Browser tools are unavailable. They require QWEN_CDP_MCP_COMMAND and an auth-free loopback daemon.',
    };
  }
  if (mcpSnapshot === null) {
    return {
      state: 'automation-unavailable',
      shellReady: true,
      warning: 'Browser tools status could not be verified.',
    };
  }

  if (mcpSnapshot) {
    // The ACP child serves an idle placeholder ({ initialized: false,
    // discoveryState: 'not_started', servers: [] }) before the first session,
    // after the child is reaped, and on cold-start preheat timeout. That is
    // "no data yet", not "adapter missing". A live daemon, however, reports
    // discoveryState: 'not_started' permanently next to a populated servers
    // array (the chrome-devtools entry comes from the daemon MCP pool, not the
    // config-level discovery state), so this branch only applies when there are
    // genuinely no servers to inspect yet.
    // 日本語
    // ACP 子プロセスは、最初のセッション開始前・子プロセス回収後・コールドスタートの事前起動タイムアウト時に
    // アイドル用のプレースホルダ（{ initialized: false, discoveryState: 'not_started', servers: [] }）を返す。
    // これは「アダプタがない」ではなく「まだデータがない」という意味。ただし稼働中のデーモンは、
    // servers 配列が埋まっていても discoveryState: 'not_started' を恒常的に返す（chrome-devtools の
    // エントリは設定レベルの探索状態ではなくデーモンの MCP プールから来るため）。よってこの分岐は、
    // 調べるべきサーバーが本当にまだ存在しない場合にだけ適用する。
    if (
      (mcpSnapshot.initialized === false ||
        mcpSnapshot.discoveryState === 'not_started') &&
      !mcpSnapshot.servers?.length
    ) {
      return {
        state: 'automation-configured',
        shellReady: true,
        warning: 'Browser tools status is unknown until a chat session starts.',
      };
    }

    const server = mcpSnapshot.servers?.find(
      (candidate) => candidate.name === CHROME_DEVTOOLS_SERVER_NAME,
    );
    if (!server) {
      return {
        state: 'automation-pending',
        shellReady: true,
        warning:
          'Browser tools are configured but the adapter is not connected.',
      };
    }
    // 【補足】chrome-devtools サーバーの起動引数のどれかが、このデーモンの `/cdp` トンネルを指しているかを調べる。
    // `--browserUrl=http://...` のような `--名前=` 接頭辞を外して URL 部分だけを比較する。
    // 指していなければ、ユーザー自身が設定した別の chrome-devtools MCP が拡張機能のトンネルより
    // 優先されている（shadowed）と判断する。baseUrl 不明時はパターン一致だけで OK とする。
    const usesTunnel = server.config?.args?.some((arg) => {
      const candidate = arg.replace(/^--?[\w-]+=/, '');
      if (!CDP_TUNNEL_ENDPOINT_PATTERN.test(candidate)) return false;
      if (!baseUrl) return true;
      try {
        const argUrl = new URL(candidate);
        const daemonUrl = new URL(baseUrl);
        // The panel treats every loopback spelling as one host (isLoopback in
        // sidepanel.js), so a daemon bound to `localhost`/`::1` is the same
        // tunnel as the default 127.0.0.1 bind, not a shadowing config.
        // パネルはループバックの表記ゆれをすべて同一ホストとして扱う（sidepanel.js の isLoopback）。
        // そのため `localhost`/`::1` に bind したデーモンも既定の 127.0.0.1 と同じトンネルであり、
        // 優先されている別設定（shadowing）とはみなさない。
        const loopback = (host: string) => {
          const bare = host.replace(/^\[|\]$/g, '');
          return bare === 'localhost' || bare === '127.0.0.1' || bare === '::1'
            ? 'loopback'
            : bare;
        };
        return (
          loopback(argUrl.hostname) === loopback(daemonUrl.hostname) &&
          argUrl.port === daemonUrl.port
        );
      } catch {
        return false;
      }
    });
    if (!usesTunnel) {
      return {
        state: 'automation-shadowed',
        shellReady: true,
        warning:
          'An existing chrome-devtools MCP configuration is taking precedence. Disable or rename it to use the extension tunnel.',
      };
    }
    if (server.mcpStatus !== 'connected') {
      return {
        state: 'automation-pending',
        shellReady: true,
        warning:
          'Browser tools are configured but the adapter is not connected.',
      };
    }
    return { state: 'automation-connected', shellReady: true, warning: null };
  }
  return {
    state: 'automation-configured',
    shellReady: true,
    warning: 'Browser tools status is unknown until a chat session starts.',
  };
}
