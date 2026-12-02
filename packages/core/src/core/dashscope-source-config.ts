/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 千问AI平台（中国）/ QwenCloud（国際）の MaaS エンドポイントへ送るリクエストに、
// 「どのクライアントから来た利用か」を示す利用元帰属（usage attribution）ヘッダー
// `X-DashScope-Source-Config` を付ける／取り除くユーティリティ。
// 主な呼び出し元: openaiContentGenerator/provider/dashscope.ts、
// openaiResponsesContentGenerator/responses-pipeline.ts、tools/web-search-dashscope.ts。
// QWENCLOUD_MAAS_HOSTS は reasoning-overrides.ts、openaiContentGenerator/provider/dashscope-detection.ts、
// telemetry/gen-ai-provider.ts、tools/web-search.ts のホスト判定にも使われる。

// 【補足】付与するヘッダー名。HTTP ヘッダー名は大文字小文字を区別しないため、比較時は小文字化して扱う。
const DASHSCOPE_SOURCE_CONFIG_HEADER = 'X-DashScope-Source-Config';

/** Token Plan subscription endpoints are these hosts behind this prefix. （Token Plan（サブスクリプション）のエンドポイントは、下記ホストの前にこのプレフィックスが付いた形になる） */
const TOKEN_PLAN_HOST_PREFIX = 'token-plan.';

// 【補足】ホスト名 → 帰属チャネル名の対応表。`readonly [host: string, channel: string]` は
// 名前付き要素を持つ読み取り専用タプル型（Java には無い、固定長・要素ごとに型を持つ配列）。
const SITE_CHANNELS: ReadonlyArray<readonly [host: string, channel: string]> = [
  ['maas.qianwenaiapi.com', 'qianwenai-inner-agents'],
  ['maas.qwencloudapi.com', 'qwencloud-inner-agents'],
];

const SITE_CHANNEL_BY_HOST: ReadonlyMap<string, string> = new Map(
  SITE_CHANNELS,
);

/**
 * 千问AI平台 (China) / QwenCloud (International) MaaS hosts. A request reaches
 * one of them either as the bare pay-as-you-go host or behind the
 * `token-plan.` prefix; attribution matches those two forms exactly.
 *
 * 日本語
 * 千问AI平台（中国）/ QwenCloud（国際）の MaaS ホスト。リクエストはこれらに対して、素のホスト
 * （従量課金 pay-as-you-go）か、`token-plan.` プレフィックス付きのどちらかの形で届く。
 * 帰属判定はこの 2 形式に厳密に一致するものだけを対象にする。
 */
export const QWENCLOUD_MAAS_HOSTS: readonly string[] = SITE_CHANNELS.map(
  ([host]) => host,
);

/**
 * The 千问AI平台 / QwenCloud usage-attribution header value for a request
 * sent to `baseUrl`, or undefined when the endpoint is not one of those
 * platforms. Token Plan endpoints omit `t2`: the client cannot tell the
 * Personal and Team editions apart, and the platform resolves the plan from
 * the API key.
 *
 * 日本語
 * `baseUrl` 宛てのリクエストに付ける 千问AI平台 / QwenCloud の利用元帰属ヘッダー値を返す。
 * エンドポイントがこれらのプラットフォームでなければ undefined。Token Plan のエンドポイントでは
 * `t2` を省略する: クライアント側では個人版とチーム版を区別できず、プラットフォームが API キーから
 * プランを判定するため。
 *
 * 【補足】戻り値の例（従量課金ホスト・CLI の場合）:
 *   {"channel":"qwencloud-inner-agents","source":"model","tags":{"t1":"qwen-code-cli","t2":"payg"}}
 * runtimeChannel が 'desktop' ならデスクトップアプリ経由として t1 を切り替える。
 */
export function buildDashScopeSourceConfig(
  baseUrl: string | undefined,
  runtimeChannel?: string,
): string | undefined {
  if (!baseUrl) return undefined;
  // 【補足】不正な URL 文字列だと new URL() が例外を投げるので、その場合はヘッダーを付けない（undefined）。
  let hostname: string;
  try {
    hostname = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return undefined;
  }
  const isTokenPlan = hostname.startsWith(TOKEN_PLAN_HOST_PREFIX);
  const channel = SITE_CHANNEL_BY_HOST.get(
    isTokenPlan ? hostname.slice(TOKEN_PLAN_HOST_PREFIX.length) : hostname,
  );
  if (!channel) return undefined;
  const t1 =
    runtimeChannel === 'desktop' ? 'qwen-code-desktop' : 'qwen-code-cli';
  return JSON.stringify({
    channel,
    source: 'model',
    tags: isTokenPlan ? { t1 } : { t1, t2: 'payg' },
  });
}

/**
 * `headers` with the attribution header added when `baseUrl` is a 千问AI平台 /
 * QwenCloud endpoint. Attribution is first-party: an existing entry in any
 * casing is replaced, so a user header can neither override it nor reach the
 * wire as a second value.
 *
 * 日本語
 * `baseUrl` が 千问AI平台 / QwenCloud のエンドポイントであれば、帰属ヘッダーを追加した `headers` を返す。
 * 帰属はファーストパーティ（本クライアント自身）が決めるもの: 大文字小文字を問わず既存の同名エントリは
 * 置き換えるので、ユーザー指定ヘッダーがそれを上書きすることも、2 つ目の値として送信されることもない。
 *
 * 【補足】ジェネリクス `<T extends string | undefined>` により、入力ヘッダーの値型を保ったまま返す
 * （Java の `<T extends ...>` と同様の上限境界）。ヘッダーを付ける場合は入力オブジェクトを変更せず新しいオブジェクトを作る
 * （対象外のエンドポイントなら入力の headers をそのまま返す）。
 */
export function withDashScopeSourceConfig<T extends string | undefined>(
  headers: Record<string, T>,
  baseUrl: string | undefined,
  runtimeChannel?: string,
): Record<string, T | string> {
  const value = buildDashScopeSourceConfig(baseUrl, runtimeChannel);
  if (!value) return headers;
  const name = DASHSCOPE_SOURCE_CONFIG_HEADER.toLowerCase();
  const result: Record<string, T | string> = Object.fromEntries(
    Object.entries(headers).filter(([key]) => key.toLowerCase() !== name),
  );
  result[DASHSCOPE_SOURCE_CONFIG_HEADER] = value;
  return result;
}

/**
 * `headers` without the attribution header, in any casing. Callers hand this —
 * not the raw `customHeaders` — to the session-header wrapper, whose job is to
 * decide whether a `${session_id}` placeholder may be expanded and to warn when
 * the switch is off. A value under this name can never reach the wire, because
 * the first-party attribution replaces it, so expanding it or warning that it
 * "will not be sent" describes the wrong thing (#15107 item 2).
 *
 * 日本語
 * 大文字小文字を問わず帰属ヘッダーを取り除いた `headers` を返す。呼び出し元は生の `customHeaders`
 * ではなくこの結果をセッションヘッダー用ラッパーに渡す。そのラッパーの役目は `${session_id}`
 * プレースホルダーを展開してよいか判断し、スイッチがオフなら警告することにある。この名前のヘッダー値は
 * ファーストパーティの帰属値で置き換えられるため決して送信されない。したがってそれを展開したり
 * 「送信されません」と警告したりするのは、実態と違うことを説明してしまう（#15107 の項目 2）。
 */
export function withoutDashScopeSourceConfig<T>(
  headers: Record<string, T> | undefined,
): Record<string, T> | undefined {
  if (!headers) return undefined;
  const name = DASHSCOPE_SOURCE_CONFIG_HEADER.toLowerCase();
  const kept = Object.entries(headers).filter(
    ([key]) => key.toLowerCase() !== name,
  );
  // Unchanged input keeps its identity: the wrapper treats an empty result and
  // `undefined` alike, and most callers have no attribution entry at all.
  // 入力が変わらない場合は同一オブジェクトをそのまま返す（参照の同一性を保つ）: ラッパーは空の結果と
  // `undefined` を同じに扱い、また大半の呼び出し元はそもそも帰属エントリを持っていないため。
  return kept.length === Object.keys(headers).length
    ? headers
    : Object.fromEntries(kept);
}
