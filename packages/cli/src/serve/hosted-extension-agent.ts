/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type {
  ManagedExtensionApplyCommand,
  ManagedExtensionPin,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-package.js';
import {
  parsePublicChildExtensionAgent,
  type PublicChildExtensionAgent,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-operations.js';
import {
  assertManagedSessionDurableRef,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';

// 【補足】このファイルの役割: 拡張機能（extension）が提供するエージェントを
// 「公開子セッション（public child）」として起動するときのバインディング情報を
// 検証・構築する小さなヘルパー群。
// - parseHostedChildExtensionAgent: セッション作成リクエスト本文の
//   publicChildExtensionAgent を検証する（packages/cli/src/serve/hosted-harness-session/session-open.ts）
// - hostedChildExtensionApplyCommand: 子セッションの拡張機能選択を適用する初期コマンドを作る
//   （session-open.ts と hosted-harness-session/configuration-routes.ts から呼ばれる）
// コマンド ID は入力から決定的に導出されるため、同じ子セッションの再起動・再試行でも
// 同じ ID になり、拡張機能の適用が二重に行われない（冪等性）。

// 【補足】子エージェントの定義（extensionAgent）と、その元になった拡張機能設定バンドルの
// 参照（effectiveConfigRef）の組。
export interface HostedChildExtensionAgent {
  readonly extensionAgent: PublicChildExtensionAgent;
  readonly effectiveConfigRef: ManagedSessionDurableRef;
}

// 【補足】外部入力（unknown）を厳密に検証して型付きの値に変換する。
// - undefined なら「バインディング無し」として undefined を返す
// - キーがちょうど effectiveConfigRef と extensionAgent の 2 つであることを要求（余分なキーも拒否）
// - effectiveConfigRef が設定バンドル（schemaVersion 1）を指し、その digest が
//   extensionAgent.bundleRef.digest と一致することを確認する（親のバインディングとの整合性）
// 不正なら例外を投げる。
export function parseHostedChildExtensionAgent(
  value: unknown,
): HostedChildExtensionAgent | undefined {
  if (value === undefined) return undefined;
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(',') !== 'effectiveConfigRef,extensionAgent'
  )
    throw new Error('Invalid child extension binding.');
  const fields = value as Record<string, ManagedSessionJsonValue>;
  const effectiveConfigRef = assertManagedSessionDurableRef(
    fields['effectiveConfigRef'],
    'child extension source',
  );
  const extensionAgent = parsePublicChildExtensionAgent(
    fields['extensionAgent'],
  );
  if (
    effectiveConfigRef.kind !== 'managed-extension-config-bundle' ||
    effectiveConfigRef.schemaVersion !== 1 ||
    effectiveConfigRef.digest !== extensionAgent.bundleRef.digest
  )
    throw new Error(
      'Child extension source does not match its parent binding.',
    );
  return { extensionAgent, effectiveConfigRef };
}

// 【補足】sessionId と設定ソースの digest から決定的な UUID 文字列を作る。
// SHA-256 の先頭 16 バイトを取り、bytes[6] の上位 4 ビットをバージョン 5、
// bytes[8] の上位 2 ビットを RFC 4122 バリアント（10xx）に設定して、
// UUIDv5 と同じ形式（8-4-4-4-12 の 16 進表記）に整形している
// （本物の UUIDv5 は SHA-1 + 名前空間を使うので、形式だけを合わせたもの）。
export function hostedChildExtensionCommandId(
  sessionId: string,
  sourceDigest: string,
): string {
  const bytes = createHash('sha256')
    .update(`managed-extension-child:${sessionId}:${sourceDigest}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// 【補足】子セッションの初回拡張機能適用コマンドを組み立てる。expectedRevision: 0 は
// 「まだ一度も選択が適用されていない状態」からの適用であることを示す楽観的排他の条件。
// actorKey もセッション ID から決定的に導出される。
export function hostedChildExtensionApplyCommand(
  sessionId: string,
  sourceDigest: string,
  extensions: readonly ManagedExtensionPin[],
): ManagedExtensionApplyCommand {
  return {
    operationId: hostedChildExtensionCommandId(sessionId, sourceDigest),
    actorKey: createHash('sha256')
      .update(`managed-extension-child:${sessionId}`)
      .digest('hex'),
    expectedRevision: 0,
    extensions,
  };
}
