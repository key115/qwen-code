/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MANAGED_EXTENSION_RECORD_BODIES } from './managed-extension-projection.js';
import { parseChildAcceptance } from './managed-child-acceptance-record.js';
import { MANAGED_SESSION_ENABLED_DOMAINS } from './managed-session-records.js';

// 【補足】このファイルの役割: managed-child-acceptance-record.ts が定義する
// `managed-child_acceptance` レコード（親セッションが子エージェントの最終結果を受領したことの記録）の
// 共有契約（shared contract）テスト。検証データは
// contracts/managed-child-acceptance-record-v1.fixtures.json にあり、もう一方のバリデーター
// （packages/managed-agent-server の Java 実装 ManagedExtensionRecords）と同じケースで同じ判定・同じエラー文言になることを保証する。

// 【補足】フィクスチャ 1 件の型。patch を templates の基準レコードに重ねて検証対象を作る。

interface Fixture {
  id: string;
  domain: 'child_acceptance';
  patch: Record<string, unknown>;
  valid: boolean;
  start: boolean;
  /** The clause substring both validators must report on an invalid case. （不正ケースで両方のバリデーターが報告しなければならない、エラー文言の部分文字列） */
  error?: string;
}
// 【補足】import.meta.url（ESM でのこのモジュール自身の URL）を基準に、フィクスチャ JSON を同期読み込みする。
// keys = レコードに許される全キー（閉じたキー集合）、fixedKeys = 作成後に変更できない固定キー。
const fixtures = JSON.parse(
  readFileSync(
    new URL(
      './contracts/managed-child-acceptance-record-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  contract: string;
  keys: readonly string[];
  fixedKeys: readonly string[];
  templates: Record<string, Record<string, unknown>>;
  cases: Fixture[];
  successors: Array<
    Omit<Fixture, 'patch' | 'start'> & {
      before: Record<string, unknown>;
      after: Record<string, unknown>;
    }
  >;
};

// 【補足】base に patch を深くマージした新しいオブジェクトを返すテスト用ヘルパー
// （プレーンオブジェクトは再帰マージ、配列・null・プリミティブは置き換え。テンプレートは複製して保護する）。
function merge(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const value = structuredClone(base ?? {});
  for (const [key, replacement] of Object.entries(patch)) {
    value[key] =
      replacement !== null &&
      typeof replacement === 'object' &&
      !Array.isArray(replacement)
        ? merge(
            value[key] as Record<string, unknown>,
            replacement as Record<string, unknown>,
          )
        : replacement;
  }
  return value;
}

describe('managed-child-acceptance-record/1 shared contract', () => {
  // 【補足】受領レコードはタスクとして投影されない（taskKindOf が null）こと、
  // 投稿可能なドメインとして有効化されていること、契約名が想定どおりであることを確認する。
  it('projects no task and, since H4b, is enabled for submission', () => {
    const body = MANAGED_EXTENSION_RECORD_BODIES.child_acceptance!;
    expect(
      body.taskKindOf(
        parseChildAcceptance(fixtures.templates['child_acceptance']),
      ),
    ).toBeNull();
    expect(MANAGED_SESSION_ENABLED_DOMAINS).toContain('child_acceptance');
    expect(fixtures.contract).toBe('managed-child-acceptance-record/1');
  });

  // 【補足】フィクスチャに書かれたキー集合を TS 側でも固定（pin）し、契約の暗黙変更を検出する。
  // fixedKeys は keys から 'run'（受領の進行状態で、更新される部分）を除いたもの。
  it('pins the closed keys and the fixed keys', () => {
    expect([...fixtures.keys].sort()).toEqual(
      [
        'childRunId',
        'contentDigest',
        'contentRef',
        'parentExecutionCallId',
        'parentScopeId',
        'resultVersion',
        'run',
        'terminalReceiptRef',
      ].sort(),
    );
    expect([...fixtures.fixedKeys].sort()).toEqual(
      [
        'childRunId',
        'contentDigest',
        'contentRef',
        'parentExecutionCallId',
        'parentScopeId',
        'resultVersion',
        'terminalReceiptRef',
      ].sort(),
    );
  });

  // 【補足】単体ケースの検証。valid なら:
  // - パース結果のレコードが入力と等しく、recordId が childRunId になること
  // - 結果と、その直下のオブジェクトが凍結（Object.freeze 済みで不変）されていること
  // 不正なら、フィクスチャが指定するエラー文言を含む例外になること。最後に isStart の判定も確認する。
  it.each(fixtures.cases)('$id', (fixture) => {
    const body = MANAGED_EXTENSION_RECORD_BODIES[fixture.domain]!;
    const template = fixtures.templates[fixture.domain];
    if (template === undefined) {
      throw new Error(`fixture ${fixture.id} names an unknown template`);
    }
    const record = merge(template, fixture.patch);
    if (fixture.valid) {
      const parsed = body.parse(record);
      expect(parsed.record).toEqual(record);
      expect(parsed.recordId).toBe(
        (record as { childRunId: string }).childRunId,
      );
      expect(Object.isFrozen(parsed.record)).toBe(true);
      for (const value of Object.values(
        parsed.record as Record<string, unknown>,
      )) {
        if (
          typeof value === 'object' &&
          value !== null &&
          !Array.isArray(value)
        ) {
          expect(Object.isFrozen(value)).toBe(true);
        }
      }
    } else {
      expect(() => body.parse(record)).toThrow(fixture.error as string);
    }
    expect(body.isStart(record)).toBe(fixture.start);
  });

  // 【補足】遷移ケース: before → after が正当な後継リビジョンかどうか（isSuccessor）が期待どおりかを確認する。
  it.each(fixtures.successors)('$id', (fixture) => {
    const template = fixtures.templates[fixture.domain];
    if (template === undefined) {
      throw new Error(`fixture ${fixture.id} names an unknown template`);
    }
    expect(
      MANAGED_EXTENSION_RECORD_BODIES[fixture.domain]!.isSuccessor(
        merge(template, fixture.before),
        merge(template, fixture.after),
      ),
    ).toBe(fixture.valid);
  });
});
