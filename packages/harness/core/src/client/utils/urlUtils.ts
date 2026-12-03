/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: パス付きの origin（baseUrl）と相対パスを、重複区間をつぶして結合する joinOriginPath()。
// 呼び出し元: request/customRequest.ts の setOrigin()（EndpointValve が解決した baseUrl を相対パスに付ける）。
// 例:
//   joinOriginPath('https://h/v1', '/chat/completions')    → 'https://h/v1/chat/completions'
//   joinOriginPath('https://h/v1', '/v1/messages')         → 'https://h/v1/messages'（"v1" の重複を除去）
//   joinOriginPath('https://h/v1/messages', '/v1/messages') → 'https://h/v1/messages'（origin が全体で終わる）
// 手順: base 末尾のスラッシュを除去 → 相対パスをセグメントに分割 → 長い方から「base の末尾 == パス先頭 overlap 個」を探し、
// 見つかれば重なった分を除いて連結 → クエリ（? 以降）があれば付け直す。
export function joinOriginPath(origin: string, path: string): string {
  const url = new URL(origin);
  const base = url.pathname.replace(/\/+$/, '');
  const [pathname, query] = path.split('?', 2);
  const segments = pathname.split('/').filter((segment) => segment !== '');
  let joined = `${base}/${segments.join('/')}`;
  for (let overlap = segments.length; overlap > 0; overlap--) {
    if (base.endsWith(`/${segments.slice(0, overlap).join('/')}`)) {
      const rest = segments.slice(overlap).join('/');
      joined = rest === '' ? base : `${base}/${rest}`;
      break;
    }
  }
  url.pathname = joined;
  if (query !== undefined) url.search = query;
  return url.toString();
}
