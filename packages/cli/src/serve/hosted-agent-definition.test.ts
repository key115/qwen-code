/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  parseHostedAgentDefinition,
  readHostedAgentInstructions,
  sameHostedAgentDefinition,
} from './hosted-agent-definition.js';

// 【補足】このファイルの役割: ./hosted-agent-definition.ts の単体テスト。Managed Agent セッションが
// 「どのエージェント定義（agentId / revision / digest）で動くか」を表すピン（pin）の検証・比較と、
// 定義が参照するインストラクション本文の読み出し時の改ざん検知を確認する。
// 本番では hosted-harness-session/session-open.ts などがセッション作成・再オープン時に使う。
//
// 【補足】正しい形式の同一性（identity）3 つ組。agentId は `agent_` + 32 桁 16 進、
// revision は 10 進文字列、digest は 64 桁 16 進（SHA-256）。
const identity = {
  agentId: `agent_${'a'.repeat(32)}`,
  revision: '1',
  digest: 'b'.repeat(64),
};

// 【補足】検証内容:
//   - 作成時（create=true、既定）は model などの実行設定を保持する。
//   - ロード時（create=false）は同一性 3 フィールドだけを受け付け、model を含めると例外。
//   - sameHostedAgentDefinition は同一性だけを比較する（model の有無は無関係、revision 違いは不一致）。
//   - インストラクション本文を直接埋め込む（instructions: 'inline'）のは不可。参照（instructionsRef）経由のみ。
// 既存セッションの再オープン時に定義を差し替えられないようにするための制約。
it('keeps execution settings on create and accepts only the fixed identity on load', () => {
  const saved = parseHostedAgentDefinition({
    ...identity,
    model: { id: 'configured' },
  });
  expect(saved?.model?.id).toBe('configured');
  expect(
    sameHostedAgentDefinition(
      saved,
      parseHostedAgentDefinition(identity, false),
    ),
  ).toBe(true);
  expect(sameHostedAgentDefinition(saved, undefined)).toBe(false);
  expect(sameHostedAgentDefinition(saved, { ...identity, revision: '2' })).toBe(
    false,
  );
  expect(() =>
    parseHostedAgentDefinition({ ...identity, model: { id: 'other' } }, false),
  ).toThrow();
  expect(() =>
    parseHostedAgentDefinition({ ...identity, instructions: 'inline' }),
  ).toThrow();
});

// 【補足】検証内容: インストラクション本文を耐久ストアから読むとき、
//   1. 正しいバイト列なら UTF-8 文字列として返す（'界' でマルチバイトも確認）。
//   2. 長さは同じでも中身が違う（digest 不一致）なら reject。
//   3. digest は合っていても不正な UTF-8（0xff）なら reject（置換文字で黙って通さない）。
//   4. 参照の kind 違い・schemaVersion 違い・64 KiB 超えは解析時点で例外。
// ストアの内容が改ざん・破損していても、壊れたシステム指示でモデルを動かさないための確認。
it('checks instruction bytes and UTF-8 before returning the pinned section', async () => {
  const bytes = Buffer.from('Agent instruction 界');
  // 【補足】本文の長さと SHA-256 を正しく計算した参照。read() スタブで返す内容を変えて検証する。
  const ref = {
    resourceId: 'instructions',
    kind: 'managed-agent-instructions',
    schemaVersion: 1,
    byteLength: bytes.length,
    digest: createHash('sha256').update(bytes).digest('hex'),
  };
  const pin = parseHostedAgentDefinition({ ...identity, instructionsRef: ref });
  expect(
    await readHostedAgentInstructions(pin, { read: async () => bytes }),
  ).toBe(bytes.toString());
  await expect(
    readHostedAgentInstructions(pin, {
      read: async () => Buffer.alloc(bytes.length),
    }),
  ).rejects.toThrow();
  const invalid = Buffer.from([0xff]);
  const invalidPin = parseHostedAgentDefinition({
    ...identity,
    instructionsRef: {
      ...ref,
      byteLength: 1,
      digest: createHash('sha256').update(invalid).digest('hex'),
    },
  });
  await expect(
    readHostedAgentInstructions(invalidPin, { read: async () => invalid }),
  ).rejects.toThrow();
  expect(() =>
    parseHostedAgentDefinition({
      ...identity,
      instructionsRef: { ...ref, kind: 'managed-tool-result-content' },
    }),
  ).toThrow('Invalid agent instructions reference.');
  expect(() =>
    parseHostedAgentDefinition({
      ...identity,
      instructionsRef: { ...ref, schemaVersion: 2 },
    }),
  ).toThrow('Invalid agent instructions reference.');
  expect(() =>
    parseHostedAgentDefinition({
      ...identity,
      instructionsRef: { ...ref, byteLength: 65537 },
    }),
  ).toThrow();
});

// 【補足】検証内容: スキル（Skill）カタログへの参照 skillsRef は作成時のみ受け付け、
// サイズはカタログ上限（HOSTED_SKILL_CATALOG_MAX_BYTES、ここでは 2 MiB ちょうどまで許可）以内。
// kind 違い・schemaVersion 違い・上限 +1 バイトは 'Invalid agent skills reference.'、
// ロード時（create=false）の指定は例外になる。境界値（上限ちょうど / 上限+1）で上限を固定している。
it('accepts only bounded Skill resource references on create', () => {
  const skillsRef = {
    resourceId: 'skills',
    kind: 'managed-agent-skills',
    schemaVersion: 1,
    byteLength: 100,
    digest: 'c'.repeat(64),
  };
  for (const byteLength of [100, 48 * 1024 + 1, 2 * 1024 * 1024]) {
    const ref = { ...skillsRef, byteLength };
    expect(
      parseHostedAgentDefinition({ ...identity, skillsRef: ref })?.skillsRef,
    ).toEqual(ref);
  }
  for (const change of [
    { kind: 'managed-agent-instructions' },
    { schemaVersion: 2 },
    { byteLength: 2 * 1024 * 1024 + 1 },
  ])
    expect(() =>
      parseHostedAgentDefinition({
        ...identity,
        skillsRef: { ...skillsRef, ...change },
      }),
    ).toThrow('Invalid agent skills reference.');
  expect(() =>
    parseHostedAgentDefinition({ ...identity, skillsRef }, false),
  ).toThrow();
});
