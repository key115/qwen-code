/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: device-flow.ts で定義された DeviceFlowProvider
// インターフェースの Qwen OAuth 向け実装（QwenOAuthDeviceFlowProvider）。
// - packages/cli/src/serve/server/device-flow-registry.ts で 'qwen-oauth' として登録される
// - DeviceFlowRegistry が start()/poll() を呼び、成功時は persist() で認証情報を保存する
// - 実際の HTTP 通信は packages/core の QwenOAuth2Client が担当し、このクラスは
//   その結果を RFC 8628 の分類（DeviceFlowPollResult）に変換し、秘密や IdP の生の
//   応答が SSE に漏れないよう「SSE には定型文、stderr には（切り詰め・サニタイズした）詳細」
//   という二系統に振り分ける。

import {
  cacheQwenCredentials,
  generatePKCEPair,
  isDeviceAuthorizationSuccess,
  isDeviceTokenPending,
  isDeviceTokenSuccess,
  QwenOAuth2Client,
  QwenOAuthPollError,
  type DeviceTokenPendingData,
  type IQwenOAuth2Client,
  type QwenCredentials,
} from '@qwen-code/qwen-code-core';
import { withQwenChatTracking } from '@qwen-code/qwen-code-core/qwen/oauth-config.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import {
  brandSecret,
  sanitizeForStderr,
  unsafeRevealSecret,
  UpstreamDeviceFlowError,
  type BrandedSecret,
  type DeviceFlowErrorKind,
  type DeviceFlowPollResult,
  type DeviceFlowProvider,
  type DeviceFlowProviderId,
  type DeviceFlowStartResult,
} from './device-flow.js';

// 【補足】デバイス認可リクエストで要求する OAuth スコープ（ID 情報 + モデル呼び出し権限）。
const QWEN_OAUTH_SCOPE = 'openid profile email model.completion';

/**
 * Maximum length of raw IdP detail written to stderr for operator
 * audit. The raw `err.message` from `QwenOAuth2Client` can embed the
 * full upstream response body, which on a misbehaving reverse proxy /
 * WAF can be megabytes of HTML. Truncate so container log-aggregation
 * pipelines don't lose the useful prefix.
 *
 * 日本語
 * 運用者の監査用に stderr へ書き出す、IdP の生の詳細情報の最大長。
 * `QwenOAuth2Client` の生の `err.message` には上流の応答ボディ全体が含まれることがあり、
 * 挙動のおかしいリバースプロキシや WAF だと数 MB の HTML になりうる。コンテナの
 * ログ集約パイプラインで有用な先頭部分が失われないよう切り詰める。
 */
const STDERR_DETAIL_MAX = 2_048;

// 【補足】STDERR_DETAIL_MAX を超えた部分を切り捨て、何バイト捨てたかを末尾に付ける。
function truncateForStderr(detail: string): string {
  if (detail.length <= STDERR_DETAIL_MAX) return detail;
  const dropped = detail.length - STDERR_DETAIL_MAX;
  return `${detail.slice(0, STDERR_DETAIL_MAX)}…[+${dropped} bytes truncated]`;
}

/**
 * Qwen-OAuth implementation of `DeviceFlowProvider` for `qwen serve`.
 *
 * Uses the lower-level `QwenOAuth2Client` primitives (`requestDeviceAuthorization`
 * / `pollDeviceToken`) directly rather than the high-level
 * `authWithQwenDeviceFlow` because that helper invokes `open(url)` to launch
 * a browser on the daemon host — only the SDK/user side may decide to open
 * a URL.
 *
 * 日本語
 * `qwen serve` 用の、`DeviceFlowProvider` の Qwen-OAuth 実装。
 *
 * 高レベルの `authWithQwenDeviceFlow` ではなく、低レベルの `QwenOAuth2Client` の
 * 基本操作（`requestDeviceAuthorization` / `pollDeviceToken`）を直接使う。
 * あのヘルパーは `open(url)` を呼んでデーモンのホスト上でブラウザを起動してしまうが、
 * URL を開くかどうかを決めてよいのは SDK / ユーザー側だけだから。
 */
export class QwenOAuthDeviceFlowProvider implements DeviceFlowProvider {
  readonly providerId: DeviceFlowProviderId = 'qwen-oauth';
  private readonly client: IQwenOAuth2Client;

  // 【補足】client はテストで偽物を注入するための引数。省略時は本物の QwenOAuth2Client。
  constructor(client?: IQwenOAuth2Client) {
    this.client = client ?? new QwenOAuth2Client();
  }

  // 【補足】デバイス認可を開始する。手順:
  //   1. PKCE（Proof Key for Code Exchange）の verifier/challenge の組を生成
  //   2. IdP に device authorization リクエストを送る（challenge を S256 で送付）
  //   3. 失敗時は詳細を stderr にだけ出し、定型文の UpstreamDeviceFlowError を投げる
  //   4. 成功時は device_code と verifier を BrandedSecret で包んで返す
  // verifier はポーリング時のトークン交換で使うので、レジストリのエントリーに保持される。
  async start(opts: { signal: AbortSignal }): Promise<DeviceFlowStartResult> {
    const { code_verifier, code_challenge } = generatePKCEPair();
    let auth;
    try {
      // Thread `signal` into the IdP fetch so a dispose / cancel
      // during the device-authorization request aborts the in-flight
      // socket immediately.
      // （IdP への fetch に `signal` を渡し、デバイス認可リクエスト中に dispose / cancel
      // されたら実行中のソケットを即座に中断できるようにする）
      auth = await this.client.requestDeviceAuthorization(
        {
          scope: QWEN_OAUTH_SCOPE,
          code_challenge,
          code_challenge_method: 'S256',
        },
        { signal: opts.signal },
      );
    } catch (err: unknown) {
      // Network / parse / non-2xx errors from the Qwen IdP. Wrap so the
      // route layer maps to `502 upstream_error` rather than the generic
      // `500` fall-through in `sendBridgeError`.
      //
      // Use a stable bounded message for the route response; the
      // original err detail goes through stderr audit only.
      //
      // 日本語
      // Qwen IdP からのネットワーク / パース / 2xx 以外のエラー。ラップすることで、
      // ルート層が `sendBridgeError` の汎用 `500` に落ちるのではなく
      // `502 upstream_error` に写像できるようにする。
      //
      // ルートの応答には安定した長さの限られたメッセージを使い、元のエラー詳細は
      // stderr の監査ログにだけ流す。
      const detail = err instanceof Error ? err.message : String(err);
      writeStderrLine(
        `[serve] qwen device-flow start failed (raw): ${truncateForStderr(detail)}`,
      );
      throw new UpstreamDeviceFlowError(
        'Qwen IdP device authorization request failed',
      );
    }
    if (opts.signal.aborted) {
      throw new UpstreamDeviceFlowError('device-flow start aborted');
    }
    if (!isDeviceAuthorizationSuccess(auth)) {
      // Same sanitization as the catch above — well-formed but
      // unsuccessful IdP responses can carry arbitrary
      // `error_description` text. Static message; raw envelope to
      // stderr.
      // （上の catch と同じサニタイズ。形式は正しいが失敗を示す IdP 応答には任意の
      // `error_description` 文字列が入りうる。応答には固定メッセージを使い、生の
      // エンベロープは stderr へ）
      const errorData = auth as { error?: string; error_description?: string };
      writeStderrLine(
        truncateForStderr(
          `[serve] qwen device-flow start error envelope (raw): error=${
            errorData?.error ?? 'unknown'
          } description=${errorData?.error_description ?? '(none)'}`,
        ),
      );
      throw new UpstreamDeviceFlowError(
        'Qwen IdP rejected the device authorization request',
      );
    }
    return {
      deviceCode: brandSecret(auth.device_code),
      pkceVerifier: brandSecret(code_verifier),
      userCode: auth.user_code,
      verificationUri: withQwenChatTracking(auth.verification_uri, 'cli'),
      verificationUriComplete: withQwenChatTracking(
        auth.verification_uri_complete,
        'cli',
      ),
      expiresIn: auth.expires_in,
      // Qwen IdP doesn't return `interval`; registry falls back to the
      // RFC 8628 default (5s) when this is undefined.
      // （Qwen IdP は `interval` を返さない。undefined の場合、レジストリは
      // RFC 8628 の既定値（5 秒）にフォールバックする）
    };
  }

  // 【補足】トークンエンドポイントを 1 回ポーリングし、結果を DeviceFlowPollResult に変換する。
  // DeviceFlowRegistry.runPollTick() からタイマーごとに呼ばれる。
  async poll(
    state: {
      deviceCode: BrandedSecret<string>;
      pkceVerifier?: BrandedSecret<string>;
    },
    opts: { signal: AbortSignal },
  ): Promise<DeviceFlowPollResult> {
    if (!state.pkceVerifier) {
      // Qwen *requires* PKCE; missing verifier is a programmer error.
      // （Qwen は PKCE を「必須」とする。verifier が無いのはプログラムのミス）
      return {
        kind: 'error',
        errorKind: 'invalid_grant',
        hint: 'Qwen device-flow requires a PKCE verifier',
      };
    }
    if (opts.signal.aborted) {
      // Caller already gave up. Returning `pending` is the correct
      // semantic — the registry's post-await guard will see entry.status
      // !== 'pending' and skip emit/audit.
      // （呼び出し側は既に諦めている。`pending` を返すのが正しい意味論で、
      // レジストリの await 後のガードが entry.status !== 'pending' を見て
      // 送出・監査を飛ばす）
      return { kind: 'pending' };
    }
    let response: Awaited<ReturnType<IQwenOAuth2Client['pollDeviceToken']>>;
    try {
      // Pass `signal` through to the IdP fetch so cancel / dispose
      // during a slow upstream response aborts the in-flight socket
      // immediately instead of waiting for the IdP's own timeout.
      // The post-await abort check is still useful: an early cancel
      // can land before fetch even starts, in which case the abort
      // throws synchronously into our catch block below.
      //
      // 日本語
      // `signal` を IdP への fetch まで通し、上流の応答が遅いときに cancel / dispose
      // されたら、IdP 側のタイムアウトを待たず実行中のソケットを即座に中断する。
      // await 後の abort チェックもなお有用: fetch 開始前に早期キャンセルが届くことが
      // あり、その場合 abort は下の catch ブロックへ同期的に例外を投げる。
      // 【補足】秘密を取り出す（unsafeRevealSecret）のは IdP へ送るこの瞬間だけ。
      response = await this.client.pollDeviceToken(
        {
          device_code: unsafeRevealSecret(state.deviceCode),
          code_verifier: unsafeRevealSecret(state.pkceVerifier),
        },
        { signal: opts.signal },
      );
    } catch (err: unknown) {
      // The class throws on non-OAuth error responses (network, malformed
      // upstream payloads) and on RFC 8628 terminal errors that aren't
      // `authorization_pending` or `slow_down`. Map RFC 8628 errors to
      // structured terminal results; everything else is `upstream_error`.
      // Do NOT echo the raw thrown message into `hint` — it can embed
      // the entire IdP responseText which would flow to every SSE
      // subscriber. Use a stable bounded summary; full detail goes
      // through stderr audit only. Branch on `instanceof
      // QwenOAuthPollError` and read the structured `oauthError`
      // field instead of substring-matching the message text.
      //
      // 日本語
      // このクラスは OAuth 形式でないエラー応答（ネットワーク、不正な上流ペイロード）と、
      // `authorization_pending` / `slow_down` 以外の RFC 8628 の終了エラーで例外を投げる。
      // RFC 8628 のエラーは構造化された終了結果に写像し、それ以外はすべて
      // `upstream_error` とする。投げられた生のメッセージを `hint` にそのまま載せては
      // いけない。IdP の responseText 全体が含まれうり、それが全 SSE 購読者に流れて
      // しまう。安定した長さの限られた要約を使い、詳細は stderr の監査にだけ流す。
      // メッセージ文字列の部分一致ではなく、`instanceof QwenOAuthPollError` で分岐して
      // 構造化された `oauthError` フィールドを読む。
      const errorKind: DeviceFlowErrorKind =
        err instanceof QwenOAuthPollError
          ? mapRfc8628OAuthCode(err.oauthError)
          : 'upstream_error';
      // Mirror the `start()` path's stderr audit so on-call can
      // distinguish WAF block from network reset from malformed JSON.
      //
      // Skip ONLY when the registry-owned signal was aborted by
      // `cancel()` / `dispose()` — unexpected `AbortError` from the
      // transport still gets logged. Don't echo raw `err.message`
      // since it may contain WAF-reflected secrets (device_code /
      // PKCE verifier). Sanitize `oauthError` before interpolation
      // to prevent log injection via C0/C1 control sequences.
      //
      // 日本語
      // `start()` 経路と同様に stderr へ監査記録を出し、当番の運用者が WAF による
      // ブロック・ネットワークのリセット・不正な JSON を区別できるようにする。
      //
      // 記録を飛ばすのは、レジストリが所有するシグナルが `cancel()` / `dispose()` で
      // abort された場合「だけ」。トランスポート層からの想定外の `AbortError` は記録する。
      // 生の `err.message` は WAF が反射した秘密（device_code / PKCE verifier）を
      // 含みうるので出さない。C0/C1 制御シーケンスによるログ注入を防ぐため、
      // `oauthError` も埋め込む前にサニタイズする。
      const aborted = opts.signal.aborted;
      if (!aborted) {
        let safeDetail: string;
        if (err instanceof QwenOAuthPollError) {
          // Structured upstream OAuth error envelope — no raw body,
          // but the `oauthError` field IS attacker-controlled, so
          // sanitize C0/C1 controls before interpolating.
          // （構造化された上流の OAuth エラー。生のボディは無いが、`oauthError`
          // フィールドは攻撃者が制御できる値なので、埋め込む前に C0/C1 制御文字を
          // サニタイズする）
          const rawOauthError = err.oauthError ?? '(missing)';
          safeDetail = `oauthError=${sanitizeForStderr(rawOauthError)}`;
        } else if (err instanceof Error) {
          // Non-OAuth (network / parse / unexpected upstream shape /
          // unexpected AbortError). The constructor name + length is
          // enough for triage; the raw message MAY contain WAF-echoed
          // request body fields.
          // `Error.name` is freely assignable — sanitize it the
          // same way we sanitize `oauthError` to prevent log
          // injection.
          //
          // 日本語
          // OAuth 以外のエラー（ネットワーク / パース / 想定外の上流の形 / 想定外の
          // AbortError）。切り分けにはコンストラクタ名と長さで十分で、生のメッセージは
          // WAF がエコーしたリクエストボディのフィールドを含むかもしれない。
          // `Error.name` は自由に代入できるので、`oauthError` と同じくサニタイズして
          // ログ注入を防ぐ。
          safeDetail = `${sanitizeForStderr(err.name)} (message ${err.message.length} bytes; raw suppressed to avoid echoing device_code/PKCE)`;
        } else {
          safeDetail = `<non-Error throw: ${typeof err}>`;
        }
        writeStderrLine(
          `[serve] qwen device-flow poll failed (errorKind=${errorKind}): ${truncateForStderr(safeDetail)}`,
        );
      }
      return {
        kind: 'error',
        errorKind,
        hint:
          errorKind === 'upstream_error'
            ? 'unexpected response from identity provider'
            : `Qwen IdP returned ${errorKind}`,
      };
    }
    // 【補足】トークン取得成功: IdP の応答（expires_in は秒）を QwenCredentials 形式
    // （expiry_date はエポックミリ秒）に変換し、保存処理は persist() クロージャに遅延させる。
    // 実際の保存はレジストリが persistInFlight 管理下で persist() を呼んだときに行われる。
    if (isDeviceTokenSuccess(response)) {
      const tokenData = response;
      const credentials: QwenCredentials = {
        access_token: tokenData.access_token!,
        refresh_token: tokenData.refresh_token ?? undefined,
        token_type: tokenData.token_type,
        resource_url: tokenData.resource_url,
        expiry_date: tokenData.expires_in
          ? Date.now() + tokenData.expires_in * 1000
          : undefined,
      };
      const expiresAt = credentials.expiry_date;
      const client = this.client;
      return {
        kind: 'success',
        // `persist({signal})`
        // is now threaded end-to-end. The registry passes its
        // per-entry `cancelController.signal`; we forward it to
        // `cacheQwenCredentials({signal})` which forwards to
        // `fs.writeFile(..., {signal})`. A wedged disk write aborts
        // immediately when `cancel()` / `dispose()` / the
        // 30s `DEVICE_FLOW_PERSIST_TIMEOUT_MS` fires, instead of
        // hanging until the OS-level timeout.
        //
        // 日本語
        // `persist({signal})` のシグナルは端から端まで通されている。レジストリは
        // エントリーごとの `cancelController.signal` を渡し、ここでそれを
        // `cacheQwenCredentials({signal})` に転送し、さらに `fs.writeFile(..., {signal})`
        // へと転送される。ディスク書き込みが固まっても、`cancel()` / `dispose()` /
        // 30 秒の `DEVICE_FLOW_PERSIST_TIMEOUT_MS` が発火した時点で即座に中断され、
        // OS レベルのタイムアウトまで待ち続けることはない。
        async persist(persistOpts: { signal: AbortSignal }) {
          // Order matters: write to disk FIRST. If `cacheQwenCredentials`
          // throws (EACCES, EROFS, ENOSPC) we MUST NOT update the
          // in-process client — otherwise the daemon enters a zombie
          // state where this session "remembers" the token but a
          // restart loses it.
          //
          // 日本語
          // 順序が重要: 「先に」ディスクへ書く。`cacheQwenCredentials` が例外を投げた
          // 場合（EACCES, EROFS, ENOSPC）、プロセス内のクライアントを更新してはならない。
          // さもないと、このセッションはトークンを「覚えている」のに再起動すると失われる、
          // というゾンビ状態にデーモンが陥る。
          await cacheQwenCredentials(credentials, {
            signal: persistOpts.signal,
          });
          try {
            client.setCredentials(credentials);
          } catch {
            // ignore — disk file is the durable record; in-process
            // refresh happens on next SharedTokenManager mtime poll
            // （無視する。永続的な記録はディスク上のファイルであり、プロセス内の
            // 情報は SharedTokenManager が次にファイルの mtime を確認したときに更新される）
          }
          // The Qwen IdP token response doesn't carry an
          // `accountAlias`, so return only `{expiresAt}`. A future
          // provider whose token response carries an alias can
          // populate it; the type stays optional.
          // （Qwen IdP のトークン応答には `accountAlias` が無いので `{expiresAt}` だけを
          // 返す。将来、別名を返すプロバイダーはそれを埋めればよく、型は省略可能のまま）
          return { expiresAt };
        },
        // `unpersist` was removed in favor of honoring the IdP's
        // already-completed approval over a microsecond cancel/dispose
        // race.
        // （`unpersist` は削除された。マイクロ秒単位の cancel/dispose との競合よりも、
        // IdP で既に完了した承認を尊重する方針にしたため）
      };
    }
    // 【補足】まだ承認待ち。IdP が slow_down を示していればレジストリが間隔を広げる。
    if (isDeviceTokenPending(response)) {
      const pending = response as DeviceTokenPendingData;
      return pending.slowDown ? { kind: 'slow_down' } : { kind: 'pending' };
    }
    // This fall-through is reached only if a future refactor changes
    // the `pollDeviceToken` contract. Map defensively to
    // `upstream_error` with a bounded hint (never forward the raw IdP
    // response body to SDK clients).
    // （このフォールスルーに到達するのは、将来のリファクタリングで `pollDeviceToken`
    // の契約が変わった場合だけ。防御的に、長さの限られた hint 付きの `upstream_error` に
    // 写像する（IdP の生の応答ボディを SDK クライアントに転送することは決してしない））
    return {
      kind: 'error',
      errorKind: 'upstream_error',
      hint: 'unexpected response from identity provider',
    };
  }
}

/**
 * Map a structured RFC 8628 OAuth error code (from
 * `QwenOAuthPollError.oauthError`) to the registry's
 * `DeviceFlowErrorKind` taxonomy. Unknown / missing codes fall
 * through to `upstream_error`.
 *
 * 日本語
 * 構造化された RFC 8628 の OAuth エラーコード（`QwenOAuthPollError.oauthError` 由来）を、
 * レジストリの `DeviceFlowErrorKind` 分類に写像する。未知のコードや欠落した
 * コードは `upstream_error` になる。
 */
function mapRfc8628OAuthCode(code: string | undefined): DeviceFlowErrorKind {
  switch (code) {
    case 'expired_token':
      return 'expired_token';
    case 'access_denied':
      return 'access_denied';
    case 'invalid_grant':
      return 'invalid_grant';
    default:
      return 'upstream_error';
  }
}
