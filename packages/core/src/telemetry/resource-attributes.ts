/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { diag } from '@opentelemetry/api';

// 【補足】このファイルの役割: OpenTelemetry（OTel）の「リソース属性（Resource attributes）」を
// ユーザー入力から安全に読み込むためのヘルパー群。リソース属性とは、送信する全てのトレース・
// メトリクス・ログに共通で付くメタデータ（service.name, service.version 等）のこと。
// - 入力元は 2 つ: 環境変数 OTEL_RESOURCE_ATTRIBUTES と settings.json の
//   telemetry.resourceAttributes。
// - 呼び出し元: packages/core/src/telemetry/config.ts の resolveTelemetrySettings() が
//   parse → strip（予約キー除去）／ coerce（型検査）→ strip の順で使い、両者をマージする
//   （settings 側が優先）。結果は sdk-impl.ts の startTelemetrySdk() で Resource に載る。
// - 方針は「寛容に読む」: 不正な値はその項目だけ捨てて警告し、テレメトリ起動は止めない。

/**
 * Resource attribute keys that cannot be overridden from any user-controlled
 * source (env var or settings.json). Attempts to set these are dropped with
 * a warning, and the runtime-injected value is used instead.
 *
 * - `service.version` — telemetry integrity (no version spoofing).
 * - `session.id` — runtime-injected; allowing user override would either bypass
 *   the metric cardinality toggle (Resource attrs auto-attach to every metric
 *   data point) or silently shadow the real session id.
 *
 * `service.name` is NOT in this set — it follows its own precedence chain
 * (see design doc §4.2 for details).
 *
 * 日本語
 * ユーザーが制御できるどの入力元（環境変数や settings.json）からも上書きできない
 * リソース属性キー。これらを設定しようとすると警告付きで破棄され、実行時に注入される値が使われる。
 *
 * - `service.version` — テレメトリの完全性のため（バージョンの詐称を防ぐ）。
 * - `session.id` — 実行時に注入される。ユーザーの上書きを許すと、メトリクスのカーディナリティ
 *   （値の種類数）切り替え設定を迂回してしまう（Resource 属性は全メトリクスのデータポイントに
 *   自動で付くため）か、本物のセッション ID を黙って隠してしまう。
 *
 * `service.name` はこの集合に含まれない — 独自の優先順位チェーンに従う
 * （詳細は設計ドキュメント §4.2 を参照）。
 * 【補足】ReadonlySet は読み取り専用ビューの型で、add/delete を型レベルで禁止する
 * （Java の Collections.unmodifiableSet に近いが、実行時の保護はない）。
 */
export const RESERVED_RESOURCE_ATTRIBUTE_KEYS: ReadonlySet<string> = new Set([
  'service.version',
  'session.id',
]);

/**
 * Optional accumulator the helpers in this module push human-readable
 * diagnostic strings into when they drop or rewrite user input. Each helper
 * also calls `diag.warn` for the debug log; the accumulator is what lets the
 * SDK emit a one-time user-visible summary at telemetry startup (see
 * `sdk.ts:initializeTelemetry`).
 *
 * 日本語
 * このモジュールのヘルパーが、ユーザー入力を破棄・書き換えたときに人間向けの診断文字列を
 * push していく任意指定のアキュムレータ（蓄積用配列）。各ヘルパーはデバッグログ用に
 * `diag.warn` も呼ぶが、このアキュムレータがあることで SDK はテレメトリ起動時に
 * ユーザーに見える要約を 1 回だけ出せる（`sdk.ts:initializeTelemetry` を参照）。
 * 【補足】実際に要約を出しているのは sdk-impl.ts の startTelemetrySdk()（sdk.ts の
 * initializeTelemetry() から動的 import で呼ばれる）で、config.getTelemetryResourceAttributeWarnings()
 * 経由でこの配列を受け取る。
 */
export type ResourceAttributeWarnings = string[];

// 【補足】diag.warn（OTel 内部の診断ロガー）への出力と、warnings 配列への蓄積を同時に行う。
// warnings?.push の `?.` はオプショナルチェーンで、warnings が undefined なら何もしない。
function warn(msg: string, warnings?: ResourceAttributeWarnings): void {
  diag.warn(msg);
  warnings?.push(msg);
}

/**
 * Parse the standard OpenTelemetry `OTEL_RESOURCE_ATTRIBUTES` env var format.
 *
 * Format: `key1=value1,key2=value2` with both keys and values URL-encoded per
 * the OTel spec / W3C Baggage:
 * https://opentelemetry.io/docs/specs/otel/configuration/sdk-environment-variables/
 *
 * Behavior on malformed input is permissive — bad pairs are skipped with a
 * `diag.warn` and parsing continues. The goal is to never block telemetry
 * startup on a single malformed value.
 *
 * Duplicate keys: last-write-wins, matching the OTel SDK reference behavior.
 *
 * Note on warn visibility: `diag.warn` routes to the debug log file
 * (`~/.qwen/log/otel-*.log`), not console — see PR #3986. The SDK emits a
 * single console summary at startup when this list is non-empty so users
 * notice silent drops without scanning the debug log.
 *
 * 日本語
 * 標準の OpenTelemetry 環境変数 `OTEL_RESOURCE_ATTRIBUTES` の形式をパースする。
 *
 * 形式: `key1=value1,key2=value2`。OTel 仕様 / W3C Baggage に従い、キーと値の両方が
 * URL エンコード（パーセントエンコード）されている（URL は上記英語参照）。
 *
 * 不正な入力には寛容に振る舞う — 壊れたペアは `diag.warn` 付きでスキップし、パースを続ける。
 * 1 つの不正値でテレメトリ起動を止めないことが目的。
 *
 * 重複キー: 後勝ち（last-write-wins）。OTel SDK のリファレンス実装と同じ挙動。
 *
 * 警告の見え方について: `diag.warn` はコンソールではなくデバッグログファイル
 * （`~/.qwen/log/otel-*.log`）に出る — PR #3986 参照。このリストが空でなければ SDK が
 * 起動時にコンソールへ要約を 1 回出すので、ユーザーはデバッグログを探さなくても
 * 黙って捨てられた項目に気付ける。
 *
 * 【補足】例: "team=a%2Cb, env=prod" → { team: "a,b", env: "prod" }
 */
export function parseOtelResourceAttributes(
  raw: string | undefined,
  warnings?: ResourceAttributeWarnings,
): Record<string, string> {
  if (!raw) return {};
  const out: Record<string, string> = {};
  for (const pair of raw.split(',')) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf('=');
    if (idx < 0) {
      // Common cause: literal comma in value (split treats it as a separator).
      // Per OTel spec, commas in values must be percent-encoded as %2C.
      // よくある原因: 値の中のカンマがそのまま書かれている（split が区切りとして扱う）。
      // OTel 仕様では値中のカンマは %2C とパーセントエンコードしなければならない。
      warn(
        `Skipping malformed OTEL_RESOURCE_ATTRIBUTES entry: "${trimmed}" ` +
          `(hint: percent-encode literal commas as %2C)`,
        warnings,
      );
      continue;
    }
    const rawKey = trimmed.slice(0, idx).trim();
    if (!rawKey) continue; // silent skip: "=value" or " =value" （警告なしでスキップ: "=value" や " =value"）
    const valueRaw = trimmed.slice(idx + 1).trim();
    // Keys are also percent-encoded per the OTel/W3C spec. If we did not
    // decode them, a key like `service%2Eversion` would land verbatim and
    // miss the RESERVED filter — collectors that decode keys downstream
    // could then resurrect `service.version` and bypass reserved-key
    // protection. Decode key + value identically.
    //
    // 日本語
    // OTel/W3C 仕様ではキーもパーセントエンコードされる。デコードしないと、
    // `service%2Eversion` のようなキーがそのまま入り RESERVED フィルタをすり抜ける —
    // 下流でキーをデコードするコレクターが `service.version` を復活させ、予約キー保護を
    // 迂回できてしまう。そのためキーと値を同じ方法でデコードする。
    // 【補足】decodeURIComponent は不正な %XX で URIError を投げるため try/catch で生値にフォールバック。
    let key: string;
    try {
      key = decodeURIComponent(rawKey);
    } catch {
      warn(
        `Invalid percent-encoding in OTEL_RESOURCE_ATTRIBUTES key "${rawKey}", using raw key`,
        warnings,
      );
      key = rawKey;
    }
    let value: string;
    try {
      value = decodeURIComponent(valueRaw);
    } catch {
      warn(
        `Invalid percent-encoding in OTEL_RESOURCE_ATTRIBUTES for key "${key}", using raw value`,
        warnings,
      );
      value = valueRaw;
    }
    out[key] = value;
  }
  return out;
}

/**
 * Strip RESERVED keys from a user-provided attribute map and warn the user.
 * Mutates the input object and returns it.
 *
 * 日本語
 * ユーザー指定の属性マップから予約（RESERVED）キーを取り除き、ユーザーに警告する。
 * 入力オブジェクトを直接変更（破壊的変更）し、同じオブジェクトを返す。
 * 【補足】source はどの入力元由来かを警告文に出すためのラベル（文字列リテラル型のユニオン）。
 */
export function stripReservedResourceAttributes(
  attrs: Record<string, string>,
  source: 'OTEL_RESOURCE_ATTRIBUTES' | 'settings.telemetry.resourceAttributes',
  warnings?: ResourceAttributeWarnings,
): Record<string, string> {
  for (const k of RESERVED_RESOURCE_ATTRIBUTE_KEYS) {
    if (k in attrs) {
      warn(`${source} cannot override reserved key "${k}"; ignoring`, warnings);
      delete attrs[k];
    }
  }
  return attrs;
}

/**
 * Defensive runtime coercion for settings-provided resource attributes.
 *
 * TypeScript types and the settings JSON schema both demand string values,
 * but raw `settings.json` can be hand-edited and arrive with any value type.
 * Drop non-string values with a warning rather than letting them flow into
 * OTel (which would either reject the entire Resource at export or silently
 * coerce them depending on SDK version).
 *
 * Also trims keys and drops empty/whitespace-only keys, matching
 * `parseOtelResourceAttributes`. A settings.json with `{"  ": "x"}` or
 * `{"team ": "y"}` would otherwise produce malformed Resource attributes.
 *
 * 日本語
 * settings で指定されたリソース属性を、実行時に防御的に型変換（検査）する。
 *
 * TypeScript の型と settings の JSON スキーマはどちらも文字列値を要求するが、生の
 * `settings.json` は手で編集できるため任意の型の値が来うる。文字列以外の値は、OTel に
 * 流す（SDK バージョンによってはエクスポート時に Resource 全体が拒否されるか、黙って
 * 型変換される）のではなく、警告付きで捨てる。
 *
 * また `parseOtelResourceAttributes` と同様にキーをトリムし、空・空白のみのキーを捨てる。
 * そうしないと `{"  ": "x"}` や `{"team ": "y"}` を含む settings.json から不正な
 * Resource 属性が生成されてしまう。
 * 【補足】引数を unknown 型で受けるのは、コンパイル時の型を信用せず実行時に検査するため。
 */
export function coerceStringResourceAttributes(
  raw: unknown,
  warnings?: ResourceAttributeWarnings,
): Record<string, string> {
  if (raw === null || raw === undefined) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    warn(
      'settings.telemetry.resourceAttributes must be an object; ignoring',
      warnings,
    );
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!key) {
      warn(
        'settings.telemetry.resourceAttributes has an empty or whitespace-only key; ignoring',
        warnings,
      );
      continue;
    }
    if (typeof v === 'string') {
      out[key] = v;
    } else {
      warn(
        `settings.telemetry.resourceAttributes value for "${key}" must be a string (got ${typeof v}); ignoring`,
        warnings,
      );
    }
  }
  return out;
}
