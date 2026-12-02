/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ValueType } from '@opentelemetry/api';
import { SERVICE_NAME } from './constants.js';
import { getMeter } from './metrics.js';
import type { EventLoopLagSnapshot } from './event-loop-lag.js';

// 【補足】このファイルの役割: イベントループ遅延（event loop lag）の統計値を OpenTelemetry の
// ObservableGauge として公開する。値の計測自体は event-loop-lag.ts の startEventLoopLagMonitor() が行い、
// ここではその snapshot() をメトリクス収集時に読み出すコールバックを登録するだけ。
// - デーモン用: packages/cli/src/serve/run-qwen-serve.ts → registerDaemonEventLoopLagGauge()
// - ACP 子プロセス用: packages/cli/src/acp-integration/acpAgent.ts → registerAcpEventLoopLagGauge()

const DAEMON_EVENT_LOOP_LAG = `${SERVICE_NAME}.daemon.event_loop.lag`;
const ACP_EVENT_LOOP_LAG = `${SERVICE_NAME}.acp.event_loop.lag`;

// 【補足】同じゲージを二重登録しないためのフラグ（プロセス内で各 1 回だけ）。
let daemonGaugeRegistered = false;
let acpGaugeRegistered = false;

// 【補足】Meter が無い（テレメトリ未初期化）場合は登録に失敗して false のままなので、後で再試行できる。
export function registerDaemonEventLoopLagGauge(
  read: () => EventLoopLagSnapshot,
): void {
  if (daemonGaugeRegistered) return;
  daemonGaugeRegistered = registerEventLoopLagGauge(
    DAEMON_EVENT_LOOP_LAG,
    read,
  );
}

export function registerAcpEventLoopLagGauge(
  read: () => EventLoopLagSnapshot,
): void {
  if (acpGaugeRegistered) return;
  acpGaugeRegistered = registerEventLoopLagGauge(ACP_EVENT_LOOP_LAG, read);
}

// 【補足】1 つのゲージに stat 属性（mean / p50 / p99 / max）を付けて 4 系列を観測する共通処理。
// 読み出しの例外は握りつぶし、メトリクス収集を止めない。
function registerEventLoopLagGauge(
  name: string,
  read: () => EventLoopLagSnapshot,
): boolean {
  const meter = getMeter();
  if (!meter) return false;

  meter
    .createObservableGauge(name, {
      description: 'Event loop lag in milliseconds.',
      unit: 'ms',
      valueType: ValueType.DOUBLE,
    })
    .addCallback((result) => {
      try {
        const snapshot = read();
        result.observe(snapshot.meanMs, { stat: 'mean' });
        result.observe(snapshot.p50Ms, { stat: 'p50' });
        result.observe(snapshot.p99Ms, { stat: 'p99' });
        result.observe(snapshot.maxMs, { stat: 'max' });
      } catch {
        /* no-op */
      }
    });
  return true;
}
