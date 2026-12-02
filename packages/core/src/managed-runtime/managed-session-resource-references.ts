/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MANAGED_SESSION_DOMAINS,
  assertManagedSessionDurableRef,
  parseManagedSessionRecordJson,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from './managed-session-records.js';
import { decodeChannelInputEnvelope } from './managed-channel-operations.js';
import { decodeChildLaunchEnvelope } from './managed-child-operations.js';
import { tryParseHarnessCheckpointV1 } from './managed-harness-checkpoint.js';
import {
  CHECKPOINT_HISTORY_KIND,
  checkpointHistoryPage,
  checkpointStorageBody,
  isPagedHarnessCheckpoint,
} from './managed-checkpoint-history.js';
import {
  HOSTED_RECOVERY_RESOURCE_KINDS,
  hostedRecoveryReferences,
  parseHostedRecoveryResource,
} from './hosted-recovery-records.js';
import {
  MANAGED_MESSAGE_CHUNKS_KIND,
  managedMessageChunkParts,
} from './managed-message-chunks.js';
import {
  MANAGED_TOOL_RESULT_KINDS,
  parseToolResultManifestBytes,
} from './managed-tool-result.js';

// 【補足】このファイルの役割: マネージドセッションの resource（内容アドレスで保存された JSON/バイナリ）が
// 内部で参照している「他の resource への参照（durable ref）」を列挙する。resource 間の依存グラフの辺を
// 求めるためのもので、ジャーナルのスナップショット作成やセッションの書き出し時に、参照先の resource も
// 漏れなく含める（到達可能性の計算）ために使われる。
// 呼び出し元: local-managed-journal-snapshot.ts、local-managed-session-writer.ts。
// 方針: スキーマで宣言された位置だけを辿り、ユーザー由来の不透明な JSON 内の ref らしき値は解釈しない
// （任意データを誤って参照と見なして依存を偽装されないようにするため）。

// Paths are the ref positions declared by each resource schema. Opaque input,
// tool arguments/results, replyContext and message Parts are never traversed.
//
// 日本語
// パスは各リソーススキーマが宣言した参照（ref）の位置。不透明な入力、ツールの引数/結果、
// replyContext、メッセージの Parts は決して辿らない。
// 【補足】パス記法: `.` で区切ってフィールドを辿り、`*` は配列の全要素を意味する
// （例: 'segments.*.contentRef' は segments 配列の各要素の contentRef）。
// キーは resource の kind（'managed-<domain>' など）。
const RESOURCE_REF_PATHS: Readonly<Record<string, readonly string[]>> = {
  'managed-tool_stage': ['inputRef', 'permissionRef', 'resultRef'],
  'managed-history_maintenance': [
    'requestRef',
    'candidateRef',
    'modelStatsRef',
  ],
  'managed-mcp_configuration': ['catalogRef'],
  'managed-mcp_operation': ['argsRef', 'resultRef'],
  'managed-hook_registration': ['catalogRef'],
  'managed-hook_execution': ['planRef', 'inputRef', 'resultRef'],
  'managed-monitor_run': [
    'commandRef',
    'startReceiptRef',
    'outputRef',
    'lastObservationRef',
  ],
  'managed-child_run': [
    'commandRef',
    'startReceiptRef',
    'outputRef',
    'inputRef',
    'resultRef',
    'terminalReceiptRef',
  ],
  'managed-child_acceptance': ['contentRef', 'terminalReceiptRef'],
  'managed-channel_route': ['policyRef'],
  'managed-channel_delivery': [
    'contentRef',
    'segments.*.contentRef',
    'segments.*.receipt.proofRef',
  ],
  'managed-schedule': ['promptRef'],
  'managed-automation_run': ['gateOutputRef'],
  'managed-session_message': ['contentRef'],
  'managed-session_command': ['argsRef', 'replyRef'],
  'managed-team_task': ['descriptionRef', 'metadataRef'],
  'managed-team_message': ['contentRef'],
  'managed-team_plan': ['planRef', 'feedbackRef'],
  'managed-definition': [
    'sessionSkillsRef',
    'agentDefinition.instructionsRef',
    'agentDefinition.skillsRef',
    'publicChildExtensionAgent.effectiveConfigRef',
    'publicChildExtensionAgent.extensionAgent.bundleRef',
    'publicChildExtensionAgent.extensionAgent.contributionsRef',
  ],
  'managed-action-options': [
    'definitionRef',
    'rootSnapshotRef',
    'assistantRef',
    'inputRef',
    'continuationRef',
    'calls.*.inputRef',
    'calls.*.definitionRef',
  ],
  'managed-hook-plan': ['messagesRef'],
  'managed-hook-message-chunks': ['parts.*'],
  'managed-tool-outcome-chunks': ['parts.*'],
  'managed-tool-outcome': ['manifestRef', 'envelope.capture.manifest'],
  'managed-config_install': [
    'previousBundleRef',
    'restoresBundleRef',
    'bundleRef',
    'rootSnapshotRef',
    'stageAckRefs.*',
    'enableAckRefs.*',
  ],
  'managed-extension-config-bundle': ['packages.*.contributionsRef'],
  'managed-extension-contributions': ['parts.*'],
};

// 【補足】ハーネスのチェックポイント（'managed-checkpoint'）内で ref を持つ位置。
// `as const` で各要素を文字列リテラル型の読み取り専用タプルとして固定している。
const CHECKPOINT_REF_PATHS = [
  'resume.apiHistoryRef',
  'resume.fileHistoryRef',
  'resume.artifactRef',
  'resume.goalRecordsRef',
  'resume.goalCheckpointWindowRef',
  'resume.tokenCountsRef',
  'resume.uiTelemetryRef',
  'resume.attributionRef',
  'attempt.routeRef',
  'attempt.capabilityRef',
  'attempt.samplingRef',
  'attempt.usageRef',
  'tools.items.*.outcomeRef',
  'approval.optionsRef',
  'approval.decisionRef',
  'approval.invocationRef',
  'output.llmContentRef',
  'output.hookResultRef',
  'output.mediaRefs.*',
] as const;

// 【補足】value をパスに沿って再帰的に辿り、末端の値を durable ref として検証して集める。
// null/undefined やオブジェクトでない途中値はスキップ（省略可能フィールドに対応）。
// 末端が ref の形をしていなければ assertManagedSessionDurableRef が例外を投げる。
function refsAtPaths(
  value: unknown,
  paths: readonly string[],
): ManagedSessionDurableRef[] {
  const visit = (
    current: unknown,
    path: readonly string[],
  ): ManagedSessionDurableRef[] => {
    if (current === null || current === undefined) return [];
    if (path.length === 0)
      return [
        assertManagedSessionDurableRef(
          current as ManagedSessionJsonValue,
          'resource dependency',
        ),
      ];
    if (typeof current !== 'object') return [];
    const [field, ...rest] = path;
    return field === '*'
      ? (Array.isArray(current) ? current : []).flatMap((item) =>
          visit(item, rest),
        )
      : visit((current as Record<string, unknown>)[field], rest);
  };
  return paths.flatMap((path) => visit(value, path.split('.')));
}

/** Complete schema-declared resource edges, without interpreting opaque JSON. （スキーマで宣言された resource 間の辺をすべて返す。不透明な JSON は解釈しない） */
// 【補足】kind ごとの分岐:
//   - メッセージチャンク / チェックポイント履歴ページ / チェックポイント（ページ化版と v1 版）
//   - 'managed-input': チャネル入力の添付 → だめなら子エージェント起動エンベロープ → どちらでもなければ空
//   - ホスト復旧用リソース / ツール結果マニフェスト
//   - それ以外: RESOURCE_REF_PATHS に登録された kind は宣言パスを辿り、ドメインレコード
//     （'managed-<domain>'）なら加えて previousRecordRef も辿る。どちらでもなければ空。
//     file_history の schemaVersion 2 かつ特定プロファイルの場合は preparation 配下も辿る。
export function managedSessionNestedResourceRefs(
  ref: ManagedSessionDurableRef,
  bytes: Buffer,
): ManagedSessionDurableRef[] {
  if (ref.kind === MANAGED_MESSAGE_CHUNKS_KIND)
    return managedMessageChunkParts(ref.kind, bytes);
  if (ref.kind === CHECKPOINT_HISTORY_KIND)
    return refsAtPaths(checkpointHistoryPage(bytes), [
      'previous',
      'items.*.outcomeRef',
    ]);
  if (ref.kind === 'managed-checkpoint') {
    if (isPagedHarnessCheckpoint(bytes))
      return refsAtPaths(checkpointStorageBody(bytes), [
        ...CHECKPOINT_REF_PATHS,
        'history.ref',
      ]);
    const parsed = tryParseHarnessCheckpointV1(bytes);
    return parsed.ok
      ? refsAtPaths(parsed.checkpoint, CHECKPOINT_REF_PATHS)
      : [];
  }
  if (ref.kind === 'managed-input') {
    try {
      return decodeChannelInputEnvelope(bytes).attachments.flatMap(
        (attachment) => ('ref' in attachment ? [attachment.ref] : []),
      );
    } catch {
      try {
        return refsAtPaths(decodeChildLaunchEnvelope(bytes), [
          'publicLaunch.skillsRef',
          'publicLaunch.extensionAgent.bundleRef',
          'publicLaunch.extensionAgent.contributionsRef',
        ]);
      } catch {
        // Remaining input schemas contain text/inline data or opaque args.
        // 残りの入力スキーマはテキスト/インラインデータか不透明な引数のみを含む（参照を持たない）。
        return [];
      }
    }
  }
  if (HOSTED_RECOVERY_RESOURCE_KINDS.has(ref.kind))
    return hostedRecoveryReferences(
      parseHostedRecoveryResource(bytes, undefined, ref.kind),
    );
  if (ref.kind === MANAGED_TOOL_RESULT_KINDS.manifest) {
    try {
      return refsAtPaths(parseToolResultManifestBytes(bytes), [
        'contents.*.body.ref',
        'contents.*.body.pages.*.ref',
      ]);
    } catch {
      return [];
    }
  }
  const domain = MANAGED_SESSION_DOMAINS.find(
    (domain) => ref.kind === `managed-${domain}`,
  );
  const paths = RESOURCE_REF_PATHS[ref.kind] ?? [];
  if (!domain && paths.length === 0) return [];
  const record = parseManagedSessionRecordJson(
    bytes.toString('utf8'),
    bytes.length,
  );
  return refsAtPaths(record, [
    ...paths,
    ...(domain ? ['previousRecordRef'] : []),
    ...(ref.kind === 'managed-file_history' &&
    (record as Record<string, unknown>)['schemaVersion'] === 2 &&
    [
      'csi-files-retirement/1',
      'csi-files-retirement/2',
      'csi-files-retirement/3',
    ].includes(String((record as Record<string, unknown>)['profile']))
      ? [
          'preparation.intentRef',
          'preparation.invocations.*.inputRef',
          'preparation.invocations.*.toolDefinitionRef',
        ]
      : []),
  ]);
}
