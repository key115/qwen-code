/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: settings.json のモデルプロバイダー設定 `customHeaders` の値に書かれた
// 実行時プレースホルダー（現状は `${session_id}` 系のみ）を、リクエストごとに実際のセッション ID へ
// 展開する。プライバシー保護のため、設定 `outboundCorrelation.allowDynamicHeaderValues` が有効な
// ときだけ展開し、無効・解決不能ならヘッダー自体を送らない（フェイルクローズ）。
// 主な呼び出し元:
// - ./outbound-session-id.ts の wrapFetchWithSessionId()（OpenAI 互換・Anthropic 等の fetch ラッパー）
// - ./llm-content-generator/llm-content-generator.ts（Gemini 経路で expandDynamicHeaders() を使用）
import type { Config } from '../config/config.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('OUTBOUND_CORRELATION');

/**
 * Placeholders a user may write into a `customHeaders` value, e.g.
 *
 * ```json
 * "customHeaders": { "x-opencode-session": "${session_id}" }
 * ```
 *
 * `customHeaders` is already scoped to one model-provider entry whose
 * `baseUrl` the user chose, so a placeholder needs no host allowlist of
 * its own: "which hosts may receive this" is answered by the provider
 * the header is attached to, and "which providers need it" by which
 * entries carry the header at all.
 *
 * Deliberately a closed set. Each entry is a per-session identifier with
 * a reviewed privacy story; this is not a general environment- or
 * process-state interpolation facility, and it should not grow into one
 * without the same review.
 *
 * 日本語
 * ユーザーが `customHeaders` の値に書けるプレースホルダー。例:
 * （上の JSON 例のように `"x-opencode-session": "${session_id}"` と書く）
 *
 * `customHeaders` はすでに、ユーザーが `baseUrl` を選んだ 1 つのモデルプロバイダー設定に
 * スコープされている。そのためプレースホルダー独自のホスト許可リストは不要: 「どのホストが
 * 受け取ってよいか」はヘッダーが付くプロバイダーによって、「どのプロバイダーが必要とするか」は
 * どの設定がそもそもヘッダーを持つかによって決まる。
 *
 * 意図的に閉じた集合にしている。各エントリはプライバシー面のレビュー済みのセッション単位識別子
 * である。これは環境変数やプロセス状態を汎用的に埋め込む仕組みではなく、同等のレビュー無しに
 * そのような機能へ拡張すべきではない。
 */
const PLACEHOLDERS: ReadonlyArray<{
  readonly token: string;
  readonly resolve: (config: Config) => string | undefined;
}> = [{ token: '${session_id}', resolve: (config) => config.getSessionId() }];

// Normalize equivalent runtime session spellings before applying the consent
// gate so settings interpolation cannot turn one into an unguarded static value.
// （同意ゲートを適用する前に、実行時セッション ID の同等な表記ゆれを正規化する。これにより、
// 設定ファイルの変数展開がそれをゲートを経ない静的な値に変えてしまうことを防ぐ）
// 【補足】`$session_id` / `${session_id}` / `$QWEN_CODE_SESSION_ID` / `${QWEN_CODE_SESSION_ID}`
// （大文字小文字無視）を検出する。`(?!\w)` は直後が単語文字でないことを要求する否定先読み。
const SESSION_ID_PLACEHOLDER_PATTERN =
  /\$(?:session_id|QWEN_CODE_SESSION_ID)(?!\w)|\$\{(?:session_id|QWEN_CODE_SESSION_ID)\}/gi;

/**
 * Reports a configured placeholder that the gate is currently refusing,
 * once per distinct header set, on the console.
 *
 * The issue this feature answers (#10995) treats writing the placeholder
 * into a provider entry as the opt-in, so a user following the docs can
 * reasonably arrive here with the gate still off. Their symptom would
 * otherwise be a gateway rejecting every request with nothing to explain
 * it — the failure has to name the switch to flip, and a debug log that
 * is normally off does not count.
 *
 * Never throws: it is called while building a provider client, and a
 * partial `Config` must not be able to break client construction.
 *
 * 日本語
 * 設定されたプレースホルダーを現在ゲートが拒否している場合に、異なるヘッダー集合ごとに 1 回だけ
 * コンソールへ警告を出す。
 *
 * この機能の発端の issue（#10995）は、プロバイダー設定にプレースホルダーを書くこと自体を
 * オプトインとみなしている。そのため、ドキュメントに従ったユーザーがゲートを無効のまま
 * ここに到達するのは自然なことである。警告が無ければ、症状は「ゲートウェイが全リクエストを
 * 拒否し、その理由が何も示されない」ことになる。失敗時には切り替えるべきスイッチ名を示す必要があり、
 * 通常は無効なデバッグログでは不十分。
 *
 * 決して例外を投げない: プロバイダークライアントの構築中に呼ばれるため、不完全な `Config` が
 * クライアント構築を壊してはならない。
 * 【補足】warnedGateOff はモジュールスコープの Set で、プロセス内で同じヘッダー名の組み合わせに
 * 対して警告を重複させないためのもの。
 */
const warnedGateOff = new Set<string>();
export function warnIfDynamicHeadersDisabled(
  customHeaders: Record<string, string> | undefined,
  config: Config,
): void {
  try {
    const names = Object.entries(customHeaders ?? {})
      .filter(
        ([, value]) =>
          typeof value === 'string' && hasDynamicPlaceholder(value),
      )
      .map(([name]) => name);
    if (names.length === 0) return;
    if (config.getOutboundAllowDynamicHeaderValues()) return;
    const key = names.slice().sort().join(',');
    if (warnedGateOff.has(key)) return;
    warnedGateOff.add(key);
    // eslint-disable-next-line no-console -- operator-facing misconfiguration breadcrumb; the alternative symptom is a gateway rejecting every request
    console.warn(
      `customHeaders ${names.join(', ')} contain a runtime placeholder, but ` +
        `outboundCorrelation.allowDynamicHeaderValues is not enabled — the ` +
        `header(s) will not be sent. Set it to true in settings.json to ` +
        `allow the value to be filled in per request.`,
    );
  } catch {
    // A Config that cannot answer is not worth failing client construction.
    // （応答できない Config のためにクライアント構築を失敗させる価値は無い）
  }
}

/** True when `value` asks for at least one runtime-resolved placeholder. （`value` が実行時に解決するプレースホルダーを 1 つ以上含むなら true） */
export function hasDynamicPlaceholder(value: string): boolean {
  return value.search(SESSION_ID_PLACEHOLDER_PATTERN) !== -1;
}

/**
 * Expands placeholders in one user-configured header value, or returns
 * `undefined` when the header must not be sent at all.
 *
 * Fail-closed in three ways, all of which drop the header rather than
 * putting a wrong value on the wire:
 *
 * - The `outboundCorrelation.allowDynamicHeaderValues` gate is off (the
 *   default). The gate controls whether `${session_id}` may be expanded
 *   from live process state; it cannot recover a header's provenance after
 *   settings are merged.
 * - A placeholder resolves to nothing (no session yet).
 * - `Config` cannot answer at all.
 *
 * A value with no placeholder is returned untouched, so this is a no-op
 * for every existing `customHeaders` entry.
 *
 * 日本語
 * ユーザーが設定した 1 つのヘッダー値のプレースホルダーを展開する。ヘッダーを一切送っては
 * ならない場合は `undefined` を返す。
 *
 * 次の 3 つのケースでフェイルクローズし、誤った値を送るのではなくヘッダーを落とす:
 *
 * - `outboundCorrelation.allowDynamicHeaderValues` ゲートが無効（既定値）。このゲートは
 *   `${session_id}` を稼働中のプロセス状態から展開してよいかを制御する。設定のマージ後には
 *   ヘッダーの出所（どの設定ファイル由来か）を復元できないため、ゲートで一律に判断する。
 * - プレースホルダーが何にも解決されない（まだセッションが無い）。
 * - `Config` がそもそも応答できない。
 *
 * プレースホルダーを含まない値はそのまま返すので、既存の `customHeaders` エントリには影響しない。
 * 【補足】展開手順: 表記ゆれを正規化して `${session_id}` に統一 → PLACEHOLDERS の各トークンを
 * resolve() の結果で置換（split/join で全置換）。
 */
export function resolveDynamicHeaderValue(
  value: string,
  config: Config,
): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (!hasDynamicPlaceholder(value)) return value;
  try {
    if (!config.getOutboundAllowDynamicHeaderValues()) {
      debugLogger.warn(
        `Dropping a customHeaders value containing a runtime placeholder: ` +
          `outboundCorrelation.allowDynamicHeaderValues is not enabled.`,
      );
      return undefined;
    }
    let expanded = value.replace(
      SESSION_ID_PLACEHOLDER_PATTERN,
      '${session_id}',
    );
    for (const { token, resolve } of PLACEHOLDERS) {
      if (!expanded.includes(token)) continue;
      const resolved = resolve(config);
      if (!resolved) return undefined;
      expanded = expanded.split(token).join(resolved);
    }
    return expanded;
  } catch (error) {
    debugLogger.warn(
      `Unable to expand a customHeaders placeholder: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return undefined;
  }
}

/**
 * Rewrites placeholder-bearing entries of an outgoing `Headers` object in
 * place. Used by the shared fetch wrapper, which is the one point every
 * OpenAI-compatible and Anthropic request passes through per request —
 * the SDK clients bake `customHeaders` in at construction, so this is
 * where a value that must change per request gets its chance.
 *
 * 日本語
 * 送信する `Headers` オブジェクトのうち、プレースホルダーを含むエントリをその場で書き換える。
 * 共有の fetch ラッパー（outbound-session-id.ts の wrapFetchWithSessionId）から使われる。そこは
 * OpenAI 互換・Anthropic のリクエストがリクエストごとに必ず通る唯一の地点である。SDK クライアントは
 * `customHeaders` を構築時に焼き込んでしまうため、リクエストごとに変わるべき値を差し込めるのはここになる。
 * 【補足】forEach 中に Headers を変更しないよう、対象を pending に集めてから書き換えている。
 */
export function applyDynamicHeaderValues(
  headers: Headers,
  config: Config,
): void {
  const pending: Array<[string, string]> = [];
  headers.forEach((value, key) => {
    if (hasDynamicPlaceholder(value)) pending.push([key, value]);
  });
  for (const [key, value] of pending) {
    const resolved = resolveDynamicHeaderValue(value, config);
    if (resolved === undefined) {
      headers.delete(key);
    } else {
      headers.set(key, resolved);
    }
  }
}

/**
 * The subset of `customHeaders` that carries placeholders, expanded for
 * this request. Used by the Gemini path, whose `customHeaders` live in
 * the SDK client options rather than passing through a fetch wrapper;
 * re-emitting just this subset at request level overrides the stale
 * client-level copy.
 *
 * 日本語
 * `customHeaders` のうちプレースホルダーを含むものだけを、このリクエスト用に展開して返す。
 * Gemini 経路（llm-content-generator.ts）で使われる。Gemini では `customHeaders` が fetch ラッパーを
 * 通らず SDK クライアントのオプションに保持されるため、この部分集合だけをリクエスト単位で
 * 再設定することで、クライアント単位の古い（未展開の）値を上書きする。
 */
export function expandDynamicHeaders(
  customHeaders: Record<string, string> | undefined,
  config: Config,
): Record<string, string> {
  if (!customHeaders) return {};
  const expanded: Record<string, string> = {};
  for (const [key, value] of Object.entries(customHeaders)) {
    if (typeof value !== 'string' || !hasDynamicPlaceholder(value)) continue;
    const resolved = resolveDynamicHeaderValue(value, config);
    if (resolved !== undefined) expanded[key] = resolved;
  }
  return expanded;
}
