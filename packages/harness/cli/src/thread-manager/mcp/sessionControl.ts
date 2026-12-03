/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ManagedMcpRefreshTarget } from '@qwen-code/core';


/**
 * 会话链的 MCP 控制通道。
 *
 * 派生自 `packages/cli/src/structuredIOMcpControl.ts` 在本轮解耦期间的形态（八个
 * per-method handler 全部返回 `McpControlResult`、`handle()` 做派发），并**去掉了 worker
 * 专用的那一半**：`tryHandle()` 与它依赖的 `writeControlResponse` sink。会话链的回包一律
 * 走能力返回值，由宿主（`sdk/qoderSdkServer.ts`）编码成帧——会话绝不自己构造 wire 帧，所以
 * 那个 sink 在这里没有存在理由。
 *
 * **为什么是手工维护而不是生成器产出**：cli 那份已回退到本轮解耦之前的形态（只有
 * `tryHandle`），两边不再是「同一份源码 + 机械变换」的关系，生成器的字节相等前提不成立。
 * 守约方式换成两侧各自的测试：worker 侧 `structuredIOMcpControl.test.ts` 钉 `tryHandle`
 * 的帧形状，会话侧 `handlers/mcpHandlers` 的用例钉 `handle` 的返回值。
 *
 * ⚠️ 因此 **错误文案是两份必须手工同步的 wire 契约**（`ok:false` 的 `error` 字段直接进
 * 回包帧）。改任一侧的文案，另一侧必须跟着改。见
 * `docs/design/2026-09-20-thread-manager-decoupling.md` 的待决项。
 *
 * 控制请求是并发派发的（不再有队列串行化），所以 `handle` 绝不靠临时替换
 * writeControlResponse sink 来实现——可变 sink 会在两个在途请求之间串话。
 *
 * 日本語
 * セッションチェーンの MCP 制御チャネル。
 *
 * 今回の分離作業中の `packages/cli/src/structuredIOMcpControl.ts` の形（8 つのメソッド別 handler が
 * すべて `McpControlResult` を返し、`handle()` が振り分ける）から派生し、**worker 専用の半分**
 * （`tryHandle()` とそれが依存する `writeControlResponse` シンク）を取り除いたもの。セッションチェーンの
 * 応答はすべて機能の戻り値を通り、ホスト（`sdk/qoderSdkServer.ts`）がフレームにエンコードする —
 * セッションは決して自分で wire フレームを組み立てないので、そのシンクはここに存在する理由が無い。
 *
 * **なぜ生成器の出力ではなく手で保守しているのか**: cli 側のものは今回の分離より前の形（`tryHandle`
 * のみ）に戻されており、両者はもう「同じソース + 機械的な変換」の関係ではないので、生成器が前提とする
 * バイト一致が成り立たない。契約の担保は両側それぞれのテストに置き換えた: worker 側は
 * `structuredIOMcpControl.test.ts` が `tryHandle` のフレームの形を固定し、セッション側は
 * `handlers/mcpHandlers` のテストケースが `handle` の戻り値を固定する。
 *
 * ⚠️ そのため **エラー文言は手で同期しなければならない 2 つの wire 契約**（`ok:false` の `error` フィールドは
 * そのまま応答フレームに入る）。どちらかの文言を変えたら、もう一方も必ず合わせて変えること。
 * `docs/design/2026-09-20-thread-manager-decoupling.md` の未決事項を参照。
 *
 * 制御リクエストは並行にディスパッチされる（キューによる直列化はもう無い）ので、`handle` は
 * writeControlResponse シンクを一時的に差し替える方式では決して実装しない — 可変なシンクは実行中の
 * 2 つのリクエストの間で混線してしまう。
 *
 * 【補足】このファイルの役割: SDK からの `mcp_*` 制御リクエスト（MCP サーバーの設定・再接続・状態取得・
 * OAuth 認証・リソース読み取り・ツール呼び出しなど）を処理する。主な呼び出し元は
 * packages/harness/cli/src/thread-manager/threadManager.ts で、リクエストごとに createMcpControlModule() で
 * モジュールを作って handle() を呼ぶ。reloadSessionMcpServers() は threadManager.ts から直接も呼ばれる。
 * MCP（Model Context Protocol）は外部ツール/リソースをモデルに提供するための標準プロトコル。
 * 【注意: 実装との差異】本文は「8 つの handler」と書いているが、現在の routeMcpControl() は 15 種類の
 * subtype（mcp_list_resources / mcp_call_tool / mcp_reload など追加分を含む）を扱う。また
 * `sdk/qoderSdkServer.ts` は現存せず、該当するのは packages/harness/cli/src/sdk/sdkServer.ts と思われる【推測】。
 */
import { isDeepStrictEqual } from 'node:util';
import {
  type Config,
  type OAuthToken,
  type MCPServerConfig,
  MCPServerStatus,
  MCPOAuthTokenStorage,
  mcpServerRequiresOAuth,
  normalizeMcpServerConfigs,
  isMcpAppToolVisible,
  refreshActivePlugins,
} from '@qwen-code/core';

import { refreshMcpServersFromDisk } from '../../config/config.js';
import { McpServerEnablementManager } from '../../config/mcp/mcpServerEnablement.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
// 型

// 【補足】モジュールの依存: 対象セッションの Config と、ログ出力用のロガー。
export interface McpControlModuleDeps {
  config: Config;
  runLogger: {
    log: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
  };
}

/**
 * 能力结果：handler 不再自己写回包帧，而是返回本结果，由调用方决定怎么编码。
 *
 * - `ok: true` 且 `response` 缺省 = 旧的 `writeControlResponse(id, 'success')`
 *   （无 payload 的成功回包）；带 `response` = 旧的三参成功回包。
 * - `ok: false` 的 `error` 文案是 wire 契约，与旧错误回包逐字一致；`code` 可选——
 *   今天八个 handler 都不产生 code（旧错误帧只带 `{error}`），带上时由调用方决定
 *   是否入帧。
 *
 * 日本語
 * 機能の結果: handler はもう自分で応答フレームを書かず、この結果を返し、エンコード方法は呼び出し側が決める。
 *
 * - `ok: true` で `response` が省略 = 旧来の `writeControlResponse(id, 'success')`（ペイロード無しの
 *   成功応答）。`response` あり = 旧来の 3 引数版の成功応答。
 * - `ok: false` の `error` 文言は wire 契約で、旧来のエラー応答と一字一句同じ。`code` は任意 — 現在は
 *   どの handler も code を生成しない（旧来のエラーフレームは `{error}` だけを持つ）。付ける場合に
 *   フレームへ入れるかは呼び出し側が決める。
 * 【補足】`ok` の真偽で判別するユニオン型。`if (result.ok)` の分岐内では response、else 側では error に
 * 型安全にアクセスできる。
 */
export type McpControlResult =
  | { ok: true; response?: Record<string, unknown> }
  | { ok: false; error: string; code?: string };

export interface McpControlModule {
  /** 认领该 subtype 吗？不认领回 undefined，调用方据此走自己的兜底。 （この subtype を引き受けるか。引き受けなければ undefined を返し、呼び出し側はそれを見て自前の代替処理に進む。） */
  handle(
    subtype: string,
    request: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ): Promise<McpControlResult | undefined>;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------
// 生成関数（ファクトリ）

// 【補足】handler 群をクロージャ（関数内関数）として定義し、handle() だけを公開する。
// Java でいえば「private メソッドを持つ匿名クラスのインスタンスを返すファクトリ」に近い。
// 各 handler は config を外側スコープから参照する。
export function createMcpControlModule(
  deps: McpControlModuleDeps,
): McpControlModule {
  const { config, runLogger } = deps;

  // -------------------------------------------------------------------------
  // Handlers
  // -------------------------------------------------------------------------
  // ハンドラー

  /**
   * `mcp_set_servers` — replace the cli's dynamic MCP server bucket and
   * restart all connections. Returns `{added, removed, errors}` so the host
   * can display diffs (as a result the caller encodes, not a frame written
   * here). CC-aligned: accepts any process-transport config and
   * internally stamps `scope: 'dynamic'`. Disk-backed servers are never
   * touched by this path — see docs/design/mcp-source-model.md.
   */
  // `mcp_set_servers` は CLI の動的 MCP サーバー集合を
  // 置換し、すべての接続を再開する。ホストが差分を表示できるよう
  // `{added, removed, errors}` を結果として返す。フレームの生成は呼び出し側が行う。
  // CC と同じく、プロセスによる通信設定を受け取り、
  // 内部で `scope: 'dynamic'` を付ける。ディスク由来のサーバーは変更しない。
  // docs/design/mcp-source-model.md を参照。
  async function handleMcpSetServers(
    request: Record<string, unknown>,
  ): Promise<McpControlResult> {
    const mcpManager = config.getMcpClientManager?.();
    if (!mcpManager) {
      return {
        ok: false,
        error: 'MCP client manager is not available in this session',
      };
    }

    const serversInput = request['servers'];
    if (!isNonNullObject(serversInput)) {
      return {
        ok: false,
        error: '`servers` must be an object keyed by server name',
      };
    }

    if (Object.keys(serversInput).some((name) => name.startsWith('enterprise_'))) {
      return { ok: false, error: 'The enterprise_ MCP namespace is reserved.' };
    }

    // Diff against the dynamic bucket only — disk/plugin servers are owned
    // by another path and must not be reported as added/removed here. This
    // also makes mcp_status → mcp_set_servers round-trips safe: disk
    // entries are not in the baseline so they can't be reported as missing.
    // 差分を取るのは動的サーバーの集合だけ。ディスクやプラグイン由来の
    // サーバーは別経路で管理するため、ここでは追加・削除として報告しない。
    // ディスク上の項目が比較元にないので、mcp_status の結果を
    // mcp_set_servers に渡し直しても欠落と誤判定しない。
    const previousNames = new Set(Object.keys(config.getDynamicMcpServers()));
    const nextServers: Record<string, MCPServerConfig> = {};
    const errors: Record<string, string> = {};

    for (const [name, rawCfg] of Object.entries(serversInput)) {
      if (!isNonNullObject(rawCfg)) {
        errors[name] = 'Config must be an object';
        continue;
      }
      // SDK-hosted servers are owned by the SDK process and registered via
      // the initialize handshake — they aren't restartable from the CLI
      // side and aren't valid in `mcp_set_servers`. Drop them quietly so
      // hosts that round-trip the full server list don't accidentally
      // wipe their SDK bridges.
      // SDK がホストするサーバーは SDK プロセスの所有で、
      // 初期化ハンドシェイクで登録する。CLI からは再起動できず
      // `mcp_set_servers` の対象外。全サーバーの一覧をそのまま渡した
      // ホストが SDK ブリッジを消さないよう、この種類の
      // サーバーは黙って除外する。
      if (rawCfg['type'] === 'sdk') {
        continue;
      }
      // CC-aligned accept-and-stamp: accept any process-transport config
      // from the host; explicitly drop inbound `scope` / `plugin` metadata
      // (cache-key + transport sensitive); the setter forces
      // `scope: 'dynamic'`. Overlay semantics (same-name dynamic entry
      // shadows the disk runtime client) are intentional and governed by
      // enterprise allowlist downstream.
      // CC と同様、ホストからプロセスによる通信設定を受け取り、
      // キャッシュキーや通信に影響する受信側の `scope` /
      // `plugin` メタデータは除外する。
      // 設定時に `scope: 'dynamic'` を付ける。同名の動的項目が
      // ディスク由来のクライアントより優先するのは仕様で、
      // 後段の企業向け許可リストが適用される。
      const {
        plugin: _ignoredPlugin,
        scope: _ignoredScope,
        ...sanitized
      } = rawCfg;
      try {
        mcpManager.validateMcpServerConfig?.(
          sanitized as unknown as MCPServerConfig,
        );
      } catch (error) {
        errors[name] =
          error instanceof Error
            ? error.message
            : 'Invalid MCP server configuration';
        continue;
      }
      nextServers[name] = sanitized as unknown as MCPServerConfig;
    }

    config.setDynamicMcpServers(normalizeMcpServerConfigs(nextServers));

    try {
      await mcpManager.restart();
    } catch (err) {
      return {
        ok: false,
        error: `Failed to restart MCP servers: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const nextNames = new Set(Object.keys(nextServers));
    const added = [...nextNames].filter((n) => !previousNames.has(n));
    const removed = [...previousNames].filter((n) => !nextNames.has(n));

    // server 配置正文刻意不打：里面可能含 url 凭据与 headers，只记名单与计数。
    // サーバー設定の本文は意図的にログに出さない: URL 内の認証情報や headers を含み得るので、名前の一覧と件数だけを記録する。
    runLogger.log('[thread-session] mcp_set_servers applied', {
      sessionId: config.getSessionId?.(),
      added,
      removed,
      errorCount: Object.keys(errors).length,
    });

    return { ok: true, response: { added, removed, errors } };
  }

  /** `mcp_reconnect` — restart a single server. */
  // `mcp_reconnect` は指定したサーバーだけを再起動する。
  async function handleMcpReconnect(
    request: Record<string, unknown>,
  ): Promise<McpControlResult> {
    const mcpManager = config.getMcpClientManager?.();
    if (!mcpManager) {
      return {
        ok: false,
        error: 'MCP client manager is not available in this session',
      };
    }

    const serverName = asStringProp(request, 'serverName');
    if (!serverName) {
      return { ok: false, error: '`serverName` is required' };
    }

    try {
      await mcpManager.restartServer(serverName);
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * `mcp_toggle` — session-disable (or re-enable) a server without touching
   * persistent settings.
   */
  // `mcp_toggle` は永続設定を変えず、セッション内でサーバーを
  // 無効化または再有効化する。
  async function handleMcpToggle(
    request: Record<string, unknown>,
  ): Promise<McpControlResult> {
    const mcpManager = config.getMcpClientManager?.();
    if (!mcpManager) {
      return {
        ok: false,
        error: 'MCP client manager is not available in this session',
      };
    }

    const serverName = asStringProp(request, 'serverName');
    if (!serverName) {
      return { ok: false, error: '`serverName` is required' };
    }
    const enabled = request['enabled'];
    if (typeof enabled !== 'boolean') {
      return { ok: false, error: '`enabled` must be a boolean' };
    }

    const managed = config.getManagedMcpServer(serverName);
    if (managed) {
      if (!managed.userVisible)
        return { ok: false, error: 'MCP server is not available in this session' };
      try {
        if (enabled) await mcpManager.enableMcpServer(serverName);
        else await mcpManager.disableMcpServer(serverName);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
    const enablement = McpServerEnablementManager.getInstance();
    if (enabled) {
      enablement.clearSessionDisable(serverName);
    } else {
      enablement.disableForSession(serverName);
    }

    try {
      await mcpManager.restartServer(serverName);
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * `mcp_status` — return one entry per configured MCP server with its
   * connection state and discovered tools.
   */
  // `mcp_status` は設定した MCP サーバーごとに１項目を返し、
  // 接続状態と検出したツールを含める。
  async function handleMcpStatus(): Promise<McpControlResult> {
    const mcpManager = config.getMcpClientManager?.();
    if (!mcpManager) {
      return { ok: true, response: { servers: [] } };
    }

    const registry = config.getToolRegistry();
    const servers: Array<Record<string, unknown>> = [];

    for (const [name, serverCfg] of Object.entries(
      mcpManager.getMcpServers(),
    )) {
      if (config.getManagedMcpServer(name)?.userVisible === false) continue;
      const { toolOverrides: _toolOverrides, ...statusConfig } = serverCfg;
      const enabled = mcpManager.isServerEnabled(name);
      const allowed = enabled && mcpManager.canUseMcpServer(name);
      const rawStatus = !enabled
        ? MCPServerStatus.DISABLED
        : !allowed
          ? mcpManager.getMcpServerDenyMessage(name)
            ? MCPServerStatus.BLOCKED
            : MCPServerStatus.DISCONNECTED
          : serverCfg.type === 'sdk' && mcpManager.hasSdkClient(name)
            ? MCPServerStatus.CONNECTED
            : mcpManager.getServerStatus(name);
      const status = getStructuredMcpStatus(name, rawStatus);
      const lastError = mcpManager.getLastError?.(name);
      const authState = mcpManager.getAuthorizationState?.(name);
      const authorization = mcpManager.getAuthorizationOutcome?.(name);
      // All discovered tools, not only the model-injected ones: the app needs
      // app-only tools and their _meta (ui.resourceUri, visibility).
      // アプリ専用ツールとその _meta（ui.resourceUri、visibility）も
      // 必要なので、モデルに渡すものに絞らず検出済みツールをすべて含める。
      const discovered = (mcpManager.getAllDiscoveredMcpTools?.() ?? []).filter(
        (entry) => entry.serverName === name,
      );
      const tools =
        discovered.length > 0
          ? discovered.map((entry) => {
              const t = entry.tool;
              const annotations = getToolStatusAnnotations(t);
              const meta = (t as { _meta?: unknown })._meta;
              return {
                name: t.name,
                description: t.description,
                ...(annotations ? { annotations } : {}),
                ...(meta ? { _meta: meta } : {}),
              };
            })
          : (registry?.getToolsByServer?.(name)?.map((t) => {
              const annotations = getToolStatusAnnotations(t);
              const meta = (t as { _meta?: unknown })._meta;
              return {
                name: t.name,
                description: t.description,
                ...(annotations ? { annotations } : {}),
                ...(meta ? { _meta: meta } : {}),
              };
            }) ?? []);

      servers.push({
        name,
        status,
        config: statusConfig,
        tools: allowed ? tools : [],
        ...(lastError ? { error: lastError } : {}),
        ...(authState ? { authState } : {}),
        ...(authorization?.state === 'failed'
          ? {
              authFailure: {
                kind: authorization.failure.kind,
                message: authorization.failure.userMessage,
              },
            }
          : {}),
        ...(authorization && 'canRetryAuthorization' in authorization
          ? { canRetryAuthorization: authorization.canRetryAuthorization }
          : {}),
      });
    }

    return { ok: true, response: { servers } };
  }

  /** `mcp_get_server_info` — raw initialize result for one server. */
  // `mcp_get_server_info` は１サーバーの未加工の initialize 結果を返す。
  async function handleMcpGetServerInfo(
    request: Record<string, unknown>,
  ): Promise<McpControlResult> {
    const mcpManager = config.getMcpClientManager?.();
    if (!mcpManager) {
      return {
        ok: false,
        error: 'MCP client manager is not available in this session',
      };
    }
    const serverName = asStringProp(request, 'serverName');
    if (!serverName) return { ok: false, error: '`serverName` is required' };
    return {
      ok: true,
      response: {
        serverName,
        info: mcpManager.getServerInfo(serverName) ?? null,
      },
    };
  }

  /** `mcp_get_server_tools` — full discovered tool definitions for one server. */
  // `mcp_get_server_tools` は１サーバーで検出したツールの完全な定義を返す。
  async function handleMcpGetServerTools(
    request: Record<string, unknown>,
  ): Promise<McpControlResult> {
    const mcpManager = config.getMcpClientManager?.();
    if (!mcpManager) {
      return {
        ok: false,
        error: 'MCP client manager is not available in this session',
      };
    }
    const serverName = asStringProp(request, 'serverName');
    if (!serverName) return { ok: false, error: '`serverName` is required' };
    const result = mcpManager.getServerTools(serverName);
    if (!result) {
      return { ok: false, error: `Unknown MCP server "${serverName}"` };
    }
    return { ok: true, response: result as unknown as Record<string, unknown> };
  }

  /**
   * `mcp_cancel_authorization` — stops a host-brokered authorization or a
   * host-driven pull flow the session started.
   */
  // `mcp_cancel_authorization` はホストが仲介する認可、
  // またはセッションが開始してホストが進めるプル型フローを停止する。
  async function handleMcpCancelAuthorization(
    request: Record<string, unknown>,
  ): Promise<McpControlResult> {
    const serverName = asStringProp(request, 'serverName');
    if (!serverName) return { ok: false, error: '`serverName` is required' };

    const mcpManager = config.getMcpClientManager?.();
    const cancelled = mcpManager?.cancelAuthorization?.(serverName) === true;
    const hostCancelled =
      mcpManager?.cancelHostAuthorization?.(serverName) === true;

    return {
      ok: true,
      response:
        cancelled || hostCancelled
          ? { cancelled: true }
          : { cancelled: false, reason: 'not_in_progress' },
    };
  }

  /**
   * `mcp_list_resources` — one page of a server's resource catalog. `cursor`
   * is optional and only continues a long catalog; callers that already know
   * the URI call `mcp_read_resource` directly.
   */
  // `mcp_list_resources` はサーバーのリソース一覧を１ページ返す。
  // 任意の `cursor` は続きの取得にだけ使う。URI が既知なら
  // `mcp_read_resource` を直接呼べる。
  async function handleMcpListResources(
    request: Record<string, unknown>,
  ): Promise<McpControlResult> {
    const mcpManager = config.getMcpClientManager?.();
    if (!mcpManager) {
      return {
        ok: false,
        error: 'MCP client manager is not available in this session',
      };
    }
    const serverName = asStringProp(request, 'serverName');
    if (!serverName) return { ok: false, error: '`serverName` is required' };
    const cursor = asStringProp(request, 'cursor') || undefined;
    try {
      const result = await mcpManager.listResources(serverName, cursor);
      return { ok: true, response: result as unknown as Record<string, unknown> };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * `mcp_read_resource` — the host's Apps surface reads a resource from the
   * same server instance the session used.
   */
  // `mcp_read_resource` はホストの Apps 画面から、セッションが使ったもの
  // と同じサーバーインスタンスのリソースを読み取る。
  async function handleMcpReadResource(
    request: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpControlResult> {
    const mcpManager = config.getMcpClientManager?.();
    if (!mcpManager) {
      return {
        ok: false,
        error: 'MCP client manager is not available in this session',
      };
    }
    const serverName = asStringProp(request, 'serverName');
    if (!serverName) return { ok: false, error: '`serverName` is required' };
    const uri = asStringProp(request, 'uri');
    if (!uri) return { ok: false, error: '`uri` is required' };
    try {
      const result = signal
        ? await mcpManager.readResource(serverName, uri, { signal })
        : await mcpManager.readResource(serverName, uri);
      return { ok: true, response: result as unknown as Record<string, unknown> };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * `mcp_call_tool` — a tool call from the Apps surface, on the session's own
   * connection. Only tools declared visible to apps may be called this way.
   */
  // `mcp_call_tool` はセッション自身の接続を使って Apps 画面から
  // ツールを呼ぶ。アプリに公開するよう宣言されたツールだけを呼び出せる。
  async function handleMcpCallTool(
    request: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpControlResult> {
    const mcpManager = config.getMcpClientManager?.();
    if (!mcpManager) {
      return {
        ok: false,
        error: 'MCP client manager is not available in this session',
      };
    }
    const serverName = asStringProp(request, 'serverName');
    if (!serverName) return { ok: false, error: '`serverName` is required' };
    const toolName = asStringProp(request, 'toolName');
    if (!toolName) return { ok: false, error: '`toolName` is required' };
    const entry = mcpManager
      .getAllDiscoveredMcpTools?.()
      .find(
        (candidate) =>
          candidate.serverName === serverName &&
          (candidate.toolName === toolName ||
            candidate.qualifiedName === toolName),
      );
    if (!entry) {
      return {
        ok: false,
        error: `Unknown tool "${toolName}" on server "${serverName}"`,
      };
    }
    if (!isMcpAppToolVisible(entry.tool, 'app')) {
      return {
        ok: false,
        error: `Tool "${toolName}" is not available to apps`,
      };
    }
    const args = isNonNullObject(request['arguments'])
      ? (request['arguments'] as Record<string, unknown>)
      : {};
    try {
      const params = {
        name: entry.toolName,
        arguments: args,
      };
      const result = signal
        ? await mcpManager.callTool(serverName, params, { signal })
        : await mcpManager.callTool(serverName, params);
      return { ok: true, response: result as unknown as Record<string, unknown> };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // 【補足】ツールの注釈（読み取り専用 / 破壊的 / 外部世界に作用する）を mcp_status 用にまとめる。
  // MCP サーバーが宣言した toolAnnotations（readOnlyHint 等）を優先し、無ければツール実装側の判定を使う。
  function getToolStatusAnnotations(tool: {
    isReadOnly?: boolean;
    isDestructive?: () => boolean;
    isOpenWorld?: () => boolean;
    toolAnnotations?: Record<string, unknown>;
  }): Record<string, boolean> | undefined {
    const raw =
      tool.toolAnnotations && typeof tool.toolAnnotations === 'object'
        ? tool.toolAnnotations
        : undefined;
    const annotations: Record<string, boolean> = {};

    if (hasOwn(raw, 'readOnlyHint')) {
      annotations['readOnly'] = raw['readOnlyHint'] === true;
    } else if (tool.isReadOnly === true) {
      annotations['readOnly'] = true;
    }

    if (hasOwn(raw, 'destructiveHint')) {
      annotations['destructive'] = raw['destructiveHint'] === true;
    } else if (tool.isDestructive?.() === true) {
      annotations['destructive'] = true;
    }

    if (hasOwn(raw, 'openWorldHint')) {
      annotations['openWorld'] = raw['openWorldHint'] === true;
    } else if (tool.isOpenWorld?.() === true) {
      annotations['openWorld'] = true;
    }

    return Object.keys(annotations).length > 0 ? annotations : undefined;
  }

  function hasOwn(
    obj: Record<string, unknown> | undefined,
    key: string,
  ): obj is Record<string, unknown> {
    return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
  }

  // 【補足】OAuth が必要なサーバーで、接続済み / 無効 / ブロック以外の状態なら 'needs-auth'（要認証）として報告する。
  function getStructuredMcpStatus(serverName: string, status: string): string {
    if (
      mcpServerRequiresOAuth.has(serverName) &&
      status !== MCPServerStatus.CONNECTED &&
      status !== MCPServerStatus.DISABLED &&
      status !== MCPServerStatus.BLOCKED
    ) {
      return 'needs-auth';
    }
    return status;
  }

  /**
   * `mcp_inject_token` — write an OAuth token the host obtained out-of-band
   * into the cli's token storage, then restart the server so the new
   * credential picks up on next connect.
   */
  // `mcp_inject_token` はホストが別経路で取得した OAuth
  // トークンを CLI のトークンストアに保存し、次の接続で新しい認証情報が
  // 使われるようサーバーを再起動する。
  async function handleMcpInjectToken(
    request: Record<string, unknown>,
  ): Promise<McpControlResult> {
    const mcpManager = config.getMcpClientManager?.();
    const serverName = asStringProp(request, 'serverName');
    if (!serverName) {
      return { ok: false, error: '`serverName` is required' };
    }
    const servers =
      mcpManager?.getMcpServers() ?? config.getMcpServers?.() ?? {};
    const serverConfig = servers[serverName];
    if (!serverConfig) {
      // Without config, the legacy key may hide this token once a server is added.
      // 設定がなければ、サーバー追加後に旧形式のキーのせいでこのトークンを参照できなくなることがある。
      return { ok: false, error: `unknown MCP server "${serverName}"` };
    }
    const rawToken = request['token'];
    if (!isNonNullObject(rawToken)) {
      return { ok: false, error: '`token` must be an object' };
    }
    const accessToken = asStringProp(rawToken, 'accessToken');
    if (!accessToken) {
      return { ok: false, error: '`token.accessToken` is required' };
    }

    const token: OAuthToken = {
      accessToken,
      tokenType: asStringProp(rawToken, 'tokenType') ?? 'Bearer',
      refreshToken: asStringProp(rawToken, 'refreshToken'),
      scope: asStringProp(rawToken, 'scope'),
      expiresAt: isNumberProp(rawToken, 'expiresAt'),
    };

    // 【補足】MCP マネージャーがあればそれ経由で保存（ホスト所有の認可なら拒否）、
    // 無ければトークンストレージへ直接保存する。
    if (mcpManager) {
      try {
        const result = await mcpManager.storeAuthorizationToken(
          serverName,
          token,
          serverConfig,
        );
        if (result === 'host-owned') {
          return {
            ok: false,
            error:
              'MCP authorization for this server is owned by the host; token injection is not supported.',
          };
        }
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          error: `Failed to save token: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    try {
      // Save the same fields an interactive sign-in does, as far as the
      // server's config knows them, so a later refresh has what it needs.
      // 将来の更新に必要な情報をそろえるため、サーバーの設定から
      // 分かる範囲で、対話的なサインインと同じフィールドを保存する。
      const storage = MCPOAuthTokenStorage.forServer(
        serverName,
        serverConfig,
      );
      const existing = await storage.getCredentials(serverName);
      await storage.saveToken(
        serverName,
        token,
        serverConfig.oauth?.clientId ?? existing?.clientId,
        serverConfig.oauth?.tokenUrl ?? existing?.tokenUrl,
        serverConfig.httpUrl ?? serverConfig.url,
        serverConfig.oauth?.resource ?? existing?.resource,
      );
    } catch (err) {
      return {
        ok: false,
        error: `Failed to save token: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    return { ok: true };
  }

  /**
   * `mcp_authenticate` — host-driven entry point. The session manager owns
   * the pull flow and returns the URL to open, or completes silently.
   */
  // `mcp_authenticate` はホスト側から開始する入口。セッションマネージャーが
  // プル型フローを管理し、開くべき URL を返すか、操作を求めずに完了する。
  async function handleMcpAuthenticate(
    request: Record<string, unknown>,
  ): Promise<McpControlResult> {
    const serverName = asStringProp(request, 'serverName');
    if (!serverName) {
      return { ok: false, error: '`serverName` is required' };
    }

    const mcpManager = config.getMcpClientManager?.();
    if (!mcpManager) {
      return {
        ok: false,
        error: 'MCP client manager is not available in this session',
      };
    }
    try {
      const start = await mcpManager.authenticateWithHost(serverName, {
        redirectUri: asStringProp(request, 'redirectUri'),
      });
      return {
        ok: true,
        response: {
          ...(start.authUrl !== undefined ? { authUrl: start.authUrl } : {}),
          requiresUserAction: start.requiresUserAction,
        },
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * `mcp_oauth_callback_url` — host submits the pasted callback URL for a
   * flow previously started with `mcp_authenticate`.
   */
  // `mcp_oauth_callback_url` では、`mcp_authenticate` で
  // 開始したフローに、貼り付けたコールバック URL をホストから送信する。
  async function handleMcpOAuthCallbackUrl(
    request: Record<string, unknown>,
  ): Promise<McpControlResult> {
    const serverName = asStringProp(request, 'serverName');
    const callbackUrl = asStringProp(request, 'callbackUrl');
    if (!serverName || !callbackUrl) {
      return {
        ok: false,
        error: '`serverName` and `callbackUrl` are required',
      };
    }

    const mcpManager = config.getMcpClientManager?.();
    if (!mcpManager) {
      return {
        ok: false,
        error: `no OAuth flow in progress for "${serverName}"`,
      };
    }
    try {
      await mcpManager.submitHostAuthCallback(serverName, callbackUrl);
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * `mcp_clear_auth` — delete stored OAuth credentials and force a
   * reconnect. Host equivalent of a "sign out" action.
   */
  // `mcp_clear_auth` は保存済みの OAuth 認証情報を削除し、
  // 強制的に再接続する。ホストでのサインアウト操作に相当する。
  async function handleMcpClearAuth(
    request: Record<string, unknown>,
  ): Promise<McpControlResult> {
    const serverName = asStringProp(request, 'serverName');
    if (!serverName) {
      return { ok: false, error: '`serverName` is required' };
    }

    const mcpManager = config.getMcpClientManager?.();
    const serverConfig =
      mcpManager?.getMcpServers()[serverName] ??
      config.getMcpServers?.()?.[serverName];
    if (mcpManager) {
      try {
        const result = await mcpManager.clearAuthorization(
          serverName,
          serverConfig,
        );
        if (result === 'host-owned') {
          return {
            ok: false,
            error:
              'MCP authorization for this server is owned by the host; local OAuth credentials cannot be cleared.',
          };
        }
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          error: `Failed to delete credentials: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    try {
      if (serverConfig) {
        await MCPOAuthTokenStorage.forServer(
          serverName,
          serverConfig,
        ).deleteCredentials(serverName);
      } else {
        // Already removed from the session: its identity is unknown, so
        // everything stored under the name goes.
        // 既にセッションから削除されて識別情報が不明なので、
        // その名前で保存された内容をすべて消去する。
        await MCPOAuthTokenStorage.deleteCredentialsByServerName(serverName);
      }
    } catch (err) {
      return {
        ok: false,
        error: `Failed to delete credentials: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    return { ok: true };
  }

  /**
   * 进程内 thread 会话路径的入口：认领 8 个 `mcp_*` subtype，返回 handler 的结果；
   * 其它 subtype 回 undefined 表示不认领。绝不临时替换 writeControlResponse sink——
   * 控制请求是并发派发的，可变 sink 会在两个在途请求之间串话（见文件头注）。
   *
   * 日本語
   * プロセス内 thread セッション経路の入口: 8 つの `mcp_*` subtype を引き受けて handler の結果を返し、
   * それ以外の subtype には undefined を返して引き受けないことを示す。writeControlResponse シンクを
   * 一時的に差し替えることは決してしない — 制御リクエストは並行にディスパッチされるので、可変なシンクは
   * 実行中の 2 つのリクエストの間で混線する（ファイル冒頭のコメント参照）。
   * 【注意: 実装との差異】この JSDoc は handle() の説明だが、直後にあるのは handleMcpReload()
   * （`mcp_reload` の handler で reloadSessionMcpServers() に委譲する）で、handle() はその次にある。
   */
  function handleMcpReload(
    request: Record<string, unknown>,
  ): Promise<McpControlResult> {
    return reloadSessionMcpServers(config, {
      plugins: request['plugins'] === true,
      serverNames: asStringArray(request['serverNames']),
    });
  }

  // 【補足】公開される唯一の入口。routeMcpControl() で subtype ごとに振り分け、結果をログに残す。
  async function handle(
    subtype: string,
    request: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ): Promise<McpControlResult | undefined> {
    const result = await routeMcpControl(subtype, request, options);
    if (result !== undefined) {
      // 请求体与 token / callbackUrl 等字段刻意不打：只记 subtype 与结果，
      // error 文案本身就是回包的 wire 契约，不含凭据。
      //
      // 日本語
      // リクエスト本体や token / callbackUrl などのフィールドは意図的にログに出さない: subtype と結果だけを
      // 記録する。error 文言自体は応答の wire 契約で、認証情報を含まない。
      runLogger.log('[thread-session] mcp control request handled', {
        sessionId: config.getSessionId?.(),
        subtype,
        ok: result.ok,
        ...(result.ok ? {} : { error: result.error }),
      });
    }
    return result;
  }

  async function routeMcpControl(
    subtype: string,
    request: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ): Promise<McpControlResult | undefined> {
    switch (subtype) {
      case 'mcp_set_servers':
        return handleMcpSetServers(request);
      case 'mcp_reconnect':
        return handleMcpReconnect(request);
      case 'mcp_toggle':
        return handleMcpToggle(request);
      case 'mcp_status':
        return handleMcpStatus();
      case 'mcp_get_server_info':
        return handleMcpGetServerInfo(request);
      case 'mcp_get_server_tools':
        return handleMcpGetServerTools(request);
      case 'mcp_cancel_authorization':
        return handleMcpCancelAuthorization(request);
      case 'mcp_list_resources':
        return handleMcpListResources(request);
      case 'mcp_read_resource':
        return handleMcpReadResource(request, options?.signal);
      case 'mcp_call_tool':
        return handleMcpCallTool(request, options?.signal);
      case 'mcp_inject_token':
        return handleMcpInjectToken(request);
      case 'mcp_authenticate':
        return handleMcpAuthenticate(request);
      case 'mcp_oauth_callback_url':
        return handleMcpOAuthCallbackUrl(request);
      case 'mcp_clear_auth':
        return handleMcpClearAuth(request);
      case 'mcp_reload':
        return handleMcpReload(request);
      default:
        return undefined;
    }
  }

  return { handle };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
// 補助関数（ヘルパー）

// 【補足】以下はリクエスト本体（型が保証されない unknown）から安全に値を取り出すための型ガード群。
// isNonNullObject は null / undefined とプロトタイプの無いオブジェクト（Object.create(null)）を除外する。
// なお数値・文字列などのプリミティブ値も getPrototypeOf が非 null を返すため true になる点に注意。
// asStringArray は文字列以外や空文字列を捨て、1 件も残らなければ undefined を返す。
function isNonNullObject(val: unknown): val is Record<string, unknown> {
  return (
    val !== null && val !== undefined && Object.getPrototypeOf(val) !== null
  );
}

function isNumberProp(
  obj: Record<string, unknown>,
  key: string,
): number | undefined {
  const val = obj[key];
  return typeof val === 'number' ? val : undefined;
}

function asStringProp(
  obj: Record<string, unknown>,
  key: string,
): string | undefined {
  const val = obj[key];
  return typeof val === 'string' ? val : undefined;
}

function asStringArray(val: unknown): string[] | undefined {
  if (!Array.isArray(val)) return undefined;
  const names = val.filter(
    (item): item is string => typeof item === 'string' && item.length > 0,
  );
  return names.length > 0 ? names : undefined;
}

/**
 * `mcp_reload` — re-read a session's MCP sources from disk (user and project
 * settings, `.mcp.json`) and register only what changed: added servers connect,
 * removed ones are released, unchanged ones keep their pooled connection.
 * `plugins: true` also reloads the session's plugins so plugin-declared servers
 * follow. Unlike `/mcp reload`, nothing unchanged is reconnected. Project
 * servers never approved are reported as `pending`.
 *
 * Needs only the session's Config, so it works before the session's control
 * module exists (that is installed with the query runner, on the first turn).
 */
// `mcp_reload` はセッションの MCP 定義をユーザー・プロジェクト設定と
// `.mcp.json` から読み直し、変更分だけを登録する。追加分は接続し、
// 削除分は解放し、変更のないものはプールの接続を維持する。`plugins: true`
// ならプラグイン由来のサーバーも追従するようセッションのプラグインを再読み込みする。
// `/mcp reload` と異なり変更のないものは再接続しない。
// 未承認のプロジェクトサーバーは `pending` と報告する。
// セッションの Config だけを使うため、初回ターンで
// クエリランナーとともに制御モジュールを設定する前から動作する。
// 【補足】処理手順: config.reloadManagedMcpServers() に beforeReload フックを渡し、その中で
// (1) 再読み込み前のサーバー一覧を before に控える、(2) 指定サーバー名が存在するか検証、
// (3) ディスクから設定を読み直し未承認（pending）のサーバー名を集める、(4) 必要ならプラグインも再読み込み。
// 最後に before と再読み込み後の一覧を比較して added / removed / changed を返す。
// enterprise 引数は企業管理（managed）MCP の更新対象を指定する経路で、threadManager.ts から渡される。
export async function reloadSessionMcpServers(
  config: Config,
  options: {
    readonly plugins?: boolean;
    /** Re-evaluate only these servers; every other server is left untouched. */
    // 指定のサーバーのみ再評価し、それ以外は維持する。
    readonly serverNames?: readonly string[];
  } = {},
  enterprise?: { targets?: readonly ManagedMcpRefreshTarget[]; assertCurrent: () => void },
): Promise<McpControlResult> {
  const mcpManager = config.getMcpClientManager?.();
  if (!mcpManager) {
    return {
      ok: false,
      error: 'MCP client manager is not available in this session',
    };
  }
  let before: Record<string, MCPServerConfig> = {};
  let nameTargets: Set<string> | undefined;
  let pending: string[] = [];
  try {
    const names = await config.reloadManagedMcpServers({
      serverNames: options.serverNames,
      ...(enterprise ? { managedTargets: enterprise.targets, assertCurrent: enterprise.assertCurrent } : {}),
      beforeReload: async () => {
        before = config.getMcpServers() ?? {};
        if (!enterprise && options.serverNames?.length) {
          const unknown = options.serverNames.find((name) => !(name in before));
          if (unknown) throw new Error(`Unknown MCP server "${unknown}"`);
        }
        pending = Object.keys(refreshMcpServersFromDisk(config, config.getSessionArtifactProjectRoot()).pending);
        if (options.plugins === true) {
          await refreshActivePlugins({ config, reason: 'reload-command', emitToFeed: false });
        }
      },
    });
    if (names?.length === 0) return { ok: true, response: { skipped: 'not_applicable' } };
    nameTargets = names ? new Set(names) : undefined;
  } catch (err) {
    return {
      ok: false,
      error: `Failed to reload MCP servers: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return {
    ok: true,
    response: {
      ...filterServerDiff(
        diffServerConfigs(before, config.getMcpServers() ?? {}),
        nameTargets,
      ),
      pending:
        nameTargets === undefined
          ? pending
          : pending.filter((name) => nameTargets.has(name)),
    },
  };
}

// 【補足】targets が指定されていれば、差分をその名前のサーバーだけに絞り込む。
function filterServerDiff(
  diff: { added: string[]; removed: string[]; changed: string[] },
  targets: Set<string> | undefined,
): { added: string[]; removed: string[]; changed: string[] } {
  if (targets === undefined) return diff;
  const keep = (name: string) => targets.has(name);
  return {
    added: diff.added.filter(keep),
    removed: diff.removed.filter(keep),
    changed: diff.changed.filter(keep),
  };
}

/** Names added, removed or changed between two server maps (`scope` ignored). */
// ２つのサーバーマップで追加、削除、変更された名前。`scope` は比較に含めない。
function diffServerConfigs(
  before: Record<string, MCPServerConfig>,
  after: Record<string, MCPServerConfig>,
): { added: string[]; removed: string[]; changed: string[] } {
  const strip = ({ scope: _scope, ...rest }: MCPServerConfig) => rest;
  return {
    added: Object.keys(after).filter((name) => !(name in before)),
    removed: Object.keys(before).filter((name) => !(name in after)),
    changed: Object.keys(after).filter(
      (name) =>
        name in before &&
        !isDeepStrictEqual(strip(before[name]), strip(after[name])),
    ),
  };
}
