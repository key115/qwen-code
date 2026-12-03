/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Daemon-level MCP OAuth: authorize a user-level or plugin server without a
 * session, the way the settings page of a host app does.
 *
 * The host receives the browser redirect itself (`redirectUri` points at a
 * listener the host owns), so a flow is:
 *
 *   authenticate(serverId, redirectUri) → authorization URL for the host
 *   host opens the browser, receives the redirect
 *   submitCallback(serverId, callbackUrl) → this process exchanges the code,
 *     saves the token, and reconnects the pooled server
 *
 * PKCE and the token exchange stay in this process; the host only ever sees
 * the authorization code. The flow logic itself is core's
 * `MCPOAuthProvider.authenticate`, driven through the process-wide opener
 * registry the session-level `mcp_authenticate` also uses.
 *
 * A flow ends when the callback completes, when it is cancelled, or after
 * {@link MCP_AUTHORIZATION_TTL_MS}. Ending one early hands core a callback URL
 * that carries an OAuth error, so the provider stops without falling back to
 * opening a system browser.
 *
 * Brokered (gateway) servers are not handled here; their authorization lives
 * with the session's authorization coordinator.
 */
// デーモンレベルの MCP OAuth。ホストアプリの設定画面と同じ方法で、
// セッションを作らずにユーザースコープやプラグインのサーバーを認可する。
// ホストが管理するリスナーを `redirectUri` に指定し、ブラウザーのリダイレクトを
// ホスト自身が受け取る。フローは次の順序で進む。
// authenticate(serverId, redirectUri) がホスト用の認可 URL を
// 返し、ホストがブラウザーを開いてリダイレクトを受け取る。
// submitCallback(serverId, callbackUrl) により、このプロセスが
// コードを交換し、トークンを保存してプール内のサーバーに再接続する。
// PKCE とトークン交換はこのプロセスが担い、ホストに渡るのは認可コードだけ。
// フロー自体はコアの `MCPOAuthProvider.authenticate` を
// 使い、セッション単位の `mcp_authenticate` と
// 同じプロセス共通の起動レジストリを経由する。
// フローはコールバックの完了、キャンセル、または次の有効期間の経過で終了する。
// MCP_AUTHORIZATION_TTL_MS。途中で終了する場合は、コアに OAuth エラー付きのコールバック URL
// を渡す。これによりプロバイダーはシステムのブラウザーを
// 開き直さずに停止する。
// 仲介型（ゲートウェイ）のサーバーは、セッションの
// 認可コーディネーターが処理する。
//
// 【補足】このファイルの役割: デーモン（常駐ホスト）が、セッションを介さずに MCP サーバーの
// OAuth 認可を行うクラス DaemonMcpAuthorization を提供する。Java でいう「状態を持つサービス
// クラス」で、サーバーごとに進行中のフロー（AuthorizationFlow）を Map で管理する。
// 処理の流れ（具体例）:
//  1. ホストが authenticate('user:github', { redirectUri }) を呼ぶ
//  2. core の MCPOAuthProvider.authenticate() が PKCE 等を準備し、ブラウザーを開く代わりに
//     ここで登録した opener（openFor）を呼ぶ → 認可 URL をホストへ返す
//  3. ホストがブラウザーで認可を受け、リダイレクト URL を submitCallback() で渡す
//  4. core がコードをトークンに交換して保存 → プールのサーバーに再接続
// 呼び出し元: 同ディレクトリの daemonMcpService.ts。

import { randomUUID } from 'node:crypto';
import {
  getErrorMessage,
  MCPOAuthProvider,
  MCPOAuthTokenStorage,
  mcpServerKeyId,
  runLogger,
  type MCPOAuthConfig,
  type McpOAuthBrowserOpenMeta,
  type McpOAuthBrowserOpenResult,
  type MCPServerConfig,
  type McpServerKey,
  type OAuthToken,
} from '@qwen-code/core';
import {
  registerMcpOAuthOpener,
  unregisterMcpOAuthOpener,
} from '@qwen-code/core';
import { userMcpServerKey } from '../../../mcp/framework.js';
import { defaultMcpAuthMethod, type DaemonMcpContext } from './context.js';
import { DaemonMcpError } from './errors.js';
import {
  resolveServer,
  type McpServerSummary,
  type ResolvedMcpServer,
} from './queries.js';
import { rawUserMcpServers } from './userSettings.js';
import { waitAtMost } from './waitAtMost.js';

/** Same budget the host app gives a browser authorization. */
// ホストアプリがブラウザーでの認可に与える待ち時間と同じ。
export const MCP_AUTHORIZATION_TTL_MS = 10 * 60 * 1000;

/**
 * How long a delete or clear waits for a flow that is already exchanging the
 * code for a token. Past it they go ahead; the flow's own check after the
 * exchange still removes a token saved for a deleted server.
 */
// コードをトークンに交換中に削除や消去が呼ばれたとき、交換完了を待つ上限。
// 上限に達すれば削除や消去を進める。交換が後から終わった場合も、
// フロー自身が削除済みサーバーのトークンを取り除く。
export const MCP_AUTHORIZATION_SETTLE_WAIT_MS = 10_000;

/** Makes core's provider end a flow with an error instead of a browser. */
// ブラウザーを開く代わりに、コアのプロバイダーにエラーでフローを終了させる。
// 【補足】フローを中断したいときは、この「OAuth エラー付きのコールバック URL」を core に渡す。
// core はこれを認可拒否として扱い、フローを失敗で終わらせる。
const ABORT_CALLBACK_URL =
  'http://127.0.0.1/?error=access_denied&error_description=';

export interface McpAuthorizationStart {
  /** False when stored credentials were enough and no browser step is needed. */
  // 保存済みの認証情報だけで足り、ブラウザーでの操作が不要なら false。
  readonly requiresUserAction: boolean;
  readonly authUrl?: string;
  /** Epoch ms after which an unfinished flow is dropped. */
  // 未完了のフローを破棄する期限。エポックからのミリ秒で表す。
  readonly expiresAt?: number;
}

export interface McpCancelAuthorizationResult {
  /** A flow existed and was waiting for the user. */
  // フローが存在し、ユーザーの応答を待っていた。
  readonly cancelled: boolean;
  /** Why nothing was cancelled. */
  // 何も取り消されなかった理由。
  readonly reason?: 'not_in_progress' | 'completing';
}

export interface McpClearAuthResult {
  readonly credentialsDeleted: boolean;
  readonly server: McpServerSummary;
}

/** One OAuth flow this process runs for a server, from start to token. */
// このプロセスが１つのサーバーに対して開始し、トークンを得るまでの OAuth フロー。
// 【補足】フロー 1 件の状態を持つ。authUrl と openerResult は「外部から resolve する Promise」
// （Java の CompletableFuture に相当）で、constructor で resolve 関数を取り出して保持する。
// フィールドの `!`（completion! など）は「constructor 外で必ず代入する」と型チェッカーに伝える
// 明確な代入アサーション（definite assignment assertion）。
class AuthorizationFlow {
  readonly flowId = randomUUID();
  /** Core reached the browser step and is waiting on {@link openerResult}. */
  // コアがブラウザーの段階に進み、openerResult を待っている。
  claimed = false;
  /**
   * Ended by a clear or a delete. The flow stays in `flows` until it settles,
   * so core's browser step, if still ahead, reaches it and gets the abort.
   */
  // 認証情報の消去またはサーバーの削除で終了した。フローは決着が付くまで `flows` に
  // 残し、コアが後からブラウザー段階に進んでも中止を通知できるようにする。
  revoked = false;
  /** Set right after the provider starts; settles when the flow ends. */
  // プロバイダーの起動直後に設定し、フローの終了時に決着する。
  completion!: Promise<OAuthToken>;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Settles once core has built the authorization URL. */
  // コアが認可 URL を組み立てると決着する。
  readonly authUrl: Promise<string>;
  /** What core gets back from the browser step. */
  // ブラウザー段階からコアに返す値。
  readonly openerResult: Promise<McpOAuthBrowserOpenResult>;
  private resolveAuthUrl!: (url: string) => void;
  private resolveOpener!: (result: McpOAuthBrowserOpenResult) => void;
  private finished = false;

  constructor(
    readonly key: McpServerKey,
    readonly name: string,
    readonly expiresAt: number,
    readonly enterprise = false,
  ) {
    this.authUrl = new Promise((resolve) => {
      this.resolveAuthUrl = resolve;
    });
    this.openerResult = new Promise((resolve) => {
      this.resolveOpener = resolve;
    });
  }

  /** Core's browser step for this flow: publish the URL, wait for a result. */
  // このフローにおけるコアのブラウザー段階。URL を公開して結果を待つ。
  claim(authUrl: string): Promise<McpOAuthBrowserOpenResult> {
    this.claimed = true;
    // An ended flow gets its abort back; its URL is never offered to the host.
    // 終了済みのフローには中止結果を返し、その URL をホストに公開しない。
    if (!this.finished) this.resolveAuthUrl(authUrl);
    return this.openerResult;
  }

  /** Hands core the browser result; false when one was already given. */
  // ブラウザーの結果をコアに渡す。既に渡していれば false。
  finish(result: McpOAuthBrowserOpenResult): boolean {
    if (this.finished) return false;
    this.finished = true;
    this.resolveOpener(result);
    return true;
  }
}

export interface DaemonMcpAuthorizationOptions {
  readonly createProvider?: (
    serverName: string,
    config: MCPServerConfig,
  ) => Pick<MCPOAuthProvider, 'authenticate'>;
  readonly now?: () => number;
  readonly ttlMs?: number;
  readonly settleWaitMs?: number;
}

// 【補足】flows はプールキー ID → 進行中フロー。openerKey は core の OAuth ブラウザー起動
// レジストリに登録した opener の識別子（フローが 1 件以上ある間だけ登録する）。
// options の createProvider / now / ttlMs / settleWaitMs はテストで差し替えるための依存注入。
export class DaemonMcpAuthorization {
  private readonly flows = new Map<string, AuthorizationFlow>();
  private openerKey: symbol | undefined;
  private readonly createProvider: (
    serverName: string,
    config: MCPServerConfig,
  ) => Pick<MCPOAuthProvider, 'authenticate'>;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly settleWaitMs: number;

  constructor(
    private readonly context: DaemonMcpContext,
    options: DaemonMcpAuthorizationOptions = {},
  ) {
    this.createProvider =
      options.createProvider ??
      ((serverName, config) =>
        new MCPOAuthProvider(
          MCPOAuthTokenStorage.forServer(serverName, config),
        ));
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? MCP_AUTHORIZATION_TTL_MS;
    this.settleWaitMs =
      options.settleWaitMs ?? MCP_AUTHORIZATION_SETTLE_WAIT_MS;
  }

  /**
   * Starts (or rejoins) the OAuth flow for a server. A flow still waiting for
   * the user returns the same URL, so a host that lost its window can reopen
   * it instead of being stuck until the flow expires.
   */
  // サーバーの OAuth フローを開始するか、進行中のフローに戻る。
  // ユーザーの操作待ちであれば同じ URL を返すので、ホストが
  // ウィンドウを失っても期限切れを待たずに開き直せる。
  async authenticate(
    serverId: string,
    request: { readonly redirectUri: string },
  ): Promise<McpAuthorizationStart> {
    const target = this.resolveOAuthServer(serverId);
    const id = mcpServerKeyId(target.key);
    const existing = this.flows.get(id);
    if (existing && !existing.revoked) return this.awaitStart(existing, target);
    // An ended flow may still be exchanging its code (bounded by the token
    // request timeout); a new one starts after its cleanup, never alongside.
    // 終了扱いのフローでも、トークン要求のタイムアウトまではコードの
    // 交換中かもしれない。新規フローは後片付け後に開始し、同時には進めない。
    if (existing) await existing.completion.catch(() => {});

    const serverUrl = target.config.httpUrl ?? target.config.url;
    const flow = this.startFlow(
      target,
      {
        ...target.config.oauth,
        enabled: true,
        redirectUri: request.redirectUri,
      },
      serverUrl,
    );
    return this.awaitStart(flow, target);
  }

  /** Completes a flow with the redirect URL the host received. */
  // ホストが受信したリダイレクト URL でフローを完了する。
  // 【補足】ブラウザー段階に達した（claimed）フローが無ければ NOT_IN_PROGRESS。finish() が
  // false（既に別の結果を渡し済み）なら完了処理中として拒否。成功したら再接続して最新の概要を返す。
  async submitCallback(
    serverId: string,
    callbackUrl: string,
  ): Promise<McpServerSummary> {
    const target = resolveServer(this.context, serverId);
    const flow = this.flows.get(mcpServerKeyId(target.key));
    if (!flow || !flow.claimed) {
      throw new DaemonMcpError(
        'NOT_IN_PROGRESS',
        `No authorization is waiting for a callback for "${target.name}".`,
      );
    }
    if (!flow.finish({ callbackUrl })) {
      throw new DaemonMcpError(
        'NOT_IN_PROGRESS',
        `The authorization for "${target.name}" is already completing.`,
      );
    }
    try {
      await flow.completion;
    } catch (error) {
      throw new DaemonMcpError(
        'AUTH_FAILED',
        `Authorization for "${target.name}" failed: ${getErrorMessage(error)}`,
      );
    }
    await this.reconnectPooled(target);
    return target.describe();
  }

  /** Ends a flow that is still waiting for the user. */
  // ユーザーの操作待ちのフローを終了する。
  cancel(serverId: string): McpCancelAuthorizationResult {
    const target = resolveServer(this.context, serverId, {
      allowDisabled: true,
    });
    const flow = this.flows.get(mcpServerKeyId(target.key));
    if (!flow) return { cancelled: false, reason: 'not_in_progress' };
    if (!this.abort(flow, 'Authorization cancelled')) {
      return { cancelled: false, reason: 'completing' };
    }
    return { cancelled: true };
  }

  /**
   * Deletes the stored credentials and reconnects, which leaves a server that
   * needs OAuth in `auth_required`. Config and third-party grants are kept.
   */
  // 保存済みの認証情報を削除して再接続する。OAuth が必要なサーバーは
  // `auth_required` となる。設定と第三者サービス側の認可は維持する。
  async clear(serverId: string): Promise<McpClearAuthResult> {
    // A disabled server can still have local credentials to clear; it is
    // just not reconnected afterwards.
    // 無効なサーバーにも消去対象のローカル認証情報があり得る。
    // 消去後の再接続だけを省く。
    const target = this.resolveOAuthServer(serverId, { allowDisabled: true });
    await this.settle(target.key, 'Authorization cleared');
    const credentialsDeleted = await this.context.deleteCredentials(
      target.name,
      target.config,
    );
    if (target.enabled) await this.reconnectPooled(target);
    return { credentialsDeleted, server: await target.describe() };
  }

  /**
   * Ends the flow of a user-level server before its entry's credentials are
   * deleted (the entry itself is already gone from settings).
   */
  // ユーザースコープのサーバーの認証情報を削除する前にフローを
  // 終了する。この時点で設定の登録自体は削除済み。
  settleUserServer(configKey: string): Promise<void> {
    return this.settle(userMcpServerKey(configKey), 'MCP server deleted');
  }

  /** Ends every flow; used when the daemon shuts down. */
  // 全フローを終了する。デーモンの終了時に使う。
  // 【注意: 実装との差異】上のコメントは「全フローを終了」と書かれているが、invalidate() は
  // 引数 key の 1 フローだけを終了する（サーバー設定が変わったとき用）。全フローを終了して
  // デーモン終了時に使われるのは直後の dispose() のほう。
  invalidate(key: McpServerKey): void {
    const flow = this.flows.get(mcpServerKeyId(key));
    if (!flow) return;
    flow.revoked = true;
    this.abort(flow, 'MCP server changed');
  }

  dispose(): void {
    for (const flow of this.flows.values()) {
      flow.revoked = true;
      this.abort(flow, 'Daemon shutting down');
    }
    this.releaseOpener();
  }

  // ── internals ──────────────────────────────────────────────────────────────
  // ── 内部実装 ──────────────────────────────────────────────────────────────
  // （ここから下はこのクラス内部だけで使う private メソッド）

  /**
   * Makes sure no flow for `key` can leave a token behind: a flow waiting for
   * the user ends now; one already exchanging the code is waited for
   * (bounded), and if it finishes later it takes back the token it saved.
   */
  // `key` に対応するフローがトークンを残さないようにする。
  // ユーザーの操作待ちなら直ちに終了する。コードの交換中なら上限まで待ち、
  // それ以降に完了した場合はフロー自身が保存したトークンを取り消す。
  private async settle(key: McpServerKey, reason: string): Promise<void> {
    const flow = this.flows.get(mcpServerKeyId(key));
    if (!flow) return;
    flow.revoked = true;
    this.abort(flow, reason);
    await waitAtMost(
      flow.completion.catch(() => {}),
      this.settleWaitMs,
    );
  }

  /** Unreadable settings count as present: never drop a token on a read failure. */
  // 設定を読めない場合は登録が存在するとみなし、読み取り失敗だけを理由にトークンを消さない。
  private userEntryExists(configKey: string): boolean {
    const settings = this.context.readUserSettings();
    return (
      settings.isUserSettingsLoadRejected() ||
      Object.hasOwn(rawUserMcpServers(settings), configKey)
    );
  }

  // 【補足】認可方式が 'oauth' のサーバーだけを対象にする。'brokered'（ゲートウェイ経由）や
  // 'none'（stdio 等）は UNSUPPORTED。
  private resolveOAuthServer(
    serverId: string,
    options: { readonly allowDisabled?: boolean } = {},
  ): ResolvedMcpServer {
    const target = resolveServer(this.context, serverId, options);
    const method =
      this.context.authMethodOf?.(target.config) ??
      defaultMcpAuthMethod(target.config);
    if (method !== 'oauth') {
      throw new DaemonMcpError(
        'UNSUPPORTED',
        method === 'brokered'
          ? `MCP server "${target.name}" is authorized through its gateway, not OAuth.`
          : `MCP server "${target.name}" does not use OAuth.`,
      );
    }
    return target;
  }

  private startFlow(
    target: ResolvedMcpServer,
    oauthConfig: MCPOAuthConfig,
    serverUrl: string | undefined,
  ): AuthorizationFlow {
    const id = mcpServerKeyId(target.key);
    const flow = new AuthorizationFlow(
      target.key,
      target.name,
      this.now() + this.ttlMs,
      target.source === 'enterprise',
    );
    this.flows.set(id, flow);
    this.ensureOpener();
    flow.timer = setTimeout(() => {
      flow.revoked = true;
      this.abort(flow, 'Authorization expired');
    }, this.ttlMs);
    flow.timer.unref?.();
    runLogger.log(
      `[daemon-mcp-auth] authorization started server=${target.name}`,
    );

    // 【補足】core の認可処理を開始する。オプションの意味:
    // - skipConsent: 同意確認を省く（ホスト側の UI で既に同意済み）
    // - flowId: openFor() でこのフローを特定するための ID
    // - beforeTokenCommit: トークン保存直前のフック。フローが無効化済みなら例外で保存を止める
    // - hostDeliversCallback: コールバックはローカルサーバーでなくホストから届く
    // then で「交換中に消去/削除された」場合のトークン取り消し、finally で後片付けを行う。
    flow.completion = this.createProvider(target.name, target.config)
      .authenticate(target.name, oauthConfig, serverUrl, {
        skipConsent: true,
        flowId: flow.flowId,
        beforeTokenCommit: () => {
          if (flow.revoked || this.flows.get(id) !== flow)
            throw new Error('Authorization ended');
          if (target.source === 'enterprise') target.assertCurrent?.();
        },
        // The host receives the redirect and submits it as the callback URL.
        // ホストがリダイレクトを受け取り、その URL をコールバックとして送る。
        hostDeliversCallback: true,
      })
      .then(async (token) => {
        // Cleared or deleted while the code was being exchanged: take back
        // what was just saved, unless a newer sign-in already replaced it.
        // コードの交換中に消去または削除された場合は、より新しいサイン
        // インに置き換わっていない限り、直前に保存した値を取り消す。
        if (
          flow.revoked ||
          (target.source === 'user' && !this.userEntryExists(target.name))
        ) {
          await this.context.deleteCredentialsIfToken(
            target.name,
            token,
            target.config,
          );
          throw new Error(`Authorization for "${target.name}" was ended`);
        }
        return token;
      })
      .finally(() => {
        clearTimeout(flow.timer);
        if (this.flows.get(id) === flow) this.flows.delete(id);
        if (this.flows.size === 0) this.releaseOpener();
      });
    flow.completion.then(
      () =>
        runLogger.log(
          `[daemon-mcp-auth] authorization completed server=${target.name}`,
        ),
      (error: unknown) =>
        runLogger.warn(
          `[daemon-mcp-auth] authorization ended server=${target.name}: ${getErrorMessage(error)}`,
        ),
    );
    return flow;
  }

  /** Resolves with the URL, or with "nothing to do" when it finished silently. */
  // URL が得られればそれを返す。操作なしで完了した場合は「処理不要」に相当する値で解決する。
  // 【補足】「認可 URL ができる」か「フローが終わる」かの早い方を Promise.race で待つ。
  // URL が先ならユーザー操作が必要、成功で終われば保存済み認証情報で足りた（再接続のみ）、
  // 失敗なら AUTH_FAILED。`as const` は kind をリテラル型にして判別可能ユニオンにするため。
  private async awaitStart(
    flow: AuthorizationFlow,
    target: ResolvedMcpServer,
  ): Promise<McpAuthorizationStart> {
    const outcome = await Promise.race([
      flow.authUrl.then((authUrl) => ({ kind: 'url' as const, authUrl })),
      flow.completion.then(
        () => ({ kind: 'done' as const }),
        (error: unknown) => ({ kind: 'failed' as const, error }),
      ),
    ]);
    if (outcome.kind === 'url') {
      return {
        requiresUserAction: true,
        authUrl: outcome.authUrl,
        expiresAt: flow.expiresAt,
      };
    }
    if (outcome.kind === 'failed') {
      throw new DaemonMcpError(
        'AUTH_FAILED',
        `Authorization for "${target.name}" could not start: ${getErrorMessage(outcome.error)}`,
      );
    }
    await this.reconnectPooled(target);
    return { requiresUserAction: false };
  }

  private abort(flow: AuthorizationFlow, reason: string): boolean {
    return flow.finish({
      callbackUrl: `${ABORT_CALLBACK_URL}${encodeURIComponent(reason)}`,
    });
  }

  // 【補足】core のプロセス共通レジストリに「ブラウザーを開く代わりの関数」を登録・解除する。
  private ensureOpener(): void {
    if (this.openerKey !== undefined) return;
    this.openerKey = registerMcpOAuthOpener((authUrl, meta) =>
      this.openFor(authUrl, meta),
    );
  }

  private releaseOpener(): void {
    unregisterMcpOAuthOpener(this.openerKey);
    this.openerKey = undefined;
  }

  /** Claims core's open request for a flow this object started. */
  // このオブジェクトが開始したフローについて、コアのブラウザー起動要求を引き受ける。
  private openFor(
    authUrl: string,
    meta: McpOAuthBrowserOpenMeta,
  ): Promise<McpOAuthBrowserOpenResult> {
    const flow = [...this.flows.values()].find(
      (candidate) =>
        !candidate.claimed &&
        (meta.flowId
          ? candidate.flowId === meta.flowId
          : !candidate.enterprise && candidate.name === meta.serverName),
    );
    if (!flow) {
      throw new Error(
        `No daemon-level authorization is waiting for "${meta.serverName ?? '<unknown>'}".`,
      );
    }
    return flow.claim(authUrl);
  }

  // 【補足】トークン保存後、プールに接続があれば再接続して新しい認証情報を使わせる。
  // 対象が古くなっていた（assertCurrent が例外）場合や再接続失敗は、例外にせず静かに終える。
  private async reconnectPooled(target: ResolvedMcpServer): Promise<void> {
    try {
      target.assertCurrent?.();
    } catch {
      return;
    }
    const manager = this.context.getMcpManager();
    if (!manager?.getClient(target.key)) return;
    try {
      await manager.reconnect(target.key, false);
    } catch (error) {
      runLogger.warn(
        `[daemon-mcp-auth] credentials saved but reconnect failed server=${target.name}: ${getErrorMessage(error)}`,
      );
    }
  }
}
