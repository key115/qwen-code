/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP（Agent Client Protocol）ブリッジが ACP 子プロセス
// （`qwen --acp` で起動されるエージェント本体）と最初に交わす initialize ハンドシェイクを扱う。
// - createChannelInitializeRequest(): ブリッジ側が「自分は何をサポートしているか」を `_meta` と
//   clientCapabilities に詰めた InitializeRequest を作る。
// - negotiateChannelCapabilities(): 子プロセスからの InitializeResponse を読み、双方が合意できた
//   拡張機能（active-work ハートビート、チャネル生存確認、セッション退役レシート等）を決める。
// 呼び出し元: packages/acp-bridge/src/channel-startup.ts（子プロセス起動直後の initialize 処理）。
// ここでの「channel」は ACP 子プロセスとの 1 本の通信路（AcpChannel）を指す。
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import type {
  InitializeRequest,
  InitializeResponse,
} from '@agentclientprotocol/sdk';
import { PRIVATE_PARENT_CAPABILITY_META_KEY } from '@qwen-code/qwen-code-core';
import {
  ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_HOLD_CATEGORIES,
  CHANNEL_LIVENESS_META_KEY,
  SESSION_RETIREMENT_RECEIPT_META_KEY,
  CHANNEL_LIVENESS_VERSION,
  CHANNEL_STARTUP_PROFILE_META_KEY,
  CHANNEL_STARTUP_PROFILE_VERSION,
  clampActiveWorkIntervalMs,
  type ActiveWorkHoldCategory,
} from './bridgeTypes.js';
import {
  EXTERNAL_TOOL_GUARD_READY_META_KEY,
  EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
} from './externalToolGuard.js';
import {
  MOD_ROWS_CLIENT_CAPABILITY,
  WEB_SHELL_MOD_ROW_SITES,
} from './status.js';

// 【補足】ハンドシェイクの結果として合意された機能。activeWork が undefined なら
// 子プロセスはハートビート非対応（または版が不一致）とみなす。
interface NegotiatedChannelCapabilities {
  activeWork?: {
    intervalMs: number;
    categories: readonly ActiveWorkHoldCategory[];
  };
  channelLiveness: boolean;
  retirementReceipts: boolean;
}

// 【補足】型ガード（type guard）。戻り値型 `value is Record<...>` により、true の分岐内では
// TypeScript が value をオブジェクトとして扱える（Java の instanceof 後のキャストを自動で行うイメージ）。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】ACP の InitializeRequest を組み立てる。
// - privateParentCapability: 子プロセスが「親（このブリッジ）からの正規の接続」だと検証するための
//   秘密の能力トークン。`_meta` の PRIVATE_PARENT_CAPABILITY_META_KEY に載せる。
// - delegateReadTextFileToClient: true のとき、子プロセスのファイル読み取り（fs/read_text_file）を
//   ブリッジ側に委譲させる。書き込み（writeTextFile）は常にブリッジ経由。
// `_meta` は ACP 標準外の拡張情報を載せる入れ物で、各キーの値に版番号 `v` を持たせて
// 将来の互換性を確保している。
export function createChannelInitializeRequest(
  privateParentCapability: string,
  delegateReadTextFileToClient: boolean,
): InitializeRequest {
  return {
    protocolVersion: PROTOCOL_VERSION,
    _meta: {
      [SESSION_RETIREMENT_RECEIPT_META_KEY]: 1,
      [ACTIVE_WORK_HEARTBEAT_META_KEY]: {
        v: ACTIVE_WORK_HEARTBEAT_VERSION,
        intervalMs: ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
        categories: [...ACTIVE_WORK_HOLD_CATEGORIES],
      },
      [CHANNEL_STARTUP_PROFILE_META_KEY]: {
        v: CHANNEL_STARTUP_PROFILE_VERSION,
      },
      [CHANNEL_LIVENESS_META_KEY]: {
        v: CHANNEL_LIVENESS_VERSION,
      },
      [PRIVATE_PARENT_CAPABILITY_META_KEY]: privateParentCapability,
    },
    clientCapabilities: {
      _meta: {
        'qwen.goalProposals': true,
        'qwen.mcpAppHost': true,
        [MOD_ROWS_CLIENT_CAPABILITY]: WEB_SHELL_MOD_ROW_SITES,
      },
      fs: {
        readTextFile: delegateReadTextFileToClient,
        writeTextFile: true,
      },
    },
    clientInfo: { name: 'qwen-serve-bridge', version: '0' },
  };
}

// 【補足】子プロセスの InitializeResponse から合意済み機能を取り出す。
// 1. requireExternalToolGuard が true なら、外部ツールガードの準備完了応答（ack）を必須とし、
//    無ければ例外で起動を失敗させる（ガード無しでツールが動く状態を防ぐセキュリティ上の措置）。
// 2. active-work ハートビートは版 `v` が一致した場合のみ有効化し、間隔とカテゴリを決める。
// 3. retirementReceipts / channelLiveness は子プロセスが同じ版を広告した場合のみ true。
export function negotiateChannelCapabilities(
  response: InitializeResponse,
  requireExternalToolGuard: boolean,
): NegotiatedChannelCapabilities {
  if (requireExternalToolGuard) {
    const guardAck = response._meta?.[EXTERNAL_TOOL_GUARD_READY_META_KEY];
    if (guardAck !== EXTERNAL_TOOL_GUARD_REQUIRED_VALUE) {
      throw new Error(
        `ACP child did not acknowledge the required external tool guard (received: ${JSON.stringify(guardAck)}).`,
      );
    }
  }
  let activeWork: NegotiatedChannelCapabilities['activeWork'];
  const activeWorkCapability = isRecord(response._meta)
    ? response._meta[ACTIVE_WORK_HEARTBEAT_META_KEY]
    : undefined;
  if (
    isRecord(activeWorkCapability) &&
    activeWorkCapability['v'] === ACTIVE_WORK_HEARTBEAT_VERSION
  ) {
    const advertised = activeWorkCapability['categories'];
    // Take the child's cadence rather than demanding it match ours,
    // but clamp it: an out-of-range value would either flood the
    // transport or make the freshness grade meaningless.
    //
    // 日本語
    // こちらの間隔と一致することを要求せず子プロセスの送信間隔（cadence）を採用するが、
    // 範囲内に丸める（clamp）。範囲外の値は通信路を溢れさせるか、鮮度判定（freshness grade）を
    // 無意味にしてしまうため。
    // 【補足】カテゴリは、ブリッジが知っているもの（ACTIVE_WORK_HOLD_CATEGORIES）と子が広告したものの
    // 積集合だけを採用する。未知のカテゴリは無視される。
    activeWork = {
      intervalMs: clampActiveWorkIntervalMs(activeWorkCapability['intervalMs']),
      categories: Array.isArray(advertised)
        ? ACTIVE_WORK_HOLD_CATEGORIES.filter((category) =>
            advertised.includes(category),
          )
        : [],
    };
  }
  const channelLivenessCapability = isRecord(response._meta)
    ? response._meta[CHANNEL_LIVENESS_META_KEY]
    : undefined;
  return {
    activeWork,
    retirementReceipts:
      response._meta?.[SESSION_RETIREMENT_RECEIPT_META_KEY] === 1,
    channelLiveness:
      isRecord(channelLivenessCapability) &&
      channelLivenessCapability['v'] === CHANNEL_LIVENESS_VERSION,
  };
}
