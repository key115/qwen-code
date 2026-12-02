/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ResolvedTelemetrySettings,
  TelemetrySettings,
} from '../config/config.js';
import { FatalConfigError } from '../utils/errors.js';
import {
  DEFAULT_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH,
  SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH_LIMIT,
  TelemetryTarget,
  isValidSensitiveSpanAttributeMaxLength,
} from './index.js';
import type { ResourceAttributeWarnings } from './resource-attributes.js';
import {
  coerceStringResourceAttributes,
  parseOtelResourceAttributes,
  stripReservedResourceAttributes,
} from './resource-attributes.js';

// 【補足】このファイルの役割: テレメトリ設定を「CLI 引数 > 環境変数 > settings.json」の優先順位で
// 解決するユーティリティ群。中心は resolveTelemetrySettings() で、
// packages/cli/src/config/config.ts（通常の CLI 起動）と packages/cli/src/serve/run-qwen-serve.ts
// （qwen serve デーモン）から呼ばれ、結果の ResolvedTelemetrySettings が Config に格納されて
// OpenTelemetry SDK の初期化（sdk.ts）に使われる。
// 不正な値は黙って既定に戻さず FatalConfigError で起動を止める（fail closed）方針。

/**
 * Parse a boolean environment flag. Accepts 'true'/'1' as true.
 * （真偽値の環境変数フラグを解析する。'true'/'1' を true とし、それ以外の文字列は false、未設定なら undefined。）
 */
export function parseBooleanEnvFlag(
  value: string | undefined,
): boolean | undefined {
  if (value === undefined) return undefined;
  return value === 'true' || value === '1';
}

/**
 * Resolve the usage-statistics opt-in with the same precedence as the main
 * session config: `QWEN_USAGE_STATISTICS_ENABLED` env, then
 * `settings.privacy.usageStatisticsEnabled`, then default true.
 *
 * Standalone entrypoints (extension CLI commands, the serve daemon's
 * extension controller) do not build a session Config; they must route
 * through this so the opt-out reaches `QwenLogger.getInstance` (#12770).
 *
 * 日本語
 * 利用統計（usage statistics）の送信可否を、メインのセッション設定と同じ優先順位で解決する:
 * 環境変数 `QWEN_USAGE_STATISTICS_ENABLED` → `settings.privacy.usageStatisticsEnabled` → 既定値 true。
 *
 * 単独のエントリポイント（拡張機能の CLI コマンドや serve デーモンの拡張機能コントローラー）は
 * セッションの Config を構築しないので、オプトアウトが `QwenLogger.getInstance` に届くよう
 * 必ずこの関数を経由しなければならない（#12770）。
 * 【補足】`??` は null 合体演算子。左辺が null/undefined のときだけ右辺を使う（false や 0 は採用される）。
 */
export function resolveUsageStatisticsEnabled(
  settingsValue: boolean | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (
    parseBooleanEnvFlag(env['QWEN_USAGE_STATISTICS_ENABLED']) ??
    settingsValue ??
    true
  );
}

/**
 * Resolve the proxy for extension lifecycle telemetry uploads with the
 * settings-then-env precedence of the main session chain
 * (`settings.proxy`, then `HTTPS_PROXY` / `https_proxy` / `HTTP_PROXY` /
 * `http_proxy`), minus the leading CLI-flag term: `--proxy` is deprecated
 * in favor of `settings.proxy` and never reaches the extension command
 * handlers (`qwen extensions ...` exits before `loadCliConfig`).
 *
 * Returns the RAW first match; normalization (and the SOCKS rejection a
 * session would fail on at startup) happens in
 * `ExtensionManager.getTelemetryConfig`, which drops an unsupported value
 * instead of aborting the extension mutation.
 *
 * `env` is injectable so a long-lived host (the `qwen serve` daemon) can pass
 * the resolved environment of the runtime that owns the workspace being
 * resolved, rather than an ambient `process.env` that per-workspace settings
 * loads may have polluted. A host that cannot attribute an env to the
 * workspace in hand must pass `{}` rather than fall back to the ambient one —
 * the daemon's extensions controller does exactly that for every workspace
 * other than the one it is bound to.
 *
 * 日本語
 * 拡張機能のライフサイクルテレメトリをアップロードする際のプロキシを、メインのセッション処理と同じ
 * 「設定 → 環境変数」の優先順位で解決する（`settings.proxy`、次に `HTTPS_PROXY` / `https_proxy` /
 * `HTTP_PROXY` / `http_proxy`）。ただし先頭の CLI フラグの項は除く: `--proxy` は `settings.proxy` に
 * 置き換えられて非推奨であり、拡張機能コマンドのハンドラーには届かない（`qwen extensions ...` は
 * `loadCliConfig` の前に終了する）。
 *
 * 最初に一致した値を「生のまま」返す。正規化（およびセッションなら起動時に失敗する SOCKS の拒否）は
 * `ExtensionManager.getTelemetryConfig` で行われ、そこでは非対応の値を捨てるだけで拡張機能の変更処理を中断しない。
 *
 * `env` は注入可能になっている。長寿命のホスト（`qwen serve` デーモン）が、ワークスペースごとの設定読み込みで
 * 汚染されているかもしれない周囲の `process.env` ではなく、解決対象のワークスペースを所有するランタイムの
 * 解決済み環境を渡せるようにするため。手元のワークスペースに環境を帰属できないホストは、周囲の環境に
 * フォールバックせず `{}` を渡さなければならない — デーモンの拡張機能コントローラーは、自分が紐づく
 * ワークスペース以外のすべてについてまさにそうしている。
 * 【補足】ここでは `||` を使っているので、空文字列の設定値も「未設定」とみなされ次の候補に進む。
 */
export function resolveExtensionTelemetryProxy(
  settingsProxy: string | undefined,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  return (
    settingsProxy ||
    env['HTTPS_PROXY'] ||
    env['https_proxy'] ||
    env['HTTP_PROXY'] ||
    env['http_proxy']
  );
}

/**
 * Normalize a telemetry target value into TelemetryTarget or undefined.
 * （テレメトリの送信先の値を TelemetryTarget（LOCAL / GCP）に正規化する。不明な値なら undefined。）
 */
export function parseTelemetryTargetValue(
  value: string | TelemetryTarget | undefined,
): TelemetryTarget | undefined {
  if (value === undefined) return undefined;
  if (value === TelemetryTarget.LOCAL || value === 'local') {
    return TelemetryTarget.LOCAL;
  }
  if (value === TelemetryTarget.GCP || value === 'gcp') {
    return TelemetryTarget.GCP;
  }
  return undefined;
}

/**
 * @throws FatalConfigError when the env var is set but invalid; telemetry
 * config fails closed instead of silently falling back.
 * （環境変数が設定されているが不正な場合に投げる。テレメトリ設定は黙ってフォールバックせず、
 * 安全側に倒れて失敗する（fail closed）。）
 * 【補足】環境変数の文字列を数値に変換する。`/^\d+$/` で「数字のみ」を要求し、'1e3' や '-1' を弾く。
 */
function parseSensitiveSpanAttributeMaxLengthEnvValue(
  envName: string,
  value: string | undefined,
): number | undefined {
  if (value === undefined) return undefined;

  const trimmed = value.trim();
  const parsed = Number(trimmed);
  if (
    !/^\d+$/.test(trimmed) ||
    !isValidSensitiveSpanAttributeMaxLength(parsed)
  ) {
    throw new FatalConfigError(
      `Invalid ${envName}: must be a positive integer no greater than ${SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH_LIMIT}, got '${value}'`,
    );
  }

  return parsed;
}

// 【補足】settings.json 側の sensitiveSpanAttributeMaxLength を検証する（数値型で範囲内であること）。
function parseSensitiveSpanAttributeMaxLengthSetting(
  settingName: string,
  value: unknown,
): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'number' ||
    !isValidSensitiveSpanAttributeMaxLength(value)
  ) {
    throw new FatalConfigError(
      `Invalid ${settingName}: must be a positive integer no greater than ${SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH_LIMIT}, got ${String(
        value,
      )}`,
    );
  }
  return value;
}

// 【補足】テレメトリのユーザー ID を検証する。文字列以外は FatalConfigError、空白のみなら undefined（未設定扱い）。
function parseTelemetryUserId(
  source: string,
  value: unknown,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new FatalConfigError(
      `Invalid ${source}: must be a string, got ${typeof value}`,
    );
  }
  return value.trim() || undefined;
}

// 【補足】CLI 引数（--telemetry 等）から渡される、最優先の上書き値。
export interface TelemetryArgOverrides {
  telemetry?: boolean;
  telemetryTarget?: string | TelemetryTarget;
  telemetryOtlpEndpoint?: string;
  telemetryOtlpProtocol?: string;
  telemetryLogPrompts?: boolean;
  telemetryOutfile?: string;
}

/**
 * Build TelemetrySettings by resolving from argv (highest), env, then settings.
 * （argv（最優先）→ 環境変数 → settings の順に解決して TelemetrySettings を組み立てる。）
 * 【補足】項目ごとに `a ?? b ?? c` の連鎖で優先順位を表現している。一部の項目（userId や
 * includeSensitiveSpanAttributes など）は CLI 引数を持たず環境変数 → 設定の順になる。
 * env を省略すると `{}`（環境変数なし）として扱う点に注意（process.env を自動では読まない）。
 * 【推測】async である必要は現状の実装には無いが、将来の非同期解決のためにシグネチャを Promise にしている。
 */
export async function resolveTelemetrySettings(options: {
  argv?: TelemetryArgOverrides;
  env?: Record<string, string | undefined>;
  settings?: TelemetrySettings;
}): Promise<ResolvedTelemetrySettings> {
  const argv = options.argv ?? {};
  const env = options.env ?? {};
  const settings = options.settings ?? {};

  const enabled =
    argv.telemetry ??
    parseBooleanEnvFlag(env['QWEN_TELEMETRY_ENABLED']) ??
    settings.enabled;

  const rawTarget =
    (argv.telemetryTarget as string | TelemetryTarget | undefined) ??
    env['QWEN_TELEMETRY_TARGET'] ??
    (settings.target as string | TelemetryTarget | undefined);
  const target = parseTelemetryTargetValue(rawTarget);
  if (rawTarget !== undefined && target === undefined) {
    throw new FatalConfigError(
      `Invalid telemetry target: ${String(
        rawTarget,
      )}. Valid values are: local, gcp`,
    );
  }

  const otlpEndpoint =
    argv.telemetryOtlpEndpoint ??
    env['QWEN_TELEMETRY_OTLP_ENDPOINT'] ??
    env['OTEL_EXPORTER_OTLP_ENDPOINT'] ??
    settings.otlpEndpoint;

  const rawProtocol =
    (argv.telemetryOtlpProtocol as string | undefined) ??
    env['QWEN_TELEMETRY_OTLP_PROTOCOL'] ??
    settings.otlpProtocol;
  // 【補足】`as const` で配列を readonly ['grpc', 'http'] のタプル型にし、find の結果を
  // 'grpc' | 'http' | undefined 型に絞り込む（文字列の検証と型の絞り込みを同時に行うイディオム）。
  const otlpProtocol = (['grpc', 'http'] as const).find(
    (p) => p === rawProtocol,
  );
  if (rawProtocol !== undefined && otlpProtocol === undefined) {
    throw new FatalConfigError(
      `Invalid telemetry OTLP protocol: ${String(
        rawProtocol,
      )}. Valid values are: grpc, http`,
    );
  }

  const logPrompts =
    argv.telemetryLogPrompts ??
    parseBooleanEnvFlag(env['QWEN_TELEMETRY_LOG_PROMPTS']) ??
    settings.logPrompts;

  const userId =
    parseTelemetryUserId(
      'QWEN_TELEMETRY_USER_ID',
      env['QWEN_TELEMETRY_USER_ID'],
    ) ?? parseTelemetryUserId('telemetry.userId', settings.userId);

  const includeSensitiveSpanAttributes =
    parseBooleanEnvFlag(
      env['QWEN_TELEMETRY_INCLUDE_SENSITIVE_SPAN_ATTRIBUTES'],
    ) ??
    settings.includeSensitiveSpanAttributes ??
    false;

  const sensitiveSpanAttributeMaxLength =
    parseSensitiveSpanAttributeMaxLengthEnvValue(
      'QWEN_TELEMETRY_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH',
      env['QWEN_TELEMETRY_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH'],
    ) ??
    parseSensitiveSpanAttributeMaxLengthSetting(
      'telemetry.sensitiveSpanAttributeMaxLength',
      settings.sensitiveSpanAttributeMaxLength,
    ) ??
    DEFAULT_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH;

  const outfile =
    argv.telemetryOutfile ?? env['QWEN_TELEMETRY_OUTFILE'] ?? settings.outfile;

  // Per-signal endpoint overrides (HTTP only).
  // Priority: QWEN_ env var > standard OTEL_ env var > settings.json
  // シグナル（トレース/ログ/メトリクス）ごとのエンドポイント上書き（HTTP のみ）。
  // 優先順位: QWEN_ 環境変数 > 標準の OTEL_ 環境変数 > settings.json
  const otlpTracesEndpoint =
    env['QWEN_TELEMETRY_OTLP_TRACES_ENDPOINT'] ??
    env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'] ??
    settings.otlpTracesEndpoint;

  const otlpLogsEndpoint =
    env['QWEN_TELEMETRY_OTLP_LOGS_ENDPOINT'] ??
    env['OTEL_EXPORTER_OTLP_LOGS_ENDPOINT'] ??
    settings.otlpLogsEndpoint;

  const otlpMetricsEndpoint =
    env['QWEN_TELEMETRY_OTLP_METRICS_ENDPOINT'] ??
    env['OTEL_EXPORTER_OTLP_METRICS_ENDPOINT'] ??
    settings.otlpMetricsEndpoint;

  // Resource attributes: merge OTEL_RESOURCE_ATTRIBUTES (lowest), then
  // settings.resourceAttributes (settings wins on key conflict). RESERVED
  // keys (`service.version`, `session.id`) are stripped from both sources
  // with a `diag.warn`. OTEL_SERVICE_NAME is a standard escape hatch that
  // overrides service.name from any other source. All drops/coercions are
  // accumulated into `resourceAttributeWarnings` so the SDK can emit a
  // one-time user-visible summary at telemetry init.
  //
  // 日本語
  // リソース属性: OTEL_RESOURCE_ATTRIBUTES（最低優先）に続いて settings.resourceAttributes をマージする
  // （キーが衝突したら settings が勝つ）。予約キー（`service.version`、`session.id`）は両方の入力元から
  // `diag.warn` 付きで除去される。OTEL_SERVICE_NAME は標準的な抜け道で、他のどの入力元の service.name も
  // 上書きする。除外や型変換はすべて `resourceAttributeWarnings` に蓄積され、SDK がテレメトリ初期化時に
  // 利用者に見える要約を 1 回だけ出せるようにする。
  const resourceAttributeWarnings: ResourceAttributeWarnings = [];
  const envResourceAttrs = stripReservedResourceAttributes(
    parseOtelResourceAttributes(
      env['OTEL_RESOURCE_ATTRIBUTES'],
      resourceAttributeWarnings,
    ),
    'OTEL_RESOURCE_ATTRIBUTES',
    resourceAttributeWarnings,
  );
  const settingsResourceAttrs = stripReservedResourceAttributes(
    coerceStringResourceAttributes(
      settings.resourceAttributes,
      resourceAttributeWarnings,
    ),
    'settings.telemetry.resourceAttributes',
    resourceAttributeWarnings,
  );
  const mergedResourceAttrs: Record<string, string> = {
    ...envResourceAttrs,
    ...settingsResourceAttrs,
  };
  // Trim OTEL_SERVICE_NAME so a whitespace-only value (`' '`, `'\t'`) is
  // treated as unset rather than producing a blank service name on Resource.
  // OTEL_SERVICE_NAME をトリムし、空白だけの値（`' '`、`'\t'`）が Resource に空のサービス名を
  // 作るのではなく、未設定として扱われるようにする。
  const otelServiceName = env['OTEL_SERVICE_NAME']?.trim();
  if (otelServiceName) {
    mergedResourceAttrs['service.name'] = otelServiceName;
  }
  const resourceAttributes = Object.keys(mergedResourceAttrs).length
    ? mergedResourceAttrs
    : undefined;

  const metricsIncludeSessionId =
    parseBooleanEnvFlag(env['QWEN_TELEMETRY_METRICS_INCLUDE_SESSION_ID']) ??
    settings.metrics?.includeSessionId ??
    false;

  return {
    enabled,
    target,
    otlpEndpoint,
    otlpProtocol,
    otlpTracesEndpoint,
    otlpLogsEndpoint,
    otlpMetricsEndpoint,
    logPrompts,
    userId,
    includeSensitiveSpanAttributes,
    sensitiveSpanAttributeMaxLength,
    outfile,
    resourceAttributes,
    metrics: { includeSessionId: metricsIncludeSessionId },
    resourceAttributeWarnings: resourceAttributeWarnings.length
      ? resourceAttributeWarnings
      : undefined,
  };
}
