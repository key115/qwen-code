/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ExportResult } from '@opentelemetry/core';
import { ExportResultCode } from '@opentelemetry/core';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-base';
import type {
  ReadableLogRecord,
  LogRecordExporter,
} from '@opentelemetry/sdk-logs';
import type {
  ResourceMetrics,
  PushMetricExporter,
} from '@opentelemetry/sdk-metrics';
import { AggregationTemporality } from '@opentelemetry/sdk-metrics';
import { safeJsonStringify } from '../utils/safeJsonStringify.js';

// 【補足】このファイルの役割: OpenTelemetry のトレース（スパン）・ログ・メトリクスを、OTLP コレクターへ送る代わりに
// ローカルファイルへ JSON で追記するエクスポーター（exporter）群。設定 telemetry.outfile
// （または QWEN_TELEMETRY_OUTFILE / --telemetry-outfile）が指定されたときに
// packages/core/src/telemetry/sdk-impl.ts で生成される。デバッグやオフラインでの確認用。

// 【補足】3 種類のエクスポーターに共通する基底クラス。追記モード（flags: 'a'）の書き込みストリームを持ち、
// データを整形済み JSON（インデント 2）+ 改行に変換する。
class FileExporter {
  protected writeStream: fs.WriteStream;

  constructor(filePath: string) {
    // Telemetry is best-effort and must never crash the process. Ensure the
    // parent directory exists (the outfile may be a relative path resolved
    // against a cwd that lacks it), and attach an `error` handler so an open or
    // write failure (missing/read-only dir, EACCES) is absorbed instead of
    // surfacing as an unhandled stream `error` event that takes down the agent.
    //
    // 日本語
    // テレメトリはベストエフォートであり、決してプロセスをクラッシュさせてはならない。親ディレクトリの存在を
    // 保証し（出力ファイルは、そのディレクトリが無い cwd を基準に解決される相対パスかもしれない）、
    // `error` ハンドラーを付けて、オープンや書き込みの失敗（ディレクトリが無い/読み取り専用、EACCES）を
    // 吸収する。そうしないと、処理されないストリームの `error` イベントとして表面化しエージェントを落としてしまう。
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
    } catch {
      // Directory could not be created; the stream error handler below will
      // absorb the resulting open failure.
      // ディレクトリを作成できなかった。結果として起きるオープン失敗は下のストリームの error ハンドラーが吸収する。
    }
    this.writeStream = fs.createWriteStream(filePath, { flags: 'a' });
    this.writeStream.on('error', () => {
      // Swallow telemetry file errors — exporters report failures through the
      // ExportResult callback; an unhandled `error` event would crash Node.
      // テレメトリのファイルエラーは握りつぶす — エクスポーターは失敗を ExportResult コールバックで報告する。
      // 処理されない `error` イベントは Node をクラッシュさせてしまう。
      // 【補足】Node の EventEmitter は 'error' イベントにリスナーが無いと例外を投げる仕様。
    });
  }

  // 【補足】safeJsonStringify は循環参照があっても例外を投げずに文字列化するユーティリティ。
  protected serialize(data: unknown): string {
    return safeJsonStringify(data, 2) + '\n';
  }

  shutdown(): Promise<void> {
    return new Promise((resolve) => {
      this.writeStream.end(resolve);
    });
  }
}

// 【補足】スパン（トレース）用。バッチで渡されたスパンをまとめて 1 回の write で追記し、
// 書き込み完了コールバックで成功/失敗を resultCallback に返す。
// `extends ... implements ...` は Java と同じく、クラス継承とインターフェース実装を同時に行う構文。
export class FileSpanExporter extends FileExporter implements SpanExporter {
  export(
    spans: ReadableSpan[],
    resultCallback: (result: ExportResult) => void,
  ): void {
    const data = spans.map((span) => this.serialize(span)).join('');
    this.writeStream.write(data, (err) => {
      resultCallback({
        code: err ? ExportResultCode.FAILED : ExportResultCode.SUCCESS,
        error: err || undefined,
      });
    });
  }
}

// 【補足】ログレコード用。仕組みは FileSpanExporter と同じ。
export class FileLogExporter extends FileExporter implements LogRecordExporter {
  export(
    logs: ReadableLogRecord[],
    resultCallback: (result: ExportResult) => void,
  ): void {
    const data = logs.map((log) => this.serialize(log)).join('');
    this.writeStream.write(data, (err) => {
      resultCallback({
        code: err ? ExportResultCode.FAILED : ExportResultCode.SUCCESS,
        error: err || undefined,
      });
    });
  }

  async forceFlush(): Promise<void> {
    // Writes go through the stream callback above; nothing extra to flush.
    // 書き込みは上のストリームコールバックを通して行われるので、追加でフラッシュするものは無い。
  }
}

// 【補足】メトリクス用。PeriodicExportingMetricReader から周期的に呼ばれ、ResourceMetrics 全体を 1 件として追記する。
// 集計の時間的性質（temporality）は CUMULATIVE（開始からの累積値）を指定する。
export class FileMetricExporter
  extends FileExporter
  implements PushMetricExporter
{
  export(
    metrics: ResourceMetrics,
    resultCallback: (result: ExportResult) => void,
  ): void {
    const data = this.serialize(metrics);
    this.writeStream.write(data, (err) => {
      resultCallback({
        code: err ? ExportResultCode.FAILED : ExportResultCode.SUCCESS,
        error: err || undefined,
      });
    });
  }

  getPreferredAggregationTemporality(): AggregationTemporality {
    return AggregationTemporality.CUMULATIVE;
  }

  async forceFlush(): Promise<void> {
    return Promise.resolve();
  }
}
