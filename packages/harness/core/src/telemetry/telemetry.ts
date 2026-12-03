/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { isMainThread } from 'node:worker_threads';
import { DiagLogLevel, diag } from '@opentelemetry/api';
import { SeverityNumber, type Logger } from '@opentelemetry/api-logs';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BatchLogRecordProcessor,
  LoggerProvider,
} from '@opentelemetry/sdk-logs';
import {
  BRAND_CLI_NAME,
  BRAND_CLI_SLUG,
  BRAND_EVENT_NAMESPACE,
  BRAND_EVENT_PREFIX,
} from '../config/brand.js';
import { runLogger } from '../utils/runLogger.js';
import { getVersionSync } from '../utils/version.js';

// 【補足】このファイルの役割:
// CLI 起動時に「cli_started」イベントを 1 件だけ、OpenTelemetry（OTel）のログ形式で
// テレメトリ（利用統計）サーバーへ送信する仕組みを提供する。
// - reportCliStartedEvent(): イベントを送信キューに積む（packages/harness/cli/src/startup/rootCommandHandler.ts から呼ばれる）
// - flushTelemetry(): プロセス終了時に未送信分を送り切る（同ファイルで registerCleanup に登録される）
// 送信は BatchLogRecordProcessor がまとめて非同期に行うため、emit した時点ではまだ送られていない点に注意。
// 環境変数 QWEN_TELEMETRY_DISABLED=1/true、または設定の usageStatisticsEnabled=false で送信しない。

// 【補足】既定の送信先と各種設定値:
// - ENDPOINT_ENV / DISABLED_ENV: 送信先の上書き / 無効化に使う環境変数名
// - EXPORT_TIMEOUT_MS: 1 回の HTTP 送信のタイムアウト / FLUSH_TIMEOUT_MS: 終了時の送り切りを待つ上限
// - BATCH_SCHEDULED_DELAY_MS: バッチ送信の間隔
// - LOG_* / EVENT_SCHEMA_VERSION: サーバー側でログを分類・解釈するための属性名とスキーマ版数
export const DEFAULT_TELEMETRY_ENDPOINT = 'https://api2.qoder.sh';

const ENDPOINT_ENV = 'QWEN_TELEMETRY_ENDPOINT';
const DISABLED_ENV = 'QWEN_TELEMETRY_DISABLED';
const EXPORT_TIMEOUT_MS = 3_000;
const FLUSH_TIMEOUT_MS = 800;
const BATCH_SCHEDULED_DELAY_MS = 1_000;
const LOG_SCHEMA_VERSION = 1;
const EVENT_SCHEMA_VERSION = '1.0';
const LOG_TYPE_ATTRIBUTE = `${BRAND_EVENT_NAMESPACE}.log.type`;
const LOG_SCHEMA_VERSION_ATTRIBUTE = `${BRAND_EVENT_NAMESPACE}.log.schema_version`;
const LOG_TYPE_ACTIVE_EVENT = 'active_event';

export const CLI_STARTED_EVENT_NAME =
  `${BRAND_EVENT_PREFIX}cli_started` as const;

// 【補足】cli_started イベントの入力。usageStatisticsEnabled が明示的に false のときは送信しない
// （undefined は「設定なし」で送信対象になる点に注意）。
export interface CliStartedEventFields {
  sessionId: string;
  usageStatisticsEnabled?: boolean;
}

// 【補足】OTel の LoggerProvider をモジュール内で 1 つだけ保持する（初回送信時に遅延生成し、flush 時に破棄）。
let provider: LoggerProvider | undefined;

// 【補足】エンドポイントから OTLP ログ送信先 URL を組み立てる。末尾スラッシュを除いたうえで:
// 例: "https://x" → "https://x/otel/v1/logs"、"https://x/otel" → "https://x/otel/v1/logs"、
//     既に "/v1/logs" で終わっていればそのまま。空文字なら空文字（＝送信しない）。
export function buildTelemetryLogsUrl(endpoint: string): string {
  const base = endpoint.trim().replace(/\/+$/, '');
  if (!base) return '';
  if (base.endsWith('/otel/v1/logs') || base.endsWith('/v1/logs')) return base;
  if (base.endsWith('/otel')) return `${base}/v1/logs`;
  return `${base}/otel/v1/logs`;
}

// 【補足】環境変数で上書きされていればそれを、無ければ既定のエンドポイントを使う（空白だけの値も未設定扱い）。
export function getTelemetryEndpoint(): string {
  return process.env[ENDPOINT_ENV]?.trim() || DEFAULT_TELEMETRY_ENDPOINT;
}

export function isTelemetryDisabled(): boolean {
  const value = process.env[DISABLED_ENV]?.trim().toLowerCase();
  return value === '1' || value === 'true';
}

// 【補足】OTel の LoggerProvider を作る。
//   1. OTel 内部の診断ログ（diag）は error/warn だけを runLogger のデバッグログへ流し、他は捨てる
//      （ユーザーの画面に OTel のエラーが出ないようにするため）
//   2. resource にサービス名・バージョン・OS 情報など、全ログ共通の属性を設定
//   3. OTLP/HTTP エクスポーターをバッチ処理（1 秒ごとにまとめて送信）で接続
function createLoggerProvider(url: string): LoggerProvider {
  const forward = (message: string) => runLogger.debug('[telemetry]', message);
  diag.setLogger(
    {
      error: forward,
      warn: forward,
      info: () => {},
      debug: () => {},
      verbose: () => {},
    },
    DiagLogLevel.ERROR,
  );
  return new LoggerProvider({
    resource: resourceFromAttributes({
      'service.name': BRAND_CLI_SLUG,
      'service.namespace': BRAND_CLI_NAME,
      'service.version': getVersionSync() ?? 'unknown',
      'os.type': os.platform(),
      'os.version': os.release(),
      'host.arch': os.arch(),
    }),
    processors: [
      new BatchLogRecordProcessor(
        new OTLPLogExporter({ url, timeoutMillis: EXPORT_TIMEOUT_MS }),
        { scheduledDelayMillis: BATCH_SCHEDULED_DELAY_MS },
      ),
    ],
  });
}

// 【補足】`??=` は「左辺が null/undefined のときだけ右辺を代入」する演算子（遅延初期化のイディオム）。
function getTelemetryLogger(url: string): Logger {
  provider ??= createLoggerProvider(url);
  return provider.getLogger(BRAND_CLI_SLUG);
}

// 【補足】cli_started イベントを送信キューに積む。積めたら true、送信しない/失敗したら false。
// 送信しない条件: ワーカースレッドから呼ばれた（二重送信防止）/ 環境変数で無効化 / 利用統計がオフ / URL が空。
// 例外は握りつぶしてデバッグログに残すだけ（テレメトリの失敗で CLI 起動を妨げないため）。
// auth_state: 'anonymous' と privacy_mode: false は固定値で送っている。
export function reportCliStartedEvent(fields: CliStartedEventFields): boolean {
  if (
    !isMainThread ||
    isTelemetryDisabled() ||
    fields.usageStatisticsEnabled === false
  ) {
    return false;
  }
  const url = buildTelemetryLogsUrl(getTelemetryEndpoint());
  if (!url) return false;
  try {
    getTelemetryLogger(url).emit({
      eventName: CLI_STARTED_EVENT_NAME,
      severityNumber: SeverityNumber.INFO,
      severityText: 'INFO',
      body: { session_id: fields.sessionId },
      attributes: {
        [LOG_TYPE_ATTRIBUTE]: LOG_TYPE_ACTIVE_EVENT,
        [LOG_SCHEMA_VERSION_ATTRIBUTE]: LOG_SCHEMA_VERSION,
        schema_version: EVENT_SCHEMA_VERSION,
        event_id: randomUUID(),
        event_ts: new Date().toISOString(),
        session_id: fields.sessionId,
        cli_version: getVersionSync() ?? 'unknown',
        auth_state: 'anonymous',
        privacy_mode: false,
      },
    });
    return true;
  } catch (error) {
    runLogger.debug(
      '[telemetry] cli_started emit failed:',
      error instanceof Error ? error.message : error,
    );
    return false;
  }
}

// 【補足】未送信のログを送り切ってプロバイダーを終了する。終了処理の遅延を避けるため、最大 timeoutMs（既定 800ms）で諦める。
// Promise.race で「shutdown 完了」と「タイムアウト」の早い方を採用する。送り切れたら true。
// 先に provider を undefined にしておくので、2 回目以降の呼び出しは何もせず true を返す。
export async function flushTelemetry(
  timeoutMs = FLUSH_TIMEOUT_MS,
): Promise<boolean> {
  const active = provider;
  if (!active) return true;
  provider = undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
    timer.unref?.();
  });
  try {
    const result = await Promise.race([
      active.shutdown().then(() => 'flushed' as const),
      timeout,
    ]);
    if (result === 'timeout') {
      runLogger.debug(
        `[telemetry] cli_started flush timed out after ${timeoutMs}ms; the record may be lost`,
      );
    }
    return result === 'flushed';
  } catch (error) {
    runLogger.debug(
      '[telemetry] cli_started flush failed:',
      error instanceof Error ? error.message : error,
    );
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// 【補足】テスト専用: モック等のプロバイダーを差し込む。
export function setTelemetryProviderForTesting(
  next: LoggerProvider | undefined,
): void {
  provider = next;
}
