/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サイドパネルの状態バナーを決める純粋関数
// `deriveCapabilityStatus()`（capability-status.ts）のテスト。
// 引数は (1) デーモンに到達できたか、(2) デーモンの /capabilities が返す機能名の配列、
// (3) /workspace/mcp のスナップショット（null=取得失敗、undefined=未取得）、(4) デーモンの baseUrl。
// 戻り値の state / shellReady / warning が、各状況で期待どおりかを表形式的に確認する。
// 後半の 'cross-package contracts' は、別パッケージ（packages/cli）のソースと定数がずれていないかを
// ソースファイルを文字列として読んで照合する「契約テスト」。
// 本体は public/sidepanel.js の probeState() から定期的に呼ばれる。

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CDP_TUNNEL_ENDPOINT_PATTERN,
  CHROME_DEVTOOLS_SERVER_NAME,
  deriveCapabilityStatus,
} from './capability-status.js';

// 【補足】テストは判定の優先順位どおりに並んでいる:
// down → needs-allow-origin → chat-only → tunnel-only → automation-*（MCP の状態別）。
// 'automation-shadowed'（既存の chrome-devtools MCP 設定が拡張機能のトンネルより優先されている）
// の判定は、MCP サーバーの起動引数に「このデーモンの /cdp エンドポイント」が含まれるかで行う。
// 後半のテストの多くはその照合の誤判定（偽陽性・偽陰性）を防ぐためのもの。
describe('deriveCapabilityStatus', () => {
  // 【補足】デーモンが止まっていれば、機能一覧を見る前に 'down' を返すこと。
  it('reports a stopped daemon before inspecting capabilities', () => {
    expect(deriveCapabilityStatus(false, [])).toEqual({
      state: 'down',
      shellReady: false,
      warning: null,
    });
  });

  // 【補足】デーモンが拡張機能の origin（chrome-extension://...）を許可していなければ、
  // Web Shell（チャット UI）を iframe で表示できないので shellReady=false。
  it('requires the extension origin before framing the Web Shell', () => {
    expect(deriveCapabilityStatus(true, ['health'])).toEqual({
      state: 'needs-allow-origin',
      shellReady: false,
      warning: null,
    });
  });

  // 【補足】チャットは使えるが、CDP（Chrome DevTools Protocol）トンネルが無効な場合は警告付きの 'chat-only'。
  it('warns when chat is ready without the CDP tunnel', () => {
    expect(deriveCapabilityStatus(true, ['allow_origin'])).toEqual({
      state: 'chat-only',
      shellReady: true,
      warning: 'Browser bridge is disabled for this daemon.',
    });
  });

  // 【補足】トンネルはあるが、ブラウザを操作する MCP アダプタ（browser_automation_mcp）が無い場合。
  it('warns when the CDP tunnel is ready without an automation adapter', () => {
    expect(
      deriveCapabilityStatus(true, ['allow_origin', 'cdp_tunnel_over_ws']),
    ).toEqual({
      state: 'tunnel-only',
      shellReady: true,
      warning:
        'Browser tools are unavailable. They require QWEN_CDP_MCP_COMMAND and an auth-free loopback daemon.',
    });
  });

  // 【補足】ACP 子プロセス（エージェント本体）がまだ MCP サーバー探索を始めていない段階では、
  // 「未接続（pending）」と誤報せず「設定済み・状態不明（configured）」とすること。
  it('reports configured, not pending, when the ACP child has not started discovery', () => {
    expect(
      deriveCapabilityStatus(
        true,
        ['allow_origin', 'cdp_tunnel_over_ws', 'browser_automation_mcp'],
        { initialized: false, discoveryState: 'not_started', servers: [] },
      ),
    ).toEqual({
      state: 'automation-configured',
      shellReady: true,
      warning: 'Browser tools status is unknown until a chat session starts.',
    });
  });

  // 【補足】スナップショット引数を省略（undefined = まだ取得していない）した場合も 'automation-configured'。
  it('reports configured when the MCP snapshot argument is omitted', () => {
    expect(
      deriveCapabilityStatus(true, [
        'allow_origin',
        'cdp_tunnel_over_ws',
        'browser_automation_mcp',
      ]),
    ).toEqual({
      state: 'automation-configured',
      shellReady: true,
      warning: 'Browser tools status is unknown until a chat session starts.',
    });
  });

  // 【補足】null（取得に失敗した）は undefined（未取得）と区別して 'automation-unavailable' にすること。
  it('warns when runtime MCP status cannot be read', () => {
    expect(
      deriveCapabilityStatus(
        true,
        ['allow_origin', 'cdp_tunnel_over_ws', 'browser_automation_mcp'],
        null,
      ),
    ).toEqual({
      state: 'automation-unavailable',
      shellReady: true,
      warning: 'Browser tools status could not be verified.',
    });
  });

  // 【補足】正常系: chrome-devtools MCP が接続済みで、--wsEndpoint がこのデーモンの /cdp を指している。
  it('reports a connected runtime MCP that targets the extension tunnel', () => {
    expect(
      deriveCapabilityStatus(
        true,
        ['allow_origin', 'cdp_tunnel_over_ws', 'browser_automation_mcp'],
        {
          servers: [
            {
              name: 'chrome-devtools',
              mcpStatus: 'connected',
              config: {
                args: ['--wsEndpoint', 'ws://127.0.0.1:4170/cdp'],
              },
            },
          ],
        },
        'http://127.0.0.1:4170',
      ),
    ).toEqual({
      state: 'automation-connected',
      shellReady: true,
      warning: null,
    });
  });

  // 【補足】以下 2 件: 表記ゆれ（localhost と 127.0.0.1、末尾スラッシュ）は同じ接続先として扱うこと。
  // 単純な文字列比較だと誤って 'shadowed' と判定してしまう。
  it('treats a localhost-bound tunnel as connected, not shadowed', () => {
    expect(
      deriveCapabilityStatus(
        true,
        ['allow_origin', 'cdp_tunnel_over_ws', 'browser_automation_mcp'],
        {
          servers: [
            {
              name: 'chrome-devtools',
              mcpStatus: 'connected',
              config: {
                args: ['--wsEndpoint', 'ws://localhost:4170/cdp'],
              },
            },
          ],
        },
        'http://127.0.0.1:4170',
      ),
    ).toEqual({
      state: 'automation-connected',
      shellReady: true,
      warning: null,
    });
  });

  it('treats a trailing-slash tunnel endpoint as connected, not shadowed', () => {
    expect(
      deriveCapabilityStatus(
        true,
        ['allow_origin', 'cdp_tunnel_over_ws', 'browser_automation_mcp'],
        {
          servers: [
            {
              name: 'chrome-devtools',
              mcpStatus: 'connected',
              config: {
                args: ['--wsEndpoint', 'ws://127.0.0.1:4170/cdp/'],
              },
            },
          ],
        },
        'http://127.0.0.1:4170',
      ),
    ).toEqual({
      state: 'automation-connected',
      shellReady: true,
      warning: null,
    });
  });

  // 【補足】以下 2 件: MCP サーバーが一覧に無い、または接続中（connecting）の間は 'automation-pending'。
  it('warns while the configured runtime MCP is not connected', () => {
    expect(
      deriveCapabilityStatus(
        true,
        ['allow_origin', 'cdp_tunnel_over_ws', 'browser_automation_mcp'],
        { servers: [] },
      ),
    ).toEqual({
      state: 'automation-pending',
      shellReady: true,
      warning: 'Browser tools are configured but the adapter is not connected.',
    });
  });

  it('warns while the tunnel-backed runtime MCP is connecting', () => {
    expect(
      deriveCapabilityStatus(
        true,
        ['allow_origin', 'cdp_tunnel_over_ws', 'browser_automation_mcp'],
        {
          servers: [
            {
              name: 'chrome-devtools',
              mcpStatus: 'connecting',
              config: {
                args: ['--wsEndpoint', 'ws://127.0.0.1:4170/cdp'],
              },
            },
          ],
        },
        'http://127.0.0.1:4170',
      ),
    ).toEqual({
      state: 'automation-pending',
      shellReady: true,
      warning: 'Browser tools are configured but the adapter is not connected.',
    });
  });

  // 【補足】ユーザーが自分で設定した chrome-devtools MCP（--autoConnect など）が同名で存在し、
  // 拡張機能のトンネル設定より優先されている場合は 'automation-shadowed' で名前変更等を促すこと。
  it('warns when an existing chrome-devtools configuration shadows the tunnel', () => {
    expect(
      deriveCapabilityStatus(
        true,
        ['allow_origin', 'cdp_tunnel_over_ws', 'browser_automation_mcp'],
        {
          servers: [
            {
              name: 'chrome-devtools',
              mcpStatus: 'connected',
              config: {
                args: ['-y', 'chrome-devtools-mcp@latest', '--autoConnect'],
              },
            },
          ],
        },
        'http://127.0.0.1:4170',
      ),
    ).toEqual({
      state: 'automation-shadowed',
      shellReady: true,
      warning:
        'An existing chrome-devtools MCP configuration is taking precedence. Disable or rename it to use the extension tunnel.',
    });
  });

  // 【補足】/cdp パスでもポートが違う（別のデーモン）なら、このデーモンのトンネルではないので shadowed。
  it('detects shadowing when a different daemon serves the /cdp endpoint', () => {
    expect(
      deriveCapabilityStatus(
        true,
        ['allow_origin', 'cdp_tunnel_over_ws', 'browser_automation_mcp'],
        {
          servers: [
            {
              name: 'chrome-devtools',
              mcpStatus: 'connected',
              config: {
                args: ['--wsEndpoint', 'ws://127.0.0.1:4171/cdp'],
              },
            },
          ],
        },
        'http://127.0.0.1:4170',
      ),
    ).toEqual({
      state: 'automation-shadowed',
      shellReady: true,
      warning:
        'An existing chrome-devtools MCP configuration is taking precedence. Disable or rename it to use the extension tunnel.',
    });
  });

  it('treats a chrome-devtools server with no config args as shadowing', () => {
    // An HTTP/SSE-transport chrome-devtools server carries no --wsEndpoint arg,
    // so config?.args?.some(...) is undefined and it must read as shadowing,
    // not fall through to automation-pending.
    //
    // 日本語
    // HTTP/SSE トランスポートの chrome-devtools サーバーには --wsEndpoint 引数が無いため、
    // config?.args?.some(...) は undefined になる。これを shadowed と判定し、
    // automation-pending に落ちないようにしなければならない。
    // 【補足】`?.`（オプショナルチェーン）は途中が null/undefined なら式全体が undefined になる構文。
    // undefined は false 扱いなので、判定ロジックが「一致しない」と「判定不能」を区別している必要がある。
    expect(
      deriveCapabilityStatus(
        true,
        ['allow_origin', 'cdp_tunnel_over_ws', 'browser_automation_mcp'],
        {
          servers: [
            {
              name: 'chrome-devtools',
              mcpStatus: 'connected',
            },
          ],
        },
        'http://127.0.0.1:4170',
      ),
    ).toEqual({
      state: 'automation-shadowed',
      shellReady: true,
      warning:
        'An existing chrome-devtools MCP configuration is taking precedence. Disable or rename it to use the extension tunnel.',
    });
  });

  it('detects shadowing even while discoveryState stays not_started', () => {
    // A live daemon reports discoveryState: 'not_started' permanently next to a
    // populated servers array, so a stale --browserUrl config that shadows the
    // tunnel must still surface as shadowed, not collapse to automation-configured.
    //
    // 日本語
    // 実際のデーモンは、servers 配列に中身があっても discoveryState: 'not_started' をずっと返す。
    // そのため、トンネルを覆い隠す古い --browserUrl 設定は、automation-configured に
    // まとめられることなく、shadowed として表に出なければならない。
    expect(
      deriveCapabilityStatus(
        true,
        ['allow_origin', 'cdp_tunnel_over_ws', 'browser_automation_mcp'],
        {
          initialized: true,
          discoveryState: 'not_started',
          servers: [
            {
              name: 'chrome-devtools',
              mcpStatus: 'disconnected',
              config: {
                args: ['--browserUrl', 'http://127.0.0.1:9333'],
              },
            },
          ],
        },
        'http://127.0.0.1:4170',
      ),
    ).toEqual({
      state: 'automation-shadowed',
      shellReady: true,
      warning:
        'An existing chrome-devtools MCP configuration is taking precedence. Disable or rename it to use the extension tunnel.',
    });
  });

  // 【補足】上と対になるケース: discoveryState が 'not_started' のままでも、servers の情報が
  // 接続済みトンネルを示していれば 'automation-connected' を返すこと（servers を優先して見る）。
  it('reports a connected tunnel even while discoveryState stays not_started', () => {
    expect(
      deriveCapabilityStatus(
        true,
        ['allow_origin', 'cdp_tunnel_over_ws', 'browser_automation_mcp'],
        {
          initialized: true,
          discoveryState: 'not_started',
          servers: [
            {
              name: 'chrome-devtools',
              mcpStatus: 'connected',
              config: {
                args: ['--wsEndpoint', 'ws://127.0.0.1:4170/cdp'],
              },
            },
          ],
        },
        'http://127.0.0.1:4170',
      ),
    ).toEqual({
      state: 'automation-connected',
      shellReady: true,
      warning: null,
    });
  });

  it('does not treat an argument that merely contains "cdp" as the tunnel', () => {
    // A userDataDir like /home/me/cdp-profile contains "cdp" but not a /cdp path
    // segment, so it must read as shadowing, not as the extension tunnel.
    //
    // 日本語
    // /home/me/cdp-profile のような userDataDir は "cdp" を含むが /cdp というパス区切りの要素ではないので、
    // 拡張機能のトンネルではなく shadowed と判定されなければならない。
    // 【補足】CDP_TUNNEL_ENDPOINT_PATTERN（/\/cdp(?:$|[/?#])/）で「/cdp の直後が区切り」まで見ている理由。
    expect(
      deriveCapabilityStatus(
        true,
        ['allow_origin', 'cdp_tunnel_over_ws', 'browser_automation_mcp'],
        {
          servers: [
            {
              name: 'chrome-devtools',
              mcpStatus: 'connected',
              config: {
                args: ['--userDataDir', '/home/me/cdp-profile'],
              },
            },
          ],
        },
        'http://127.0.0.1:4170',
      ),
    ).toEqual({
      state: 'automation-shadowed',
      shellReady: true,
      warning:
        'An existing chrome-devtools MCP configuration is taking precedence. Disable or rename it to use the extension tunnel.',
    });
  });

  // 【補足】/tmp/cdp/profile は正規表現には一致してしまうが、ws:// の URL ではない（ホスト・ポートが
  // このデーモンと一致しない）ので、トンネルとはみなさないこと。パスだけでなく URL 全体を解釈して比較している。
  it('does not treat a filesystem path containing /cdp/ as the tunnel', () => {
    expect(
      deriveCapabilityStatus(
        true,
        ['allow_origin', 'cdp_tunnel_over_ws', 'browser_automation_mcp'],
        {
          servers: [
            {
              name: 'chrome-devtools',
              mcpStatus: 'connected',
              config: {
                args: ['--userDataDir', '/tmp/cdp/profile'],
              },
            },
          ],
        },
        'http://127.0.0.1:4170',
      ),
    ).toEqual({
      state: 'automation-shadowed',
      shellReady: true,
      warning:
        'An existing chrome-devtools MCP configuration is taking precedence. Disable or rename it to use the extension tunnel.',
    });
  });

  // 【補足】以下 2 件: IPv6 ループバック（[::1]）や `--wsEndpoint=値` 形式の引数も正しく解釈すること。
  it('treats a bracketed ::1 tunnel endpoint as connected, not shadowed', () => {
    expect(
      deriveCapabilityStatus(
        true,
        ['allow_origin', 'cdp_tunnel_over_ws', 'browser_automation_mcp'],
        {
          servers: [
            {
              name: 'chrome-devtools',
              mcpStatus: 'connected',
              config: {
                args: ['--wsEndpoint', 'ws://[::1]:4170/cdp'],
              },
            },
          ],
        },
        'http://[::1]:4170',
      ),
    ).toEqual({
      state: 'automation-connected',
      shellReady: true,
      warning: null,
    });
  });

  it('treats a --flag=value tunnel endpoint as connected, not shadowed', () => {
    expect(
      deriveCapabilityStatus(
        true,
        ['allow_origin', 'cdp_tunnel_over_ws', 'browser_automation_mcp'],
        {
          servers: [
            {
              name: 'chrome-devtools',
              mcpStatus: 'connected',
              config: {
                args: ['--wsEndpoint=ws://127.0.0.1:4170/cdp'],
              },
            },
          ],
        },
        'http://127.0.0.1:4170',
      ),
    ).toEqual({
      state: 'automation-connected',
      shellReady: true,
      warning: null,
    });
  });
});

// 【補足】パッケージ間の「暗黙の約束」を検証するテスト。拡張機能は packages/cli を import できない
// （別ビルド・ブラウザ実行）ため、同じ定数を両側に重複定義している。片側だけ変更されると実行時に
// 照合が失敗するので、相手側のソースファイルを読み込んで値が一致していることを確かめる。
describe('cross-package contracts', () => {
  // 【補足】ESM には CommonJS の __dirname が無いので、import.meta.url（このファイルの file:// URL）から
  // ディレクトリを求め、4 階層上（リポジトリのルート）を算出している。
  const repoRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../../..',
  );

  // 【補足】デーモン側（acp-http/index.ts）の MCP サーバー名定数と CHROME_DEVTOOLS_SERVER_NAME の一致。
  it('keeps the runtime MCP server name aligned with the daemon', () => {
    const daemonSource = readFileSync(
      path.join(repoRoot, 'packages/cli/src/serve/acp-http/index.ts'),
      'utf8',
    );
    const declaration = daemonSource.match(
      /const CHROME_DEVTOOLS_MCP_SERVER_NAME = '([^']+)'/,
    );
    expect(declaration?.[1]).toBe(CHROME_DEVTOOLS_SERVER_NAME);
  });

  // 【補足】実ブラウザでの受け入れテスト用スクリプトが同じ正規表現リテラルを使っていること。
  // String(正規表現) は '/\/cdp(?:$|[/?#])/' のようなソース表記の文字列になる。
  it('keeps the tunnel endpoint pattern aligned with the acceptance runner', () => {
    const runnerSource = readFileSync(
      path.join(
        repoRoot,
        'packages/cli/src/serve/cdp-tunnel/acceptance/run-real-chrome.mjs',
      ),
      'utf8',
    );
    expect(runnerSource).toContain(String(CDP_TUNNEL_ENDPOINT_PATTERN));
  });
});
