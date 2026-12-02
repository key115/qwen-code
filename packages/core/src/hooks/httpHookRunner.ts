/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 種別 `http` のフックを実行するランナー。フック入力を JSON にして
// 設定された URL へ POST し、レスポンス（JSON またはプレーンテキスト）を HookOutput に変換する。
// 呼び出し元: hookRunner.ts の HookRunner（コンストラクターで生成し、executeHook() の
// HookType.Http 分岐から execute() を呼ぶ）。
// 安全対策の要点:
//   1. URL の形式・許可リスト検証（urlValidator.ts）
//   2. DNS 解決後の IP 検証による SSRF 防止（ssrfGuard.ts）
//   3. リダイレクトを追わない（検証していない宛先へ送らないため）
//   4. タイムアウトと中断シグナル（AbortSignal）による打ち切り
// 【補足】HTTP のエラー・タイムアウト・接続失敗はいずれも「非ブロッキングエラー」として扱い、
// エージェントの処理は継続させる（フック側の障害で作業全体を止めない設計）。

import { createDebugLogger } from '../utils/debugLogger.js';
import { interpolateHeaders, interpolateUrl } from './envInterpolator.js';
import { UrlValidator } from './urlValidator.js';
import { combineAbortSignals } from '../utils/abortController.js';
import { isBlockedAddress, isMetadataAddress } from './ssrfGuard.js';
import { lookup as dnsLookup } from 'dns';
import { HookAbortError, HookTimeoutError } from './hook-errors.js';
import { DEFAULT_HTTP_HOOK_TIMEOUT_SECONDS } from './hook-timeout.js';
import { isBlockingHookOutput } from './types.js';
import type {
  HttpHookConfig,
  HookInput,
  HookOutput,
  HookExecutionResult,
  HookEventName,
} from './types.js';

const debugLogger = createDebugLogger('HTTP_HOOK_RUNNER');

/**
 * Maximum output length (10,000 characters as per Qwen Code spec)
 * （出力の最大長。Qwen Code の仕様どおり 10,000 文字）
 * 【補足】フック出力はモデルのコンテキストに入り得るため、巨大なレスポンスでトークンを
 * 浪費しないよう上限を設けている。
 */
const MAX_OUTPUT_LENGTH = 10000;

/**
 * Resolve a hostname and validate that all resolved IPs are not in blocked
 * ranges. This is the core of DNS-level SSRF protection, aligned with
 *
 * NOTE: Node.js native `fetch` does not support a custom `lookup` option
 * (unlike axios). We validate resolved IPs immediately before the fetch
 * call to minimize the rebinding window.
 *
 * 日本語
 * ホスト名を解決し、解決されたすべての IP がブロック対象範囲に無いことを検証する。
 * これは DNS レベルの SSRF 対策の中核であり、（Claude Code の実装に）合わせている。
 *
 * 注意: Node.js ネイティブの `fetch` は（axios と違い）独自の `lookup` オプションをサポートしない。
 * リバインディングの時間窓を最小化するため、fetch 呼び出しの直前に解決済み IP を検証する。
 *
 * 【注意: 実装との差異】英語原文 1 段落目は "aligned with" の後が途切れており、何に合わせたのかが
 * 書かれていない（ssrfGuard.ts の記述から Claude Code の実装と推測される）。
 * 【補足】戻り値は { ok, error? }。ok=false なら error に理由が入る。コールバック型の dns.lookup を
 * `new Promise` で包んで async/await で使えるようにしている。reject は一切使わず、常に resolve する。
 */
async function validateResolvedHost(
  hostname: string,
  allowPrivateNetworkHosts: boolean = false,
): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    // Cloud metadata endpoints stay blocked in every configuration, even
    // when private-network hooks are explicitly allowed (trusted scopes).
    // クラウドメタデータエンドポイントは、プライベートネットワーク向けフックが明示的に許可されている
    // 場合（信頼されたスコープ）でも、あらゆる設定でブロックされたままにする。
    if (isMetadataAddress(hostname)) {
      resolve({
        ok: false,
        error: `HTTP hook blocked: ${hostname} is a cloud metadata endpoint`,
      });
      return;
    }

    // If hostname is already an IP literal, validate directly.
    // ホスト名が既に IP リテラルなら直接検証する。
    // 【補足】isBlockedAddress は IP リテラル以外には false を返すので、通常のホスト名はここを素通りする。
    if (!allowPrivateNetworkHosts && isBlockedAddress(hostname)) {
      resolve({
        ok: false,
        error: `HTTP hook blocked: ${hostname} is in a private/link-local range`,
      });
      return;
    }

    // For hostnames, resolve DNS and validate all returned IPs. This runs
    // even when private ranges are allowed, so that a hostname resolving
    // to a metadata endpoint is still caught.
    //
    // 日本語
    // ホスト名の場合は DNS を解決し、返されたすべての IP を検証する。これはプライベート範囲が
    // 許可されている場合でも実行されるので、メタデータエンドポイントに解決されるホスト名は依然として捕捉される。
    dnsLookup(hostname, { all: true }, (err, addresses) => {
      if (err) {
        // DNS resolution failure — let the fetch call handle it.
        // DNS 解決の失敗 — fetch 呼び出し側に処理を任せる。
        // 【補足】ここで ok:true を返しても、fetch 側でも名前解決に失敗して接続エラーになる想定。
        resolve({ ok: true });
        return;
      }

      for (const addr of addresses) {
        if (isMetadataAddress(addr.address)) {
          resolve({
            ok: false,
            error: `HTTP hook blocked: ${hostname} resolves to ${addr.address} (cloud metadata endpoint)`,
          });
          return;
        }
        if (!allowPrivateNetworkHosts && isBlockedAddress(addr.address)) {
          resolve({
            ok: false,
            error: `HTTP hook blocked: ${hostname} resolves to ${addr.address} (private/link-local). Loopback (127.0.0.1, ::1) is allowed.`,
          });
          return;
        }
      }

      resolve({ ok: true });
    });
  });
}

/**
 * HTTP Hook Runner - executes HTTP hooks by sending POST requests
 * （HTTP フックランナー — POST リクエストを送って HTTP フックを実行する）
 */
export class HttpHookRunner {
  private urlValidator: UrlValidator;
  private readonly allowPrivateNetworkHosts: boolean;
  private readonly executedOnceHooks: Set<string> = new Set();
  // 【補足】executedOnceHooks は `once: true` のフックが実行済みかを記録する集合
  // （キーは "URL:イベント名"）。インスタンスの寿命（= HookRunner の寿命）の間だけ保持される。

  constructor(
    allowedUrls?: string[],
    allowPrivateNetworkHosts: boolean = false,
  ) {
    this.allowPrivateNetworkHosts = allowPrivateNetworkHosts;
    this.urlValidator = new UrlValidator(allowedUrls, allowPrivateNetworkHosts);
  }

  /**
   * Execute an HTTP hook
   * @param hookConfig HTTP hook configuration
   * @param eventName Event name
   * @param input Hook input
   * @param signal Optional AbortSignal to cancel hook execution
   *
   * 日本語
   * HTTP フックを実行する。
   * 引数: hookConfig = HTTP フック設定、eventName = イベント名、input = フック入力、
   * signal = フック実行をキャンセルするための任意の中断シグナル（AbortSignal）。
   * 【補足】trackRequest / requestSignal は JSDoc に無い追加引数で、packages/cli/src/serve/
   * managed-hook-runtime.ts（管理対象フック）向け。trackRequest が true のとき、リクエストが
   * 「未送信 / 送信したが結果不明 / 応答受信済み」のどの段階まで進んだかを結果の
   * httpRequestState に載せる（中断時に副作用が起きたかを呼び出し側が判断するため）。
   * requestSignal が渡されると、fetch 自体の中断には signal ではなくこちらが使われる。
   */
  async execute(
    hookConfig: HttpHookConfig,
    eventName: HookEventName,
    input: HookInput,
    signal?: AbortSignal,
    trackRequest = false,
    requestSignal?: AbortSignal,
  ): Promise<HookExecutionResult> {
    // 【補足】`HookExecutionResult['httpRequestState']` はインデックスアクセス型（プロパティの型を
    // 取り出す）、NonNullable はそこから undefined/null を除く型ユーティリティ。
    let requestState: NonNullable<HookExecutionResult['httpRequestState']> =
      'not_started';
    const result = await this.executeRequest(
      hookConfig,
      eventName,
      input,
      signal,
      trackRequest
        ? (state) => {
            requestState = state;
          }
        : undefined,
      requestSignal,
    );
    return trackRequest
      ? { ...result, httpRequestState: requestState }
      : result;
  }

  // 【補足】HTTP フック実行の本体。処理順序:
  //   1. 既に中断済みなら即 cancelled を返す
  //   2. once フックの重複実行を防ぐ
  //   3. URL の環境変数展開 → URL 検証 → DNS レベルの SSRF 検証
  //   4. ヘッダー展開・本文（入力 JSON + hook_event_name）作成・タイムアウト付きシグナル合成
  //   5. fetch で POST し、ステータスに応じて結果を作る
  //   6. 中断/タイムアウト/接続失敗はいずれも非ブロッキングエラーとして返す
  private async executeRequest(
    hookConfig: HttpHookConfig,
    eventName: HookEventName,
    input: HookInput,
    signal?: AbortSignal,
    onRequestState?: (
      state: NonNullable<HookExecutionResult['httpRequestState']>,
    ) => void,
    requestSignal?: AbortSignal,
  ): Promise<HookExecutionResult> {
    const startTime = Date.now();
    const hookId = hookConfig.name || hookConfig.url;

    // Check if already aborted
    // 既に中断されているか確認する
    if (signal?.aborted) {
      return {
        hookConfig,
        eventName,
        success: false,
        outcome: 'cancelled',
        error: new Error(`HTTP hook execution cancelled (aborted): ${hookId}`),
        duration: 0,
      };
    }

    // Check once flag
    // once フラグを確認する
    // 【補足】実行前に集合へ登録するため、初回実行が失敗しても 2 回目以降はスキップされる。
    if (hookConfig.once) {
      const onceKey = `${hookConfig.url}:${eventName}`;
      if (this.executedOnceHooks.has(onceKey)) {
        debugLogger.debug(
          `Skipping once hook ${hookId} - already executed for ${eventName}`,
        );
        return {
          hookConfig,
          eventName,
          success: true,
          outcome: 'success',
          duration: 0,
          output: { continue: true },
        };
      }
      this.executedOnceHooks.add(onceKey);
    }

    try {
      // Interpolate URL with allowed env vars
      // 許可された環境変数で URL 内の参照を展開する
      // 【補足】allowedEnvVars に列挙された変数だけを展開する（任意の環境変数の値が外部へ漏れないようにするため）。
      const url = interpolateUrl(
        hookConfig.url,
        hookConfig.allowedEnvVars || [],
      );

      // Validate URL format and whitelist (URL-level check)
      // URL の形式と許可リストを検証する（URL レベルのチェック）
      const validation = this.urlValidator.validate(url);
      if (!validation.allowed) {
        return {
          hookConfig,
          eventName,
          success: false,
          outcome: 'non_blocking_error',
          error: new Error(`URL validation failed: ${validation.reason}`),
          duration: Date.now() - startTime,
        };
      }

      // DNS-level SSRF protection: validate resolved IPs
      // It checks that the hostname resolves to non-private IPs.
      // DNS レベルの SSRF 対策: 解決された IP を検証する。
      // ホスト名がプライベートでない IP に解決されることを確認する。
      const parsed = new URL(url);
      const hostValidation = await validateResolvedHost(
        parsed.hostname,
        this.allowPrivateNetworkHosts,
      );
      if (!hostValidation.ok) {
        return {
          hookConfig,
          eventName,
          success: false,
          outcome: 'non_blocking_error',
          error: new Error(hostValidation.error),
          duration: Date.now() - startTime,
        };
      }

      // Interpolate headers with allowed env vars
      // 許可された環境変数でヘッダー内の参照を展開する（例: Authorization に API キーを埋め込む）
      const headers = hookConfig.headers
        ? interpolateHeaders(
            hookConfig.headers,
            hookConfig.allowedEnvVars || [],
          )
        : {};

      // Prepare request body
      // リクエスト本文を用意する
      const body = JSON.stringify({
        ...input,
        hook_event_name: eventName,
      });

      // Managed requests keep their response channel until timeout or shutdown.
      // 管理対象のリクエストは、タイムアウトかシャットダウンまでレスポンスの経路を保持する。
      // 【補足】そのため requestSignal があれば通常の signal ではなくそれを fetch の中断に使う。
      // timeout は秒指定なのでミリ秒に変換する。combineAbortSignals は複数のシグナルと
      // タイムアウトを 1 つの AbortSignal にまとめ、cleanup() でタイマー等を解放する。
      const timeout = hookConfig.timeout
        ? hookConfig.timeout * 1000
        : DEFAULT_HTTP_HOOK_TIMEOUT_SECONDS * 1000;
      const { signal: combinedSignal, cleanup } = combineAbortSignals(
        [requestSignal ?? signal],
        { timeoutMs: timeout },
      );

      try {
        debugLogger.debug(`Executing HTTP hook: ${hookId} -> ${url}`);

        signal?.throwIfAborted();
        combinedSignal.throwIfAborted();
        onRequestState?.('outcome_unknown');
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...headers,
          },
          body,
          signal: combinedSignal,
          // Never follow redirects: the whitelist and DNS-level SSRF checks
          // above validated only this URL, and a 30x would re-send the hook
          // payload to an unvalidated target. A 3xx response falls into the
          // non-2xx branch below (non-blocking error).
          //
          // 日本語
          // リダイレクトには決して追従しない: 上の許可リストと DNS レベルの SSRF チェックは
          // この URL しか検証しておらず、30x に従うとフックのペイロードを未検証の宛先へ再送してしまう。
          // 3xx レスポンスは下の非 2xx 分岐（非ブロッキングエラー）に入る。
          redirect: 'manual',
        });
        // Per Qwen Code spec: Non-2xx status is a non-blocking error
        // Execution continues, but we log a warning
        // Qwen Code の仕様: 2xx 以外のステータスは非ブロッキングエラー。
        // 実行は継続するが、警告をログに残す。
        if (!response.ok) {
          onRequestState?.('response_received');
          debugLogger.warn(
            `HTTP hook ${hookId} returned non-2xx status ${response.status} (non-blocking)`,
          );
          // `success` stays true so the aggregate treats this as non-blocking;
          // `outcome` and `error` report what actually happened.
          // `success` は true のままにして、集約処理がこれを非ブロッキングとして扱うようにする。
          // 実際に何が起きたかは `outcome` と `error` で報告する。
          return {
            hookConfig,
            eventName,
            success: true,
            outcome: 'non_blocking_error',
            error: new Error(`HTTP hook returned ${response.status}`),
            output: { continue: true },
            duration: Date.now() - startTime,
          };
        }

        // Parse response
        // レスポンスを解析する
        const output = await this.parseResponse(
          response,
          eventName,
          onRequestState && (() => onRequestState('response_received')),
        );
        const duration = Date.now() - startTime;

        debugLogger.debug(
          `HTTP hook ${hookId} completed successfully in ${duration}ms`,
        );

        // `success` stays true even for a deny: callers only read the output
        // of a successful hook, so false here would let the call through.
        // 拒否（deny）の場合でも `success` は true のままにする: 呼び出し側は成功したフックの
        // 出力しか読まないので、ここで false にすると（拒否が無視され）呼び出しが通ってしまう。
        // 【補足】isBlockingHookOutput() でブロック判定（decision: block / deny 等）なら outcome を 'blocking' にする。
        return {
          hookConfig,
          eventName,
          success: true,
          outcome: isBlockingHookOutput(eventName, output)
            ? 'blocking'
            : 'success',
          output,
          duration,
        };
      } catch (fetchError) {
        const duration = Date.now() - startTime;

        if (
          fetchError instanceof Error &&
          (fetchError.name === 'AbortError' || combinedSignal.aborted)
        ) {
          // Timeout or abort is a non-blocking error per Qwen Code spec.
          // Qwen Code の仕様により、タイムアウトや中断は非ブロッキングエラーである。
          // 【補足】cancelled（外部からの中断）か timeout（時間切れ）かを区別する。呼び出し元の
          // シグナルが中断済みならキャンセル、そうでなく合成シグナルだけが中断していればタイムアウト。
          const cancelled =
            (requestSignal ?? signal)?.aborted === true ||
            (signal?.aborted === true && !combinedSignal.aborted);
          debugLogger.warn(
            `HTTP hook ${hookId} ${cancelled ? 'was aborted' : `timed out after ${timeout}ms`} (non-blocking)`,
          );
          return {
            hookConfig,
            eventName,
            success: true,
            outcome: cancelled ? 'cancelled' : 'timeout',
            error: cancelled
              ? new HookAbortError('HTTP hook execution aborted')
              : new HookTimeoutError(`HTTP hook timed out after ${timeout}ms`),
            output: { continue: true },
            duration,
          };
        }

        // Connection failure is a non-blocking error per Qwen Code spec
        // Qwen Code の仕様により、接続失敗は非ブロッキングエラーである
        debugLogger.warn(
          `HTTP hook ${hookId} connection failed (non-blocking): ${fetchError instanceof Error ? fetchError.message : String(fetchError)}`,
        );
        return {
          hookConfig,
          eventName,
          success: true,
          outcome: 'non_blocking_error',
          error:
            fetchError instanceof Error
              ? fetchError
              : new Error(String(fetchError)),
          output: { continue: true },
          duration,
        };
      } finally {
        cleanup();
      }
    } catch (error) {
      // 【補足】外側の catch は URL 展開・解析（new URL の例外）など fetch 前の失敗を受ける。
      // この場合は success: false となる。
      const duration = Date.now() - startTime;
      const errorMessage =
        error instanceof Error ? error.message : String(error);

      debugLogger.warn(`HTTP hook ${hookId} failed: ${errorMessage}`);

      return {
        hookConfig,
        eventName,
        success: false,
        outcome: 'non_blocking_error',
        error: error instanceof Error ? error : new Error(errorMessage),
        duration,
      };
    }
  }

  /**
   * Parse HTTP response into HookOutput
   * （HTTP レスポンスを HookOutput に変換する）
   * 【補足】Content-Type が JSON なら構造化出力として正規化、テキストなら systemMessage として扱い、
   * 空なら `{ continue: true }` を返す。不正な JSON も処理を止めず空出力扱いにする。
   */
  private async parseResponse(
    response: Response,
    eventName: HookEventName,
    onBodyReceived?: () => void,
  ): Promise<HookOutput> {
    const contentType = response.headers.get('content-type') || '';
    // Managed receipts require the body, not just headers. Keep transport
    // failures outside the native malformed-JSON fallback.
    // 管理対象の受領確認（receipt）にはヘッダーだけでなく本文が必要。本文受信中の通信失敗は、
    // 下にある不正 JSON 用のフォールバックの外側（例外として上位へ伝播）で扱う。
    // 【補足】onBodyReceived がある（追跡モード）ときは先に本文全体を読み切り、そこで
    // 'response_received' 状態を記録する。
    const body = onBodyReceived ? await response.text() : undefined;
    onBodyReceived?.();

    // Try to parse as JSON
    // JSON として解析を試みる
    if (contentType.includes('application/json')) {
      try {
        const json =
          body === undefined ? await response.json() : JSON.parse(body);
        return this.normalizeOutput(json, eventName);
      } catch {
        debugLogger.warn('Failed to parse JSON response, using empty output');
        return { continue: true };
      }
    }

    // For plain text responses, add as context (truncated if needed)
    // プレーンテキストのレスポンスはコンテキストとして追加する（必要なら切り詰める）
    const text = body ?? (await response.text());
    if (text.trim()) {
      return {
        continue: true,
        systemMessage: this.truncateOutput(text.trim()),
      };
    }

    // For empty responses, return success with continue
    // 空のレスポンスなら、continue 付きの成功を返す
    return { continue: true };
  }

  /**
   * Truncate output to MAX_OUTPUT_LENGTH characters
   * Per Qwen Code spec: output is capped at 10,000 characters
   *
   * 日本語
   * 出力を MAX_OUTPUT_LENGTH 文字に切り詰める。
   * Qwen Code の仕様: 出力の上限は 10,000 文字。
   * 【補足】切り詰めた場合は末尾に省略した文字数を付記する。
   */
  private truncateOutput(output: string): string {
    if (output.length <= MAX_OUTPUT_LENGTH) {
      return output;
    }
    const truncated = output.substring(0, MAX_OUTPUT_LENGTH);
    debugLogger.debug(
      `Output truncated from ${output.length} to ${MAX_OUTPUT_LENGTH} characters`,
    );
    return `${truncated}\n... [truncated, ${output.length - MAX_OUTPUT_LENGTH} more characters]`;
  }

  /**
   * Normalize response JSON into HookOutput format
   * （レスポンス JSON を HookOutput 形式に正規化する）
   * 【補足】既知のフィールドだけを型チェックした上で取り込む（ホワイトリスト方式）。
   * 外部サーバーからの任意 JSON をそのまま信用しないため。テキスト系フィールドは長さ制限をかける。
   * `json['continue']` のようなブラケット記法は、インデックスシグネチャ型（Record）へのアクセスで
   * ESLint/TS 設定上求められる書き方。
   */
  private normalizeOutput(
    json: Record<string, unknown>,
    eventName: HookEventName,
  ): HookOutput {
    const output: HookOutput = {};

    // Map standard fields
    // 標準フィールドを対応付ける
    if ('continue' in json && typeof json['continue'] === 'boolean') {
      output.continue = json['continue'];
    }
    if ('stopReason' in json && typeof json['stopReason'] === 'string') {
      output.stopReason = this.truncateOutput(json['stopReason']);
    }
    if (
      'suppressOutput' in json &&
      typeof json['suppressOutput'] === 'boolean'
    ) {
      output.suppressOutput = json['suppressOutput'];
    }
    if ('systemMessage' in json && typeof json['systemMessage'] === 'string') {
      // Apply output length limit per Qwen Code spec
      // Qwen Code の仕様に従い出力長の制限を適用する
      output.systemMessage = this.truncateOutput(json['systemMessage']);
    }
    if ('decision' in json && typeof json['decision'] === 'string') {
      output.decision = json['decision'] as HookOutput['decision'];
    }
    if ('reason' in json && typeof json['reason'] === 'string') {
      output.reason = this.truncateOutput(json['reason']);
    }

    // Handle hookSpecificOutput
    // hookSpecificOutput（イベント固有の出力。例: PreToolUse の permissionDecision）を処理する
    if (
      'hookSpecificOutput' in json &&
      typeof json['hookSpecificOutput'] === 'object' &&
      json['hookSpecificOutput'] !== null
    ) {
      const hookOutput = json['hookSpecificOutput'] as Record<string, unknown>;
      // Truncate additionalContext if present
      // additionalContext があれば切り詰める
      if (
        'additionalContext' in hookOutput &&
        typeof hookOutput['additionalContext'] === 'string'
      ) {
        hookOutput['additionalContext'] = this.truncateOutput(
          hookOutput['additionalContext'],
        );
      }
      output.hookSpecificOutput = hookOutput;
      // Ensure hookEventName is set
      // hookEventName が設定されていることを保証する
      if (!('hookEventName' in output.hookSpecificOutput)) {
        output.hookSpecificOutput['hookEventName'] = eventName;
      }
    }

    return output;
  }

  /**
   * Reset once hooks tracking (useful for testing)
   * （once フックの実行記録をリセットする。テストで便利）
   */
  resetOnceHooks(): void {
    this.executedOnceHooks.clear();
  }

  /**
   * Update allowed URLs
   * （許可 URL を更新する）
   */
  updateAllowedUrls(allowedUrls: string[]): void {
    // Create new validator with updated patterns
    // 更新後のパターンで新しいバリデーターを作成する
    this.urlValidator = new UrlValidator(
      allowedUrls,
      this.allowPrivateNetworkHosts,
    );
  }
}
