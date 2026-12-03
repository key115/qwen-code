/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Session-level authorization contract for MCP servers whose credentials are
// brokered by a host service. The product implementation (e.g. a gateway
// coordinator) is injected; the session manager and auth pseudo-tool only see
// these generic shapes.
//
// 日本語
// 資格情報（credentials）をホストサービスが仲介（broker）する MCP サーバー向けの、
// セッション単位の認可契約（インターフェース群）。製品ごとの実装（例: ゲートウェイの
// コーディネーター）は外から注入され、セッションマネージャーや認証用の疑似ツール
// （auth pseudo-tool）はここで定義する汎用の型だけを見る。
//
// 【補足】このファイルの役割:
// - 「ユーザーにブラウザで URL を開いてもらい、ホスト側で認可が終わるのを待ってから
//   MCP サーバーへ再接続する」という流れで使う型・エラー・ヘルパーをまとめている。
// - 主な利用元: sessionMcpManager/sessionMcpManager.ts（prepare/reconnect の流れを管理）、
//   cli/src/ui/components/mcpAuthSession.ts（requestMcpAuthorizationConsent を UI で使用）、
//   authError.ts（McpAuthorizationRequiredError を入れ子から探す）。
// - Java で言えば「SPI（Service Provider Interface）の定義ファイル」に相当する。

import type { MCPServerConfig } from './mcpServerConfig.js';
import { getConsentForOauth } from '../utils/authConsent.js';
import { raceWithAbortSignal } from '../utils/abort-race.js';

// 【補足】認可のために UI がとるべきアクション。現状は「URL をブラウザで開く」（'open_url'）のみ。
// `readonly type: 'open_url'` は文字列リテラル型で、この値以外を入れるとコンパイルエラーになる。
// authorizationRequestId は認可リクエストの識別子、expiresAtMs は有効期限（エポックミリ秒）。
export interface McpAuthorizationAction {
  readonly type: 'open_url';
  readonly serverId: string;
  readonly connectionId: string;
  readonly authorizationRequestId: string;
  readonly url: URL;
  readonly expiresAtMs: number;
}

// 【補足】ホスト側に問い合わせた認可の進捗状態。`|` で並べたユニオン型は、Java の enum に近い
// 「この文字列のどれか」という型を表す。
export type McpAuthorizationStatusName =
  | 'pending'
  | 'succeeded'
  | 'failed'
  | 'expired';

export interface McpAuthorizationStatus {
  readonly status: McpAuthorizationStatusName;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly expiresAtMs?: number;
}

// 【補足】認可が失敗した理由の分類。UI のメッセージ出し分けや再試行可否の判断に使われる。
// 例: provider_denied=提供元が拒否、request_expired=認可リクエストの期限切れ、
// browser_open_failed=ブラウザ起動失敗、reconnect_failed=認可後の再接続に失敗。
export type McpAuthorizationFailureKind =
  | 'provider_denied'
  | 'provider_unavailable'
  | 'authorization_failed'
  | 'request_expired'
  | 'connection_revoked'
  | 'browser_open_failed'
  | 'protocol_error'
  | 'reconnect_failed'
  | 'unknown';

// 【補足】失敗の分類と、ユーザーに見せてよいメッセージ（userMessage）の組。
export interface McpAuthorizationFailure {
  readonly kind: McpAuthorizationFailureKind;
  readonly userMessage: string;
}

/**
 * The connection was rejected because a host-brokered authorization is
 * required. The action is intentionally non-enumerable so generic error
 * logging cannot leak the authorization URL or request identifiers.
 *
 * 日本語
 * ホストが仲介する認可が必要なため、接続が拒否されたことを表すエラー。
 * action プロパティは意図的に列挙不可（non-enumerable）にしてあり、汎用のエラーログ出力が
 * 認可 URL やリクエスト識別子を漏らさないようにしている。
 *
 * 【補足】JSON.stringify() や Object.keys()、多くのロガーは列挙可能なプロパティしか出力しない。
 * `declare readonly action` は「型としては存在する」と宣言するだけでフィールド初期化コードを
 * 生成しない書き方で、実体はコンストラクター内の Object.defineProperty() で定義している。
 * 呼び出し側は error.action と普通に参照できる。
 */
export class McpAuthorizationRequiredError extends Error {
  override readonly name: string = 'McpAuthorizationRequiredError';
  declare readonly action: McpAuthorizationAction;

  constructor(action: McpAuthorizationAction) {
    super('MCP authorization is required.');
    Object.defineProperty(this, 'action', {
      value: action,
      enumerable: false,
      configurable: false,
      writable: false,
    });
  }
}

// 【補足】McpAuthorizationCoordinator.authorize() の最終結果。state ごとに持つフィールドが異なる
// 「判別可能なユニオン型（discriminated union）」で、`if (o.state === 'failed')` と分岐すると
// TypeScript がその枝で o.failure を使えると推論してくれる。
// canRetryAuthorization は「もう一度認可をやり直せるか」（辞退・期限切れなら true、
// ユーザーによるキャンセルなら false）。
export type McpAuthorizationOutcome =
  | { state: 'completed' }
  | { state: 'declined' | 'expired'; canRetryAuthorization: true }
  | { state: 'cancelled'; canRetryAuthorization: false }
  | {
      state: 'failed';
      failure: McpAuthorizationFailure;
      canRetryAuthorization: boolean;
    };

// 【補足】認可の準備結果。'action' なら UI でアクション（URL を開く）が必要、
// 'connected' なら認可済みで既に接続できた、という意味。
export type McpAuthorizationPreparation =
  | { kind: 'action'; action: McpAuthorizationAction }
  | { kind: 'connected' };

// 【補足】認可の準備段階で失敗したことを表すエラー。kind ごとにメッセージが決まる:
// cancelled=準備がキャンセルされた、unsupported=ホスト仲介の認可を使わないサーバー、
// unavailable=サーバーが利用不可または無効、resolve_failed=準備できなかった（明示的に再認証が必要）。
// sessionMcpManager/sessionMcpManager.ts から throw される。
// `readonly kind` のようにコンストラクター引数に修飾子を付けると、同名のフィールドが自動で
// 定義・代入される（TypeScript のパラメータプロパティ）。
export class McpAuthorizationPreparationError extends Error {
  override readonly name: string = 'McpAuthorizationPreparationError';

  constructor(
    readonly kind: 'cancelled' | 'unavailable' | 'unsupported' | 'resolve_failed',
  ) {
    super(
      kind === 'cancelled'
        ? 'MCP authorization preparation was cancelled.'
        : kind === 'unsupported'
          ? 'MCP server does not use host-brokered authorization.'
          : kind === 'unavailable'
            ? 'MCP server is unavailable or disabled.'
            : 'MCP authorization could not be prepared. Retry authentication explicitly.',
    );
  }
}

// 【補足】UI に通知する認可フローの状態。おおよそ次の順で遷移する:
// awaiting_confirmation（ユーザーの確認待ち）→ opening_browser（ブラウザ起動中）
// → polling（ホストに完了を問い合わせ中）→ reconnecting（MCP サーバーへ再接続中）
// → completed。途中で declined / failed / expired / cancelled のいずれかで終わることもある。
export type McpAuthorizationState =
  | 'awaiting_confirmation'
  | 'opening_browser'
  | 'polling'
  | 'reconnecting'
  | 'completed'
  | 'declined'
  | 'failed'
  | 'expired'
  | 'cancelled';

// 【補足】状態変化イベント。McpAuthorizationHost.onStateChanged() に渡され、UI の表示更新に使われる。
export interface McpAuthorizationStateEvent {
  readonly serverNames: string[];
  readonly state: McpAuthorizationState;
  readonly message?: string;
  readonly failureKind?: McpAuthorizationFailureKind;
  readonly canRetryAuthorization?: boolean;
}

// 【補足】認可フロー中に UI（CLI など）側が提供するコールバック群。
// - confirmOpenUrl: ユーザーに「ブラウザで開いてよいか」を確認する（requestMcpAuthorizationConsent が標準実装）
// - openUrl: 実際にブラウザを開く
// - onStateChanged: 状態変化の通知（任意。`?` はオプショナルメソッド）
// AbortSignal はキャンセル用の信号で、Java の Future.cancel() に相当する仕組みを外から渡す。
export interface McpAuthorizationHost {
  confirmOpenUrl(
    serverName: string,
    action: McpAuthorizationAction,
    signal: AbortSignal,
  ): Promise<'accepted' | 'declined'>;
  openUrl(url: URL, signal: AbortSignal): Promise<void>;
  onStateChanged?(event: McpAuthorizationStateEvent): void;
}

/** Display data the host UI needs for a server this coordinator handles. （このコーディネーターが扱うサーバーについて、ホスト UI が表示に必要とするデータ） */
export interface McpServerPresentation {
  /** Label for how the server is reached, shown in connection summaries. （サーバーへの到達方法を示すラベル。接続の概要表示に使う） */
  readonly connectionLabel: string;
  /** Extra config rows for the server detail view. （サーバー詳細画面に表示する追加の設定行） */
  readonly detailFields?: ReadonlyArray<{
    readonly label: string;
    readonly value: string;
  }>;
}

/**
 * Host-injected coordinator for servers that need a brokered authorization.
 * The session manager owns the prepare/reconnect flow; the coordinator owns
 * the product-specific status polling and state machine.
 *
 * 日本語
 * 仲介型の認可が必要なサーバー向けに、ホストから注入されるコーディネーター。
 * 「準備 → 再接続」の流れはセッションマネージャーが持ち、製品固有の状態ポーリングと
 * ステートマシンはコーディネーターが持つ。
 *
 * 【補足】sessionMcpManager/types.ts の createAuthorizationCoordinator() で生成され、
 * sessionMcpManager.ts が保持する。主なメソッド:
 * - canHandle: この設定のサーバーを担当するか
 * - getAction / getState: サーバーごとの現在のアクション・状態
 * - authorize: 確認 → ブラウザ起動 → ポーリングまでを実行し、結果を返す
 * - registerAction: 接続失敗時に得たアクションを登録し、成功時のコールバック（再接続など）を紐付ける
 * - cancelServer / cancelAll: 進行中の認可を中止する
 */
export interface McpAuthorizationCoordinator {
  canHandle(config: MCPServerConfig): boolean;
  getAction(serverName: string): McpAuthorizationAction | undefined;
  getState(serverName: string): McpAuthorizationState | undefined;
  authorize(
    serverName: string,
    host: McpAuthorizationHost,
  ): Promise<McpAuthorizationOutcome>;
  registerAction(
    serverName: string,
    action: McpAuthorizationAction,
    onSucceeded: () => Promise<void> | void,
  ): void;
  cancelServer(serverName: string): void;
  cancelAll(): void;
  /** Static config validation for a server this coordinator handles; throws when invalid. （担当サーバーの設定を静的に検証する。不正なら例外を投げる） */
  validateServerConfig?(config: MCPServerConfig): void;
  /** How the host UI presents the server; omitted means it is not brokered. （ホスト UI でのサーバーの見せ方。undefined なら仲介型ではないことを意味する） */
  getServerPresentation?(
    config: MCPServerConfig,
  ): McpServerPresentation | undefined;
}

// 【補足】MCP サーバー設定の誤りを表すエラー。configuredAddress（設定されていた接続先）と
// expectedAddress（本来期待される接続先）を持たせて、どこが違うかを UI で示せるようにしている。
export class McpConfigurationError extends Error {
  override readonly name: string = 'McpConfigurationError';

  constructor(
    message: string,
    readonly configuredAddress?: string,
    readonly expectedAddress?: string,
  ) {
    super(message);
  }
}

/** Confirm only the destination origin; never expose action paths or credentials. （確認ダイアログには接続先のオリジンだけを見せる。アクションのパスや資格情報は決して表示しない） */
// 【補足】McpAuthorizationHost['confirmOpenUrl'] は「インターフェースのそのメソッドの型」を取り出す
// インデックスアクセス型。これにより引数・戻り値の型を重複定義せずに済む。
// 処理の流れ:
// 1. 既に中断されていれば signal.throwIfAborted() で即座に例外にする。
// 2. getConsentForOauth() でユーザーに同意を求める。raceWithAbortSignal() で包むことで、
//    同意待ちの最中に中断されたら待たずに抜けられる。
// 3. 同意後にもう一度中断を確認し、'accepted' / 'declined' を返す。
// サーバー名は sanitizeMcpAuthorizationMessage() で制御文字を除去してから表示する
// （設定ファイル由来の文字列で端末表示を壊されないため）。
export const requestMcpAuthorizationConsent: McpAuthorizationHost['confirmOpenUrl'] =
  async (serverName, action, signal) => {
    signal.throwIfAborted();
    const accepted = await raceWithAbortSignal(
      getConsentForOauth(
        `MCP server "${sanitizeMcpAuthorizationMessage(serverName)}" requires authorization.\nYour browser will open this site:\n${action.url.origin}\n`,
        signal,
      ),
      signal,
    );
    signal.throwIfAborted();
    return accepted ? 'accepted' : 'declined';
  };

// 【補足】外部由来の文字列を UI 表示用に無害化する。
// - 文字列でなければ既定文言 'Authorization failed' を返す。
// - 制御文字（U+0000〜U+001F と DEL=U+007F）を空白に置き換える。ANSI エスケープシーケンス等で
//   端末の表示を偽装・破壊されるのを防ぐ。
// - 前後の空白を除き、最大 256 文字に切り詰める。空になったら既定文言。
// Array.from(value) は文字列をコードポイント単位（サロゲートペアを分割しない）で配列にする。
export function sanitizeMcpAuthorizationMessage(value: unknown): string {
  if (typeof value !== 'string') return 'Authorization failed';
  const sanitized = Array.from(value, (character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint <= 0x1f || codePoint === 0x7f ? ' ' : character;
  })
    .join('')
    .trim();
  return sanitized.slice(0, 256) || 'Authorization failed';
}
