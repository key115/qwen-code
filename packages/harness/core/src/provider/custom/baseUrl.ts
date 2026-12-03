/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Normalize a custom-provider base URL. Invalid values return undefined so the
 * settings parser and the connect wizard share one definition of a valid URL.
 *
 * 日本語
 * カスタムプロバイダー（ユーザーが設定で追加する第三者 LLM サービス）のベース URL を正規化する。
 * 不正な値は undefined を返す。こうすることで設定パーサーと接続ウィザードが「有効な URL」の定義を 1 つに共有できる。
 *
 * 【補足】このファイルの役割: 上記関数 1 つだけを持つ。呼び出し元は provider/custom/parser.ts（設定読み込み）と
 * provider/presets/install.ts（プリセット導入時の重複判定など）。
 * 判定と変換の内容:
 * 1. 前後の空白を除き、空なら undefined
 * 2. http: / https: 以外のスキームは拒否
 * 3. URL に認証情報（user:pass@）・クエリ（?）・フラグメント（#）が含まれていれば拒否
 *    （API キーが URL に紛れ込む事故や、後でパスを連結したときの崩れを防ぐ）
 * 4. 末尾のスラッシュを取り除く。例: `https://api.example.com/v1/` → `https://api.example.com/v1`
 * new URL() が解析に失敗した場合も例外を握りつぶして undefined を返す。
 */
export function normalizeCustomProviderBaseUrl(
  value: string | undefined,
): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    if (url.username || url.password || url.search || url.hash)
      return undefined;
    url.pathname = url.pathname.replace(/\/+$/, '');
    return url.toString().replace(/\/$/, '');
  } catch {
    return undefined;
  }
}
