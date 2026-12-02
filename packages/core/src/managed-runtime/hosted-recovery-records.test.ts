/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: hosted-recovery-records.ts の 2 関数を検証する。
// - parseHostedRecoveryResource(): Hosted Harness の復旧レコード（JSON）をサイズ上限・セッション一致の
//   検証付きで解析する
// - hostedRecoveryReferences(): レコード内の「プロトコルが定める参照スロット」からだけ永続参照
//   （durable ref）を取り出す
// 実際の呼び出し元は packages/core/src/managed-runtime/http-managed-session-store.ts や
// managed-session-resource-references.ts、cli 側の hosted-model-recovery.ts など。
// describe を使わずトップレベルの it だけで構成されている（vitest ではこれも可能）。
import { expect, it } from 'vitest';
import {
  hostedRecoveryReferences,
  parseHostedRecoveryResource,
} from './hosted-recovery-records.js';

// 【補足】テストで使うセッションキー（テナント/ワークスペース/セッションの 3 つ組）と、
// 形式上正しい永続参照 ref（digest は 64 桁の 16 進文字列 = SHA-256 相当）。
const key = {
  tenantId: 'tenant',
  workspaceId: 'workspace',
  sessionId: 'session',
};
const ref = {
  resourceId: 'definition',
  kind: 'managed-definition',
  schemaVersion: 1,
  byteLength: 2,
  digest: 'a'.repeat(64),
};

// 【補足】サイズ上限が種別ごとに異なることを検証する。
// 1. 128 KiB の prepared を含むレコードは 'hosted-model-request'（上限 32 MiB）としては読める
// 2. 同じバイト列でも承認継続・ターン後片付けの種別（上限 64 KiB）としては拒否される
//    ＝モデルリクエスト用に上限を広げたことが他の種別に波及していない
// 3. 32 MiB + 1 バイトは 'hosted-model-request' でも 'exceeds' を含むエラーで拒否される
it('reads large model snapshots without widening other recovery descriptors', () => {
  const bytes = Buffer.from(
    JSON.stringify({
      v: 1,
      sessionKey: key,
      promptId: 'prompt',
      prepared: 'x'.repeat(128 * 1024),
    }),
  );
  expect(
    parseHostedRecoveryResource(bytes, key, 'hosted-model-request')['prepared'],
  ).toHaveLength(128 * 1024);
  expect(() =>
    parseHostedRecoveryResource(bytes, key, 'hosted-approval-continuation'),
  ).toThrow();
  expect(() =>
    parseHostedRecoveryResource(bytes, key, 'hosted-turn-cleanup'),
  ).toThrow();
  expect(() =>
    parseHostedRecoveryResource(
      Buffer.alloc(32 * 1024 * 1024 + 1),
      key,
      'hosted-model-request',
    ),
  ).toThrow('exceeds');
});

// 【補足】参照の列挙は決められたスロット（トップレベルの definitionRef 等と calls[].inputRef /
// calls[].definitionRef）だけを見ることを検証する。モデル履歴やツール引数の中に、たまたま
// durable ref と同じ形をしたユーザーデータ（businessData）があっても参照として扱わない。
// これが無いと、ユーザーのデータ次第で無関係なリソースが参照グラフに紛れ込み、復元検証が
// 誤って失敗したり保持判定が狂ったりする。同じ ref が複数スロットにあっても 1 件にまとまる。
it('follows only protocol reference slots, preserving arbitrary model and tool data', () => {
  const businessData = {
    resourceId: 'business',
    kind: 'business-record',
    schemaVersion: 1,
    byteLength: 12,
    digest: 'ordinary-user-digest',
  };
  expect(
    hostedRecoveryReferences({
      definitionRef: ref,
      prepared: {
        history: [{ parts: [{ functionCall: { args: businessData } }] }],
        request: { config: { tools: [businessData] } },
      },
      calls: [
        { call: { args: businessData }, inputRef: ref, definitionRef: ref },
      ],
    }),
  ).toEqual([ref]);
});

// 【補足】参照スロットの値が不正な形（必須項目の欠落）なら例外になること、また同じ resourceId を
// 指す参照どうしでメタデータ（ここでは byteLength）が食い違えば 'conflict' で拒否されることを検証する。
it('rejects malformed protocol references and conflicting reference metadata', () => {
  expect(() =>
    hostedRecoveryReferences({ definitionRef: { resourceId: 'missing' } }),
  ).toThrow();
  expect(() =>
    hostedRecoveryReferences({
      definitionRef: ref,
      rootSnapshotRef: { ...ref, byteLength: 3 },
    }),
  ).toThrow('conflict');
});

// 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
// レコードの sessionKey が期待するセッションと sessionId またはテナントで異なる場合に、
// 'another Session' のエラーで拒否されることを検証する（他セッションの復旧データ取り込みを防ぐ）。
it.each([
  { ...key, sessionId: 'foreign' },
  { ...key, tenantId: 'foreign' },
])('rejects recovery resources naming a foreign scope', (sessionKey) => {
  expect(() =>
    parseHostedRecoveryResource(
      Buffer.from(JSON.stringify({ v: 1, sessionKey, promptId: 'prompt' })),
      key,
    ),
  ).toThrow('another Session');
});
