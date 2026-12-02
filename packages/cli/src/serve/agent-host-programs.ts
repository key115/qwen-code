/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview This daemon's programs as an Agent Host.
 *
 * The Host heartbeat and `GET …/hosts/service` both read the probe; it is
 * cached by `probeAgentPrograms` (60 s), so a CLI installed after the join
 * shows up on a later heartbeat without a restart.
 *
 * 日本語
 * Agent Host としてのこのデーモンが提供できるプログラム（外部エージェント CLI）。
 *
 * Host のハートビートと `GET …/hosts/service` の両方がこのプローブ（検出結果）を読む。
 * 結果は `probeAgentPrograms` によって 60 秒キャッシュされるため、参加（join）後にインストールした
 * CLI も再起動なしで後続のハートビートに現れる。
 *
 * 【補足】このファイルの役割: session-agents/program-probe.ts の検出処理への薄いラッパー。
 * 利用元: agent-host-client.ts（ハートビート送信）、routes/agent-host-connection.ts、
 * routes/workspace-agents.ts（availablePrograms で利用可能なものだけ抽出）。
 */

import type {
  HostProgramProbe,
  SessionAgentProgram,
} from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import { probeAgentPrograms } from './session-agents/program-probe.js';

export function getHostProgramProbe(): Promise<HostProgramProbe[]> {
  return probeAgentPrograms();
}

// 【補足】プローブ結果のうち available（実行可能と検出された）なものだけを残し、プログラム識別子に変換する。
export function availablePrograms(
  probes: readonly HostProgramProbe[],
): SessionAgentProgram[] {
  return probes
    .filter((probe) => probe.available)
    .map((probe) => probe.program);
}
