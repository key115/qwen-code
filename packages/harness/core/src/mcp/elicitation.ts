/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Client  } from '@modelcontextprotocol/client';
import { type ElicitRequest, type ElicitResult } from '@modelcontextprotocol/client';
import { NotificationType } from '../hooks/types.js';
import type { HookSystem } from '../hooks/hookSystem.js';
import { getMcpErrorMessage } from './errors.js';
import type { McpProgressReporter } from './client/progress.js';
import type { ElicitationBridge } from './mcpClientContext.js';

// 【補足】このファイルの役割: MCP の Elicitation（エリシテーション）機能の実装。
// Elicitation とは、MCP サーバーがツール実行の途中で「ユーザーに追加情報を入力してほしい」と
// クライアントへ要求する仕組み（例: デプロイ先の環境名を選ばせる、外部サイトでの承認 URL を開かせる）。
// 2 つのモードがある:
// - form: サーバーが JSON Schema（requestedSchema）を送り、ユーザーがフォームに入力した値を返す
// - url: サーバーが URL を送り、ユーザーがブラウザで操作する。完了は後から通知で届く
// 流れ: connector/connectMcpServer.ts が registerElicitationHandlers() で MCP クライアントにハンドラーを登録
// → サーバーから要求が来ると McpElicitationHost.request()（Config が生成, config/config.ts）が
// ユーザー定義フック → UI への橋渡し（harness/cli の thread-session/host/elicitationBridge.ts）の順で処理する。

/**
 * Per-session elicitation wiring. The session manager supplies this only for
 * session-owned and SDK-injected servers; shared plugin/disk connections never
 *
 * 日本語
 * セッション単位の Elicitation の配線。セッションマネージャーは、セッション所有のサーバーと
 * SDK が注入したサーバーにだけこれを渡す。共有のプラグイン/ディスク設定由来の接続は受け取らない。
 * 【補足】共有接続は複数セッションで使われるため、どのセッションのユーザーに尋ねればよいか決められないから
 * 【推測】。
 * receive one.
 */
export interface McpElicitationHandler {
  request(
    params: ElicitRequest['params'],
    signal: AbortSignal | undefined,
    progressReporter: McpProgressReporter | undefined,
  ): Promise<ElicitResult>;
  complete?(elicitationId: string): void;
}

// 【補足】MCP SDK の Client に 2 つのハンドラーを登録する:
// 1. `elicitation/create` リクエスト（サーバー→クライアント）: handler.request() に委譲し、
//    その戻り値（ユーザーの回答）が MCP の応答としてサーバーへ返る。ctx.mcpReq.signal はサーバー側が
//    リクエストを取り消したときに中断される AbortSignal
// 2. `notifications/elicitation/complete` 通知: URL モードの完了をハンドラーに伝える
export function registerElicitationHandlers(
  client: Client,
  handler: McpElicitationHandler,
  progressReporter: McpProgressReporter | undefined,
): void {
  client.setRequestHandler('elicitation/create', (request, ctx) =>
    handler.request(request.params, ctx.mcpReq.signal, progressReporter),
  );

  // URL-mode elicitations complete asynchronously via this notification.
  // （URL モードの Elicitation は、この通知によって非同期に完了する）
  client.setNotificationHandler(
    'notifications/elicitation/complete',
    async (notification) => {
      handler.complete?.(notification.params.elicitationId);
    },
  );
}

/** Host services the session-level elicitation flow reads. */
// （セッション単位の Elicitation 処理が参照するホスト側のサービス。フックシステムと診断出力）
export interface McpElicitationHostOptions {
  getHookSystem?(): HookSystem | undefined;
  emitDiagnostic(
    severity: 'info' | 'warning' | 'error',
    message: string,
    error?: unknown,
    serverName?: string,
  ): void;
}

/**
 * Session-scoped elicitation service. It is handed only to session-owned
 * servers (dynamic and SDK-injected), which are the only registrations that
 *
 * 日本語
 * セッション単位の Elicitation サービス。セッション所有のサーバー（動的追加・SDK 注入）にだけ渡される。
 * Elicitation ハンドラーを持つ登録はそれらだけだからである。
 * carry an elicitation handler.
 */
export class McpElicitationHost {
  private readonly options: McpElicitationHostOptions;
  private bridge: ElicitationBridge | undefined;

  constructor(options: McpElicitationHostOptions) {
    this.options = options;
  }

  // 【補足】UI への橋渡しを設定する。harness/cli の thread-session/host/elicitationBridge.ts が呼ぶ。
  // 未設定のままだと request() はユーザーに尋ねられず 'cancel' を返す。
  setElicitationBridge(bridge: ElicitationBridge | undefined): void {
    this.bridge = bridge;
  }

  /**
   * Forward MCP `elicitation/create` requests through the user-configured
   * Elicitation hooks (which may short-circuit with an auto-response), then up
   * to the host bridge if no hook decided. Runs the response through
   * ElicitationResult hooks so user hooks can override the action/content.
   *
   * 日本語
   * MCP の `elicitation/create` 要求を、まずユーザーが設定した Elicitation フックに通す
   * （フックが自動応答して処理を打ち切ることもある）。どのフックも決めなければホストの橋渡し（bridge）へ渡す。
   * 得られた応答は ElicitationResult フックに通し、ユーザーのフックが action/content を上書きできるようにする。
   *
   * 【補足】戻り値 ElicitResult の action は 'accept'（承諾。content に入力値）/ 'decline'（拒否）/
   * 'cancel'（キャンセル）のいずれか。全体の流れ:
   * 1. 要求パラメータから mode・elicitationId・requestedSchema・url を取り出す
   * 2. Elicitation フックを実行 → ブロック判定なら decline、accept/decline/cancel を返したらそれを採用
   * 3. フックが決めなければ bridge（UI のダイアログ等）でユーザーに尋ねる。bridge がなければ cancel
   * 4. ElicitationResult フックで最終結果を上書き/ブロックできる
   * どのフックやブリッジが例外を投げても、警告を出すだけで処理は継続する（ユーザー操作の失敗で
   * ツール呼び出し全体を壊さないため）。
   */
  async request(
    mcpServerName: string,
    requestParams: ElicitRequest['params'],
    signal: AbortSignal | undefined,
    progressReporter: McpProgressReporter | undefined,
  ): Promise<ElicitResult> {
  const mode: 'form' | 'url' = requestParams.mode === 'url' ? 'url' : 'form';
  // 【補足】`'x' in obj` はプロパティの存在チェック。要求パラメータは form 用/url 用で形が異なる
  // ユニオン型なので、存在を確かめてから取り出している。
  const elicitationId =
    'elicitationId' in requestParams
      ? (requestParams.elicitationId as string | undefined)
      : undefined;
  const requestedSchema =
    'requestedSchema' in requestParams
      ? (requestParams.requestedSchema as Record<string, unknown> | undefined)
      : undefined;
  const url =
    'url' in requestParams
      ? (requestParams.url as string | undefined)
      : undefined;

  const hookSystem = this.options.getHookSystem?.();

  // Step 1 — Elicitation hooks. Hooks may auto-respond (short-circuit), block
  // (return decline), or pass through.
  // （ステップ 1 — Elicitation フック。フックは自動応答（打ち切り）、ブロック（decline を返す）、
  // 素通しのいずれかを行える）
  let preempted: ElicitResult | undefined;
  if (hookSystem) {
    try {
      const hookResult = await hookSystem.fireElicitationEvent(
        mcpServerName,
        requestParams.message,
        {
          mode,
          ...(url ? { url } : {}),
          ...(elicitationId ? { elicitationId } : {}),
          ...(requestedSchema ? { requestedSchema } : {}),
        },
        signal,
      );
      const finalOutput = hookResult.finalOutput;
      if (finalOutput?.isBlockingDecision()) {
        preempted = { action: 'decline' };
      } else {
        // 【補足】finalOutput の具体的な型が getAction/getContent を持つとは限らないため、
        // 「持っているかもしれない」型にキャストしてから `?.()` で安全に呼び出している。
        const action = (
          finalOutput as
            | { getAction?: () => ElicitResult['action'] | undefined }
            | undefined
        )?.getAction?.();
        if (action === 'accept') {
          const content = (
            finalOutput as { getContent?: () => unknown } | undefined
          )?.getContent?.();
          preempted = {
            action,
            ...(content && typeof content === 'object'
              ? { content: content as ElicitResult['content'] }
              : {}),
          };
        } else if (action === 'decline' || action === 'cancel') {
          preempted = { action };
        }
      }
    } catch (error) {
      this.options.emitDiagnostic(
        'warning',
        `Elicitation hook failed for '${mcpServerName}': ${getMcpErrorMessage(error)}`,
        error,
        mcpServerName,
      );
    }
  }

  // Step 2 — forward to host bridge if no hook decided.
  // （ステップ 2 — どのフックも決めなかった場合はホストの bridge に転送する）
  let rawResult: ElicitResult;
  if (preempted) {
    rawResult = preempted;
  } else {
    const bridge = this.bridge;
    if (!bridge) {
      rawResult = { action: 'cancel' };
    } else {
      // A dialog can stay open longer than the tool call's idle budget; the
      // user waiting on it is not a stalled server.
      // （ダイアログはツール呼び出しのアイドル時間の上限より長く開いていることがある。
      // ユーザーの入力待ちはサーバーの停止（応答なし）ではないので、その間はアイドルタイムアウトを止める。
      // finally で必ず再開する）
      progressReporter?.pauseIdleTimeouts?.();
      try {
        const result = await bridge.requestElicitation(
          mcpServerName,
          requestParams,
          signal,
        );
        // Defensive normalization — the host might return a partial shape.
        // （防御的な正規化 — ホストが不完全な形の値を返すかもしれないので、想定外なら cancel 扱い）
        rawResult =
          result &&
          (result.action === 'accept' ||
            result.action === 'decline' ||
            result.action === 'cancel')
            ? result
            : { action: 'cancel' };
      } catch (error) {
        this.options.emitDiagnostic(
          'warning',
          `Elicitation bridge failed for '${mcpServerName}': ${getMcpErrorMessage(error)}`,
          error,
          mcpServerName,
        );
        rawResult = { action: 'cancel' };
      } finally {
        progressReporter?.resumeIdleTimeouts?.();
      }
    }
  }

  // Step 3 — ElicitationResult hooks. Hooks can override action/content or
  // block (force decline). The base hookSystem.fireElicitationEvent already
  // fires an ElicitationDialog notification, but the result side has no
  // built-in notification — fire one here for observability.
  // （ステップ 3 — ElicitationResult フック。フックは action/content を上書きしたり、ブロック
  // （強制的に decline）したりできる。基盤の hookSystem.fireElicitationEvent はすでに
  // ElicitationDialog 通知を発火しているが、結果側には組み込みの通知がない — 観測のためにここで発火する）
  // 【注意: 実装との差異】「ここで通知を発火する」とあるが、このファイル内に通知を発火するコードはない。
  // 現在は hooks/hookSystem.ts の fireElicitationResultEvent() 自身が ElicitationResponse 通知を
  // 発火しているので、コメントが古くなっているものと思われる。
  if (!hookSystem) {
    return rawResult;
  }
  try {
    const resultHook = await hookSystem.fireElicitationResultEvent(
      mcpServerName,
      rawResult.action,
      {
        ...(rawResult.content
          ? { content: rawResult.content as Record<string, unknown> }
          : {}),
        mode,
        ...(elicitationId ? { elicitationId } : {}),
      },
      signal,
    );
    const finalOutput = resultHook.finalOutput;
    if (finalOutput?.isBlockingDecision()) {
      return { action: 'decline' };
    }
    // 【補足】フックが action を返したらそれで上書きする。上書き後が accept の場合の content は
    // 「フックの content」→「元の結果の content」→「なし」の優先順で決める。accept 以外では content を付けない。
    const overrideAction = (
      finalOutput as
        | { getAction?: () => ElicitResult['action'] | undefined }
        | undefined
    )?.getAction?.();
    if (overrideAction) {
      const overrideContent = (
        finalOutput as { getContent?: () => unknown } | undefined
      )?.getContent?.();
      return {
        action: overrideAction,
        ...(overrideAction === 'accept'
          ? overrideContent && typeof overrideContent === 'object'
            ? { content: overrideContent as ElicitResult['content'] }
            : rawResult.content
              ? { content: rawResult.content }
              : {}
          : {}),
      };
    }
    return rawResult;
  } catch (error) {
    this.options.emitDiagnostic(
      'warning',
      `ElicitationResult hook failed for '${mcpServerName}': ${getMcpErrorMessage(error)}`,
      error,
      mcpServerName,
    );
    return rawResult;
  }
}

  // 【補足】URL モードの完了通知を受けたときに呼ばれる。UI 側へ完了を伝え、フックにも通知イベントを送る。
  // `void` 演算子は Promise の結果を待たない（投げっぱなし）ことを明示する書き方。
  complete(mcpServerName: string, elicitationId: string): void {
    this.bridge?.notifyElicitationComplete?.(mcpServerName, elicitationId);

    void this.options
      .getHookSystem?.()
      ?.fireNotificationEvent(
        NotificationType.ElicitationComplete,
        `MCP server "${mcpServerName}" confirmed elicitation ${elicitationId} complete`,
        { mcpServerName, elicitationId },
      );
  }
}
