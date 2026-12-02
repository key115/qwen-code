/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { resolveManagedRuntimeBrokerBaseUrl } from './managed-runtime-broker-url.js';
import type { ServeOptions } from './types.js';
import {
  HOSTED_HARNESS_WORK_URL_ENV,
  isHostedHarnessCapabilityDigest,
} from './hosted-harness-contract.js';
import { resolveHostedHarnessWorkUrl } from './hosted-harness-work-poll.js';
import { isLoopbackBind } from './loopback-binds.js';

// 【補足】このファイルの役割: `qwen serve --profile hosted-harness` 起動時のオプション組み合わせを検証する。
// Hosted Harness は制御プレーンの背後で動く専用プロファイルなので、ループバック限定・HTTP ブリッジ必須・
// Bearer トークン必須・Web UI/シェル/チャネル/WebSocket トンネル/ブラウザ Origin 不可、といった制約を課し、
// 不正な組み合わせは起動前に例外で拒否する（安全でない公開を防ぐため）。
// 呼び出し元: packages/cli/src/serve/run-qwen-serve.ts と server.ts の validateHostedHarnessProfile()。

const HOSTED_HARNESS_MAX_SESSIONS_ENV = 'QWEN_HOSTED_HARNESS_MAX_SESSIONS';

// 【補足】環境変数 QWEN_HOSTED_HARNESS_MAX_SESSIONS から同時セッション上限を読む。未設定なら undefined（上限なし）。
// 1〜9 桁の正の整数のみ許可（先頭 0 不可）。
export function hostedHarnessMaxSessions(): number | undefined {
  const value = process.env[HOSTED_HARNESS_MAX_SESSIONS_ENV];
  if (value === undefined) return undefined;
  if (!/^[1-9][0-9]{0,8}$/u.test(value))
    throw new Error(
      `${HOSTED_HARNESS_MAX_SESSIONS_ENV} must be a positive integer.`,
    );
  return Number(value);
}

// 【補足】`Omit<ServeOptions, 'workspace'>` は ServeOptions から workspace プロパティを除いた型。
// 検証の流れ: (1) 未実装の実験的モードを拒否 → (2) hosted-harness 以外のプロファイルでハーネス専用オプションが
// 指定されていれば拒否（無ければ何もせず return）→ (3) hosted-harness の必須条件を順に確認 →
// (4) ワークポーリング URL 指定時の追加条件 → (5) 最大セッション数の形式確認。
export function validateHostedHarnessProfile(
  opts: Omit<ServeOptions, 'workspace'>,
): void {
  if (
    opts.experimentalManagedAgents ||
    opts.experimentalManagedRuntimeWorker ||
    opts.experimentalManagedRuntimeAutoLocal ||
    opts.experimentalManagedRuntimeUrl !== undefined ||
    opts.experimentalManagedRuntimeToken !== undefined
  ) {
    throw new Error(
      'Experimental Managed Gateway and Runtime worker modes are not implemented.',
    );
  }
  if (opts.profile !== 'hosted-harness') {
    if (
      opts.managedRuntimeBrokerUrl === undefined &&
      opts.managedRuntimeBrokerToken === undefined &&
      opts.hostedHarnessCapabilityDigest === undefined
    ) {
      return;
    }
    throw new Error('Hosted Harness options require --profile hosted-harness.');
  }
  if (!isLoopbackBind(opts.hostname)) {
    throw new Error('--profile hosted-harness requires a loopback --hostname.');
  }
  if (opts.mode !== 'http-bridge') {
    throw new Error('--profile hosted-harness requires --http-bridge.');
  }
  if (!opts.token?.trim()) {
    throw new Error('--profile hosted-harness requires a bearer token.');
  }
  if (opts.serveWebShell !== false) {
    throw new Error('--profile hosted-harness requires --no-web.');
  }
  if (
    opts.enableSessionShell ||
    opts.channelSelection !== undefined ||
    opts.clientMcpOverWs ||
    opts.cdpTunnelOverWs
  ) {
    throw new Error(
      '--profile hosted-harness does not serve shells, channels, or WebSocket tunnels.',
    );
  }
  if (opts.allowOrigins?.length) {
    throw new Error(
      '--profile hosted-harness does not accept browser origins.',
    );
  }
  if (opts.experimentalPairedEngines) {
    throw new Error(
      '--profile hosted-harness does not pair execution engines.',
    );
  }
  if (
    opts.managedRuntimeBrokerUrl !== undefined ||
    opts.managedRuntimeBrokerToken !== undefined
  ) {
    if (
      !opts.managedRuntimeBrokerUrl ||
      !opts.managedRuntimeBrokerToken?.trim()
    ) {
      throw new Error('Hosted Runtime Broker requires both URL and token.');
    }
    resolveManagedRuntimeBrokerBaseUrl(opts.managedRuntimeBrokerUrl);
  }
  if (
    !opts.hostedHarnessCapabilityDigest ||
    !isHostedHarnessCapabilityDigest(opts.hostedHarnessCapabilityDigest)
  ) {
    throw new Error(
      '--profile hosted-harness requires a sha256 capability digest.',
    );
  }
  const workUrl = process.env[HOSTED_HARNESS_WORK_URL_ENV];
  if (workUrl !== undefined) {
    resolveHostedHarnessWorkUrl(workUrl);
    // Only a pool member may claim, and claims are loaded through this
    // process's own plain loopback listener.
    // 取得（claim）できるのはプールのメンバーだけで、取得した仕事はこのプロセス自身の平文（TLS なし）の
    // ループバックリスナー経由で読み込まれる。そのためインスタンス ID 必須・TLS 不可とする。
    if (process.env['QWEN_HOSTED_HARNESS_INSTANCE_ID'] === undefined)
      throw new Error(
        `${HOSTED_HARNESS_WORK_URL_ENV} requires QWEN_HOSTED_HARNESS_INSTANCE_ID.`,
      );
    if (opts.tlsCert !== undefined)
      throw new Error(`${HOSTED_HARNESS_WORK_URL_ENV} does not support TLS.`);
  }
  hostedHarnessMaxSessions();
}
