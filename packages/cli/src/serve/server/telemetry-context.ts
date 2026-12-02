/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（qwen serve）の HTTP レスポンスオブジェクト（express の
// Response）に、テレメトリ用の付随情報を Symbol キーで「ぶら下げる」ための型とキーを定義する。
// - telemetry.ts（テレメトリミドルウェア）がここに値を書き込み、
// - access-log.ts（アクセスログ）が getDaemonTelemetryInboundTraceId() で読み出す。
// import を軽量に保つため、express の型以外には依存しない（下記の英語コメント参照）。
// Symbol をプロパティキーに使うのは、他のミドルウェアのプロパティ名と衝突しないようにするため
// （Java でいえば外部から見えない専用フィールドを後付けするイメージ）。

import type { Response } from 'express';

// This module must stay import-light: the access log (inside the serve
// fast-path's pre-listen static closure) reads the captured trace id from
// here, so it cannot reach the telemetry middleware's core import graph.
//
// 日本語
// このモジュールは import を最小限に保つ必要がある: アクセスログ（serve の高速起動パスにおける
// listen 前の静的クロージャ内にある）がここから取得済みトレース ID を読むため、テレメトリ
// ミドルウェアが依存する core の import グラフにまで到達してはならない。
// 【補足】DaemonTelemetryResponseContext は「このリクエストのスパンをどのワークスペースに
// 帰属させるか」を保持する。workspaceCwd は telemetry.ts の setDaemonTelemetryWorkspace() が設定する。
export interface DaemonTelemetryResponseContext {
  workspaceCwd?: string;
}

export const daemonTelemetryResponseContext = Symbol(
  'daemonTelemetryResponseContext',
);

export type TelemetryResponse = Response & {
  [daemonTelemetryResponseContext]?: DaemonTelemetryResponseContext;
};

// The captured caller trace id lives under its own symbol: the presence of
// the telemetry response context doubles as the opt-in gate for
// handler-resolved workspace attribution (see setDaemonTelemetryWorkspace),
// so capturing a trace id must never create it — otherwise a caller merely
// sending a traceparent header would silently change span attribution.
//
// 日本語
// 取得した呼び出し元のトレース ID は専用の Symbol の下に保存する。テレメトリのレスポンス
// コンテキストが「存在すること」自体が、ハンドラー側で解決したワークスペース帰属
// （setDaemonTelemetryWorkspace 参照）を有効にするオプトインのゲートを兼ねているため、
// トレース ID を取得しただけでコンテキストを生成してはならない。さもないと、呼び出し元が
// traceparent ヘッダーを送っただけでスパンの帰属が黙って変わってしまう。
export const daemonInboundTraceIdContext = Symbol(
  'daemonInboundTraceIdContext',
);

export type InboundTraceIdResponse = Response & {
  [daemonInboundTraceIdContext]?: string;
};

/**
 * The caller trace id captured from a valid inbound `traceparent` header,
 * in both telemetry modes. The access log reads it so a request's log line
 * still joins with the caller's logs (or trace backend) with no daemon-side
 * telemetry at all.
 *
 * 日本語
 * 有効な受信 `traceparent` ヘッダー（W3C Trace Context）から取得した呼び出し元のトレース ID。
 * テレメトリのどちらのモードでも取得される。アクセスログがこれを読むことで、デーモン側の
 * テレメトリが一切無効でも、リクエストのログ行を呼び出し元のログ（またはトレース基盤）と
 * 突き合わせられる。
 *
 * 【補足】access-log.ts から呼ばれる。未設定なら undefined。try/catch は、テスト用の偽 Response
 * などでプロパティアクセスが例外を投げてもアクセスログを壊さないための防御。【推測】
 */
export function getDaemonTelemetryInboundTraceId(
  res: Response,
): string | undefined {
  try {
    return (res as InboundTraceIdResponse)[daemonInboundTraceIdContext];
  } catch {
    return undefined;
  }
}
