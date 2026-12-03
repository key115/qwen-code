/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-session-resource-references.ts の managedSessionNestedResourceRefs
// （resource のバイト列から、それが参照する他の resource の durable ref を列挙する関数）を検証する。
// この関数は local-managed-journal-snapshot.ts（スナップショット作成）と local-managed-session-writer.ts
// （セッション書き出し）で「参照先 resource も漏れなく含める」ための依存グラフ探索に使われる。
// テストの主眼は 2 点: (1) スキーマで宣言された位置の ref は取りこぼさない、
// (2) ユーザーデータやメッセージ本文に紛れた ref らしき値は依存として扱わない（偽の依存を作らせない）。
import { expect, it } from 'vitest';
import { managedSessionNestedResourceRefs } from './managed-session-resource-references.js';
import {
  createInitialHarnessCheckpoint,
  encodeHarnessCheckpointV1,
} from './managed-harness-checkpoint.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';
import { encodeChildLaunchEnvelope } from './managed-child-operations.js';

// 【補足】テスト用ヘルパー: ref は指定 kind の durable ref を作る（id 省略時は kind を ID に流用）。
// json は値を JSON 文字列化して Buffer（resource の生バイト列相当）にする。
const ref = (kind: string, id = kind): ManagedSessionDurableRef => ({
  resourceId: id,
  kind,
  schemaVersion: 1,
  byteLength: 2,
  digest: 'a'.repeat(64),
});
const json = (value: unknown) => Buffer.from(JSON.stringify(value));

// 【補足】'managed-definition' kind では宣言パス（sessionSkillsRef → agentDefinition.* →
// publicChildExtensionAgent.*）の順に ref を返し、同じ ref が複数位置にあれば重複したまま返すことを確認する。
// arbitrary.userData の ref は宣言パス外なので結果に含まれない。
it('takes only declared definition edges, ignoring arbitrary nested data', () => {
  const instructionsRef = ref('managed-agent-instructions');
  const skillsRef = ref('managed-agent-skills');
  const bundleRef = ref('managed-extension-config-bundle');
  const contributionsRef = ref('managed-extension-contributions');
  expect(
    managedSessionNestedResourceRefs(
      ref('managed-definition'),
      json({
        agentDefinition: { instructionsRef, skillsRef },
        sessionSkillsRef: skillsRef,
        publicChildExtensionAgent: {
          effectiveConfigRef: bundleRef,
          extensionAgent: { bundleRef, contributionsRef },
        },
        arbitrary: { userData: ref('not-a-dependency') },
      }),
    ),
  ).toEqual([
    skillsRef,
    instructionsRef,
    skillsRef,
    bundleRef,
    bundleRef,
    contributionsRef,
  ]);
});

// 【補足】'managed-input' kind で、チャネル入力として解釈できないバイト列は子エージェント起動エンベロープ
// （encodeChildLaunchEnvelope で作成）として解釈され、publicLaunch の skillsRef / bundleRef / contributionsRef が
// 依存として残ることを確認する（子エージェント起動時に必要な Skills と拡張機能の設定を失わないため）。
it('retains public child launch Skills and extension dependencies', () => {
  const skillsRef = ref('managed-agent-skills');
  const bundleRef = ref('managed-extension-config-bundle');
  const contributionsRef = ref('managed-extension-contributions');
  const bytes = encodeChildLaunchEnvelope({
    description: 'child',
    prompt: 'work',
    definition: {
      definitionId: 'agent',
      definitionRevision: 1,
      definitionDigest: 'a'.repeat(64),
    },
    publicLaunch: {
      version: 2,
      sourcePromptId: 'prompt',
      approvalMode: 'yolo',
      approvalRevision: 0,
      modelId: 'model',
      modelRevision: 0,
      modelRoute: {
        authType: 'openai',
        endpointDigest: 'a'.repeat(64),
        providerPin: 'b'.repeat(64),
      },
      skillsRef,
      extensionAgent: {
        configRevision: 1,
        bundleRef,
        contributionsRef,
        pin: {
          extensionId: 'extension',
          packageRevision: 1,
          packageDigest: 'a'.repeat(64),
        },
        agentName: 'agent',
        toolNames: ['read_file'],
      },
    },
  });
  expect(managedSessionNestedResourceRefs(ref('managed-input'), bytes)).toEqual(
    [skillsRef, bundleRef, contributionsRef],
  );
});

// 【補足】3 つのケースを順に確認する:
// 1. 拡張設定バンドル → packages[].contributionsRef
// 2. 拡張コントリビューション → parts[]（ページ分割された各パート）
// 3. file_history の schemaVersion 2 + 'csi-files-retirement/1' プロファイル → preparation 配下の
//    intentRef と各 invocation の inputRef / toolDefinitionRef
it('includes extension contribution pages and explicit CSI preparation inputs', () => {
  const contributions = ref('managed-extension-contributions');
  expect(
    managedSessionNestedResourceRefs(
      ref('managed-extension-config-bundle'),
      json({
        packages: [{ contributionsRef: contributions }],
      }),
    ),
  ).toEqual([contributions]);
  const part = ref('managed-extension-contributions-part');
  expect(
    managedSessionNestedResourceRefs(contributions, json({ parts: [part] })),
  ).toEqual([part]);
  const intent = ref('managed-file_history', 'intent');
  const input = ref('managed-tool-input');
  const definition = ref('managed-tool-definition');
  expect(
    managedSessionNestedResourceRefs(
      ref('managed-file_history'),
      json({
        schemaVersion: 2,
        profile: 'csi-files-retirement/1',
        preparation: {
          intentRef: intent,
          invocations: [{ inputRef: input, toolDefinitionRef: definition }],
        },
      }),
    ),
  ).toEqual([intent, input, definition]);
});

// 【補足】チェックポイントの 2 形式を確認する:
// - インライン（v1、encodeHarnessCheckpointV1 で作成）: resume.apiHistoryRef だけが返る。
// - ページ化（storageProfile 'managed-checkpoint-paged/1'）: さらに history.ref（履歴ページ）も返る。
// 最後に 'managed-api-history' kind の中身（メッセージ本文）は辿らず空配列になることを確認する。
// `{ ...checkpoint, resume: {...} }` はスプレッド構文による浅いコピー + 一部上書き（不変更新）。
it('preserves inline and paged checkpoint references without walking message content', () => {
  const checkpoint = createInitialHarnessCheckpoint({
    sessionKey: {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: 'session',
    },
    checkpointId: 'checkpoint',
    coveredSequence: 1,
    activationId: 'activation',
    turnId: 'turn',
    promptId: null,
    definitionRevision: 'definition',
    configRevision: 'config',
    inputDigest: 'a'.repeat(64),
    previousCheckpointId: null,
  });
  const history = ref('managed-api-history');
  const state = {
    ...checkpoint,
    resume: { ...checkpoint.resume, apiHistoryRef: history },
  };
  expect(
    managedSessionNestedResourceRefs(
      ref('managed-checkpoint'),
      encodeHarnessCheckpointV1(state),
    ),
  ).toEqual([history]);
  const page = ref('managed-checkpoint-history');
  expect(
    managedSessionNestedResourceRefs(
      ref('managed-checkpoint'),
      json({
        ...state,
        storageProfile: 'managed-checkpoint-paged/1',
        history: { ref: page, toolCount: 1, bindingCount: 0 },
      }),
    ),
  ).toEqual([history, page]);
  expect(
    managedSessionNestedResourceRefs(
      history,
      json({ message: ref('not-a-dependency') }),
    ),
  ).toEqual([]);
});
