/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qwen OAuth / Qwen Subscription（qwen.ai アカウントでの有料サブスクリプション）関連の
// 固定値（エンドポイント URL、OAuth クライアント ID、ダミートークン）と、qwen.ai のチャット画面へ誘導する URL の生成関数を集約する。
// 主な参照元: ./qwenOAuth2.ts（デバイス認可フロー）、./subscription-content-generator.ts（サブスクリプション経由の LLM 呼び出し）、
// packages/core/src/models/modelConfigResolver.ts（認証種別ごとの接続設定の組み立て）、
// packages/cli/src/ui/auth/use-subscription.ts（ログイン UI）。

// 【補足】サブスクリプション用の OpenAI 互換エンドポイント、既定モデル、Web 検索（MCP）のエンドポイント。
export const QWEN_SUBSCRIPTION_BASE_URL =
  'https://api.qwen.ai/compatible-mode/v1';
export const QWEN_SUBSCRIPTION_MODEL = 'qwen3.8-max';
export const QWEN_SUBSCRIPTION_WEB_SEARCH_URL =
  'https://api.qwen.ai/api/v1/mcp/web_search';
// 【補足】設定上の apiKey に入れておくダミー値（プレースホルダー）。SUBSCRIPTION 用と OAUTH 用の 2 つがある。
// 実際のアクセストークンは有効期限があり動的に更新されるため、設定には固定キーを持たせず、
// リクエスト時に ContentGenerator が本物のトークンを使う
// （SUBSCRIPTION 用は ./subscription-content-generator.ts のカスタム fetch、OAUTH 用は ./qwenContentGenerator.ts）。
// packages/core/src/models/modelConfigResolver.ts が ContentGeneratorConfig.apiKey にこれらの値を設定する。
export const QWEN_SUBSCRIPTION_TOKEN_PLACEHOLDER =
  'QWEN_SUBSCRIPTION_DYNAMIC_TOKEN';
export const QWEN_OAUTH_TOKEN_PLACEHOLDER = 'QWEN_OAUTH_DYNAMIC_TOKEN';

// 【補足】Qwen の OAuth 設定を返す。baseUrl は認可サーバー（デバイスコード発行・トークン発行）、
// clientId は CLI を表すクライアント ID、webOrigin はユーザーがブラウザで開く chat.qwen.ai のオリジン。
// 定数ではなく関数にしているのは、【推測】テストでのモックや将来の環境切り替えを容易にするため。
export function getQwenOAuthConfig(): {
  baseUrl: string;
  clientId: string;
  webOrigin: string;
} {
  return {
    baseUrl: 'https://auth.qwen.ai',
    clientId: 'qwen-code-cli',
    webOrigin: 'https://chat.qwen.ai',
  };
}

// 【補足】どのクライアント（CLI / デスクトップ / IDE プラグイン）から課金画面（paywall）に誘導したかを表す。
// 文字列リテラルのユニオン型で、Java の enum に近いが実体はただの文字列。
export type QwenPaywallScene = 'cli' | 'desktop' | 'plugin';

// 【補足】qwen.ai の URL に流入元トラッキング用のクエリ（entry=qwen_code, paywallScene=<scene>）を付与して文字列化する。
// 引数の URL オブジェクトを直接変更する点に注意。
function formatQwenChatUrl(url: URL, scene: QwenPaywallScene): string {
  url.searchParams.set('entry', 'qwen_code');
  url.searchParams.set('paywallScene', scene);
  return url.toString();
}

// 【補足】任意の URL 文字列について、chat.qwen.ai（webOrigin）の URL である場合だけトラッキング用クエリを付ける。
// 不正な URL や他ドメインの URL はそのまま返す（第三者サイトにクエリを付けないため）。
// 呼び出し元: ./qwenOAuth2.ts の認可 URL 表示、packages/cli/src/serve/auth/qwen-device-flow-provider.ts など。
export function withQwenChatTracking(
  rawUrl: string,
  scene: QwenPaywallScene,
): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return rawUrl;
  }
  return url.origin === getQwenOAuthConfig().webOrigin
    ? formatQwenChatUrl(url, scene)
    : rawUrl;
}

// 【補足】サブスクリプションのデバイス認可で、ユーザーがブラウザで開く認可ページの URL を作る
// （`https://chat.qwen.ai/authorize?user_code=...&client=<scene>&entry=...`）。
// 呼び出し元: packages/cli/src/ui/auth/use-subscription.ts、packages/cli/src/serve/routes/subscription-auth.ts。
export function getQwenSubscriptionAuthorizationUrl(
  userCode: string,
  scene: QwenPaywallScene,
): string {
  const url = new URL('/authorize', getQwenOAuthConfig().webOrigin);
  url.searchParams.set('user_code', userCode);
  url.searchParams.set('client', scene);
  return formatQwenChatUrl(url, scene);
}

// 【補足】サブスクリプションのプラン選択（購入）ページの URL を作る。クォータ不足時などの案内で使われる。
export function getQwenSubscriptionPlansUrl(scene: QwenPaywallScene): string {
  const url = new URL('/', getQwenOAuthConfig().webOrigin);
  url.searchParams.set('memberPlan', 'qwen_code');
  return formatQwenChatUrl(url, scene);
}
