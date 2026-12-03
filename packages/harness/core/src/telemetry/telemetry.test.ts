/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SeverityNumber } from '@opentelemetry/api-logs';
import {
  BatchLogRecordProcessor,
  InMemoryLogRecordExporter,
  LoggerProvider,
} from '@opentelemetry/sdk-logs';
import { BRAND_EVENT_NAMESPACE, BRAND_EVENT_PREFIX } from '../config/brand.js';
import {
  CLI_STARTED_EVENT_NAME,
  DEFAULT_TELEMETRY_ENDPOINT,
  buildTelemetryLogsUrl,
  flushTelemetry,
  getTelemetryEndpoint,
  isTelemetryDisabled,
  reportCliStartedEvent,
  setTelemetryProviderForTesting,
} from './telemetry.js';

// 【補足】このファイルの役割: 匿名の起動テレメトリ（CLI が起動したことを 1 件だけ送る利用統計）のテスト。
// telemetry.ts は OpenTelemetry（OTel: ログ・メトリクスなどの標準仕様）のログ API で 'cli_started' イベントを作り、
// OTLP/HTTP 形式で <エンドポイント>/otel/v1/logs に送る。主な検証観点:
//   - 送信先 URL の組み立てと、環境変数 QWEN_TELEMETRY_ENDPOINT による上書き
//   - 無効化の条件（QWEN_TELEMETRY_DISABLED、利用統計の設定オフ、ワーカースレッド）
//   - 送る内容が匿名であること（user_id や認証ヘッダーを含まない）
//   - 送信失敗・タイムアウトが CLI の起動を妨げないこと
// 【補足】テスト名（describe / it の文字列）は中国語で書かれている。各テストの上に日本語訳を付けた。

// 【補足】isMainThread を getter 付きでモックし、テストの途中で mocks.isMainThread を書き換えて
// 「ワーカースレッドから呼ばれた」状況を作れるようにしている（ESM の import は値の差し替えができないため）。
const mocks = vi.hoisted(() => ({ isMainThread: true, debug: vi.fn() }));
vi.mock('node:worker_threads', () => ({
  get isMainThread() {
    return mocks.isMainThread;
  },
}));
vi.mock('../utils/runLogger.js', () => ({ runLogger: { debug: mocks.debug } }));

// 【補足】実際の HTTP 送信の代わりに、ログレコードをメモリに貯める LoggerProvider を差し込むヘルパー。
// delayMs を指定すると、エクスポート（送信）完了をわざと遅らせ、「送信中」の状態を再現できる。
// BatchLogRecordProcessor はレコードをまとめて送る本番と同じ処理器なので、flush の挙動も本番に近い。
function installRecordingProvider(delayMs = 0): InMemoryLogRecordExporter {
  const sink = new InMemoryLogRecordExporter();
  setTelemetryProviderForTesting(
    new LoggerProvider({
      processors: [
        new BatchLogRecordProcessor({
          export: (records, callback) => {
            setTimeout(() => sink.export(records, callback), delayMs);
          },
          shutdown: () => Promise.resolve(),
        }),
      ],
    }),
  );
  return sink;
}

// 【補足】各テスト後に送信を終わらせ、差し込んだプロバイダー・スレッド判定・環境変数を元に戻す。
afterEach(async () => {
  await flushTelemetry();
  setTelemetryProviderForTesting(undefined);
  mocks.isMainThread = true;
  mocks.debug.mockClear();
  vi.unstubAllEnvs();
});

// 【補足】describe 名の訳: 「匿名の起動報告」
describe('匿名启动上报', () => {
  // 【補足】テスト名の訳: 「エンドポイント %s の連結」。ベース URL から OTLP ログの送信先 URL を作る規則:
  // 末尾の '/' は無視し、パスが無ければ '/otel/v1/logs' を、'/otel' までなら '/v1/logs' を補う。
  // 既に '/v1/logs' で終わっていればそのまま使う。空白だけなら空文字（送信先なし）。
  it.each([
    ['https://h', 'https://h/otel/v1/logs'],
    ['https://h/', 'https://h/otel/v1/logs'],
    ['https://h/otel', 'https://h/otel/v1/logs'],
    ['https://h/v1/logs', 'https://h/v1/logs'],
    ['https://h/otel/v1/logs', 'https://h/otel/v1/logs'],
    ['   ', ''],
  ])('拼接端点 %s', (endpoint, expected) => {
    expect(buildTelemetryLogsUrl(endpoint)).toBe(expected);
  });

  // 【補足】訳: 「既定のエンドポイントを使い、プロセス（環境変数）による上書きを許す」。
  // 環境変数が空なら既定値、値があれば前後の空白を除いて使う。
  it('使用默认端点并允许进程覆盖', () => {
    vi.stubEnv('QWEN_TELEMETRY_ENDPOINT', '');
    expect(getTelemetryEndpoint()).toBe(DEFAULT_TELEMETRY_ENDPOINT);
    vi.stubEnv('QWEN_TELEMETRY_ENDPOINT', ' http://127.0.0.1:4318 ');
    expect(getTelemetryEndpoint()).toBe('http://127.0.0.1:4318');
  });

  // 【補足】訳: 「無効化スイッチ %j なら送信しない」。'1' / 'true'（大文字小文字・前後空白は無視）で無効化され、
  // reportCliStartedEvent は false を返し、1 件も記録されない。
  it.each(['1', 'true', 'TRUE', ' 1 '])('禁用开关 %j 不发送', async (value) => {
    const sink = installRecordingProvider();
    vi.stubEnv('QWEN_TELEMETRY_DISABLED', value);
    expect(isTelemetryDisabled()).toBe(true);
    expect(reportCliStartedEvent({ sessionId: 'session-1' })).toBe(false);
    await flushTelemetry();
    expect(sink.getFinishedLogRecords()).toHaveLength(0);
  });

  // 【補足】訳: 「無効化に当たらない値 %j」。'0' / 'false' / 空文字では無効化されない。
  it.each(['0', 'false', ''])('非禁用值 %j', (value) => {
    vi.stubEnv('QWEN_TELEMETRY_DISABLED', value);
    expect(isTelemetryDisabled()).toBe(false);
  });

  // 【補足】訳: 「利用統計の設定が明示的にオフなら送信しない」（settings の usageStatisticsEnabled: false）。
  it('统计设置显式关闭时不发送', async () => {
    const sink = installRecordingProvider();
    expect(
      reportCliStartedEvent({
        sessionId: 'session-1',
        usageStatisticsEnabled: false,
      }),
    ).toBe(false);
    await flushTelemetry();
    expect(sink.getFinishedLogRecords()).toHaveLength(0);
  });

  // 【補足】訳: 「ワーカー（worker スレッド）からは送信しない」。起動イベントがスレッドごとに重複送信されるのを防ぐ。
  it('worker 不发送', async () => {
    const sink = installRecordingProvider();
    mocks.isMainThread = false;
    expect(reportCliStartedEvent({ sessionId: 'session-1' })).toBe(false);
    await flushTelemetry();
    expect(sink.getFinishedLogRecords()).toHaveLength(0);
  });

  // 【補足】訳: 「匿名イベントを送信し、送信中（in-flight）のエクスポートの完了を待つ」。
  // 送信を 20ms 遅らせても flushTelemetry() が完了まで待って true を返すこと、そしてレコードの中身を検証する:
  //   - イベント名は '<ブランド接頭辞>cli_started'、重要度は INFO、本文は session_id だけ
  //   - 属性に log.type / schema_version / auth_state: 'anonymous' / privacy_mode: false などが付く
  //   - event_id は UUID 形式（36 文字）、event_ts は文字列
  //   - user_id は含まない（匿名であることの保証）
  it('发送匿名事件并等待在途导出', async () => {
    vi.stubEnv('QWEN_TELEMETRY_DISABLED', '');
    const sink = installRecordingProvider(20);
    expect(reportCliStartedEvent({ sessionId: 'session-1' })).toBe(true);
    await expect(flushTelemetry()).resolves.toBe(true);
    const records = sink.getFinishedLogRecords();
    expect(records).toHaveLength(1);
    const [record] = records;
    expect(record.eventName).toBe(CLI_STARTED_EVENT_NAME);
    expect(record.eventName).toBe(`${BRAND_EVENT_PREFIX}cli_started`);
    expect(record.severityNumber).toBe(SeverityNumber.INFO);
    expect(record.body).toEqual({ session_id: 'session-1' });
    expect(record.attributes).toMatchObject({
      [`${BRAND_EVENT_NAMESPACE}.log.type`]: 'active_event',
      [`${BRAND_EVENT_NAMESPACE}.log.schema_version`]: 1,
      schema_version: '1.0',
      session_id: 'session-1',
      auth_state: 'anonymous',
      privacy_mode: false,
    });
    expect(record.attributes['event_id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(record.attributes['event_ts']).toEqual(expect.any(String));
    expect(record.attributes).not.toHaveProperty('user_id');
  });

  // 【補足】訳: 「flush がタイムアウトしたら false を返し、ローカルの診断ログを残す」。
  // 送信に 30ms かかるところをタイムアウト 1ms で flush し、終了処理が送信待ちで長引かないことを確認する。
  it('flush 超时返回 false 并记录本地诊断', async () => {
    installRecordingProvider(30);
    reportCliStartedEvent({ sessionId: 'session-1' });
    await expect(flushTelemetry(1)).resolves.toBe(false);
    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('flush timed out'),
    );
  });

  // 【補足】訳: 「送信に失敗しても起動処理に例外を投げない」。ロガー取得が例外を投げても false を返すだけ。
  it('发送失败不向启动路径抛错', () => {
    setTelemetryProviderForTesting({
      getLogger: () => {
        throw new Error('unavailable');
      },
    } as unknown as LoggerProvider);
    expect(reportCliStartedEvent({ sessionId: 'session-1' })).toBe(false);
    setTelemetryProviderForTesting(undefined);
  });

  // 【補足】訳: 「shutdown（終了処理）が失敗したら false を返す」（例外にはしない）。
  it('shutdown 失败返回 false', async () => {
    setTelemetryProviderForTesting({
      shutdown: async () => {
        throw new Error('unavailable');
      },
    } as unknown as LoggerProvider);
    await expect(flushTelemetry()).resolves.toBe(false);
  });

  // 【補足】訳: 「本物の OTLP HTTP リクエストはローカルの受信側にだけ送られ、認証情報を含まない」。
  // テスト用 HTTP サーバーを立て、環境変数でエンドポイントをそこに向けて実際に送信させる。
  // 受信したリクエストに authorization ヘッダーが無いこと、本文（resourceLogs → scopeLogs → logRecords の
  // 入れ子構造）にレコードが 1 件だけあり、'qwen_cli_started' と 'anonymous' を含むことを確認する。
  it('真实 OTLP HTTP 请求只发送到本地接收端且不带认证', async () => {
    let received:
      | { headers: Record<string, unknown>; body: string }
      | undefined;
    const server = createServer((request, response) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => {
        body += chunk;
      });
      request.on('end', () => {
        received = { headers: request.headers, body };
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{}');
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    try {
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('missing port');
      vi.stubEnv('QWEN_TELEMETRY_ENDPOINT', `http://127.0.0.1:${address.port}`);
      vi.stubEnv('QWEN_TELEMETRY_DISABLED', '');
      expect(reportCliStartedEvent({ sessionId: 'session-http' })).toBe(true);
      await expect(flushTelemetry()).resolves.toBe(true);
      expect(received).toBeDefined();
      expect(received!.headers).not.toHaveProperty('authorization');
      const payload = JSON.parse(received!.body);
      const records = payload.resourceLogs.flatMap(
        (resource: { scopeLogs: Array<{ logRecords: unknown[] }> }) =>
          resource.scopeLogs.flatMap((scope) => scope.logRecords),
      );
      expect(records).toHaveLength(1);
      expect(JSON.stringify(records)).toContain('qwen_cli_started');
      expect(JSON.stringify(records)).toContain('anonymous');
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});
