/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { HOSTED_WORKSPACE_FILE_TOOLS } from '../hosted-workspace-tool-turn.js';
import {
  readCsiNativeRequest,
  readCsiNativeResponse,
} from '../managed-csi-native-readback.js';

import {
  MANAGED_CSI_FILE_PROTOCOL,
  type ManagedCsiFileBoot,
} from '../managed-csi-file-envelope.js';
import { createManagedContextAttestationResponse } from '../managed-context-envelope.js';
import {
  readCsiFileHistoryOperation,
  readCsiFileHistoryEnvelope,
  type CsiFileHistoryOperation,
  type CsiFileHistoryObservation,
  type CsiHistoryInvocation,
} from '../managed-csi-file-history-protocol.js';

// 【補足】このファイルの役割: CSI ファイルワーカーの「ファイル編集履歴（file history）」プロトコルのテストで使う
// フィクスチャ（テスト用データ）生成ヘルパー。テストファイルそのものではなく、次のテストから import される:
//   - packages/cli/src/serve/managed-csi-file-history-protocol.test.ts
//   - packages/cli/src/serve/managed-csi-file-worker.test.ts
// 本物の検証関数（readCsiNativeRequest / readCsiNativeResponse / readCsiFileHistoryEnvelope）に通してから返すので、
// 「フィクスチャ自体がプロトコル上正しい形をしている」ことも保証される。

// 【補足】正本（native）読み戻し契約の公式フィクスチャ JSON を読み込む。
// `new URL(相対パス, import.meta.url)` は ESM でこのファイル位置を基準にパスを解決する定石（CommonJS の __dirname 相当）。
const native = JSON.parse(
  readFileSync(
    new URL(
      '../contracts/managed-csi-native-readback-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
);

// Structural readback fixture only; no native SQL admission or CSI preimage I/O.
// 構造だけを満たす読み戻しフィクスチャ。正本側の SQL による受け付け処理や、CSI の変更前内容（preimage）の I/O は伴わない。
// 【補足】read_file / write_file / edit の 3 ツール呼び出しをまとめた「履歴準備（prepare, stage: 'intent'）」の
// 要求・応答一式を作って返す。手順:
// 1. 初期の履歴観測値 observation（引数で上書き可）を用意する。
// 2. 各ツール呼び出しの入力とツール定義を publish() でリソース化し（SHA-256 ダイジェスト付き参照を作る）、invocations を作る。
// 3. それらをまとめた意図（intent）本文を 'managed-file_history' リソースとして publish する。
// 4. 公式フィクスチャの request/response を action: 'prepare' に書き換え、evidence に intent とメンバー（各呼び出し）を詰めて検証関数に通す。
export function csiHistoryPreparationFixture(
  initial?: CsiFileHistoryObservation,
) {
  const owner = native.boot.identity.sessionId;
  const promptId = randomUUID();
  const batchId = randomUUID();
  const observation: CsiFileHistoryObservation = initial ?? {
    state: { ownerSessionId: owner, snapshots: [], files: {} },
    backupDirectory: {
      volumeDevice: '1',
      volumeInode: '2',
      directoryDevice: '1',
      directoryInode: '3',
    },
    retainedBackups: [],
  };
  const resources: Array<{
    reference: ManagedSessionDurableRef;
    bytesBase64: string;
  }> = [];
  // 【補足】値を JSON → バイト列にし、長さと SHA-256 ダイジェストを持つ永続リソース参照（ManagedSessionDurableRef 相当）を作る。
  // 実体は base64 で resources に溜め、後で応答の evidence.resources として渡す。
  function publish(kind: string, value: unknown) {
    const bytes = Buffer.from(JSON.stringify(value));
    const reference = {
      resourceId: randomUUID(),
      kind,
      schemaVersion: 1,
      byteLength: bytes.length,
      digest: createHash('sha256').update(bytes).digest('hex'),
    };
    resources.push({ reference, bytesBase64: bytes.toString('base64') });
    return reference;
  }
  const declarations = HOSTED_WORKSPACE_FILE_TOOLS;
  const inputs = [
    { toolName: 'read_file', input: { file_path: 'read-only.txt' } },
    {
      toolName: 'write_file',
      input: { file_path: 'new.txt', content: 'new bytes' },
    },
    {
      toolName: 'edit',
      input: { file_path: 'existing.txt', old_string: 'a', new_string: 'b' },
    },
  ];
  const invocations: CsiHistoryInvocation[] = inputs.map((input, index) => {
    const payloadJson = JSON.stringify(input);
    return {
      executionCallId: `unit-execution-${index}`,
      callId: randomUUID(),
      functionCallId: `provider-${index}`,
      toolName: input.toolName,
      partIndex: index + 2,
      ordinal: index * 2,
      requestDigest:
        'sha256:' + createHash('sha256').update(payloadJson).digest('hex'),
      inputRef: publish('managed-tool-input', {
        harnessSessionId: owner,
        runtimeSessionId: owner,
        payloadJson,
      }),
      toolDefinitionRef: publish(
        'managed-tool-definition',
        declarations.find((declaration) => declaration.name === input.toolName),
      ),
    };
  });
  const preparation = {
    stage: 'intent' as const,
    turnId: promptId,
    promptId,
    batchId,
    invocations,
    paths: ['existing.txt', 'new.txt'],
  };
  const body = {
    operationId: `csi-file-history:intent:${batchId}`,
    revision: 1,
    previousRecordRef: null,
    schemaVersion: 2,
    profile: 'csi-files-retirement/1',
    runtimeSessionId: owner,
    ...observation,
    preparation,
    record: {},
  };
  const intentRef = publish('managed-file_history', body);
  const request = readCsiNativeRequest({
    ...native.valid[0].request,
    action: 'prepare',
    subject: intentRef,
  });
  const response = readCsiNativeResponse(
    {
      ...native.valid[0].response,
      action: 'prepare',
      evidence: {
        kind: 'intent',
        intentRef,
        resources,
        members: invocations.map((invocation) => ({
          sessionId: owner,
          promptId,
          batchId,
          callId: invocation.callId,
          functionCallId: invocation.functionCallId,
          partIndex: invocation.partIndex,
          ordinal: invocation.ordinal,
          argsDigest: invocation.requestDigest,
          inputRef: invocation.inputRef,
          toolDefinitionRef: invocation.toolDefinitionRef,
          dispatchMode: 'deferred',
        })),
      },
    },
    request,
  );
  return { request, response, intentRef, preparation, observation };
}

// 【補足】ワーカーが返す履歴操作の封筒（envelope）を作るヘルパー。boot（ワーカー起動情報）のバージョン 5/6 だけ対応し、
// 作った封筒を readCsiFileHistoryEnvelope() で検証したうえ、16 KiB を超えないこと（プロトコル上のサイズ上限を想定）も確認して返す。
export function csiFileHistoryEnvelope(
  boot: ManagedCsiFileBoot,
  installedContext: Record<string, unknown>,
  operation: CsiFileHistoryOperation,
) {
  if (boot.version !== 5 && boot.version !== 6)
    throw new Error('Expected boot5 or boot6 fixture.');
  const result = {
    protocolVersion: 2,
    managedCsi: MANAGED_CSI_FILE_PROTOCOL,
    identity: boot.identity,
    context: createManagedContextAttestationResponse(boot.context),
    installedContext,
    operation: readCsiFileHistoryOperation(operation),
  };
  readCsiFileHistoryEnvelope(result, boot, installedContext);
  if (Buffer.byteLength(JSON.stringify(result)) > 16 * 1024)
    throw new Error('Oversized history fixture.');
  return result;
}
