/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MANAGED_EXTENSION_RECORD_BODIES } from './managed-extension-projection.js';
import { MANAGED_SESSION_ENABLED_DOMAINS } from './managed-session-records.js';

// 【補足】このファイルの役割: フック（hook）系の Managed セッションレコード（ドメイン 'hook_registration' と
// 'hook_execution'）の共有契約（shared contract）テスト。
// - 検証データは contracts/managed-hook-record-v1.fixtures.json にあり、Java 側
//   (packages/managed-agent-server/verification/.../ManagedHookRecordContractTest.java) も
//   同じフィクスチャを読む。TypeScript と Java の両実装で「妥当/不正」の判定が一致することを保証するのが目的。
// - 検証対象は managed-extension-projection.ts の MANAGED_EXTENSION_RECORD_BODIES に登録された
//   parse（スキーマ検証）/ isStart（連鎖の最初のリビジョンか）/ isSuccessor（前リビジョンの正当な後継か）。

// 【補足】Domain はユニオン型（union type）。Java の enum に近いが、実体は単なる文字列リテラルの集合。
type Domain = 'hook_registration' | 'hook_execution';
interface Fixture {
  id: string;
  domain: Domain;
  patch: Record<string, unknown>;
  valid: boolean;
  start: boolean;
}
// 【補足】フィクスチャ JSON の構造:
// - templates: ドメインごとの「正しい」基準レコード
// - cases: テンプレートに patch を重ねたレコードの妥当性（valid）と開始判定（start）の期待値
// - successors: before → after の遷移が正当な後継かどうか（valid）の期待値
// `as {...}` は型アサーション（実行時検査なし。Java のキャストと違い失敗しても例外にならない）。
const fixtures = JSON.parse(
  readFileSync(
    new URL(
      './contracts/managed-hook-record-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  templates: Record<Domain, Record<string, unknown>>;
  cases: Fixture[];
  successors: Array<
    Omit<Fixture, 'patch' | 'start'> & {
      before: Record<string, unknown>;
      after: Record<string, unknown>;
    }
  >;
};

// 【補足】patch を base に再帰的に重ねるディープマージ（deep merge）。
// - プレーンオブジェクトは再帰的にマージし、配列・プリミティブ・null は丸ごと置き換える
//   （null を指定するとフィールドを null にできる = 不正値のケースを作れる）。
// - structuredClone で複製するのでテンプレート自体は書き換わらない（ケース間の汚染防止）。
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

describe('managed-hook-record/1 shared contract', () => {
  // 【補足】両ドメインがセッションで有効なドメイン一覧に含まれていること、かつ
  // taskKindOf が null を返す = これらのレコードはセッションのタスク一覧には投影されないことを確認する。
  // `!` は非 null アサーション（non-null assertion）で、undefined でないとコンパイラに伝えるだけ。
  it('enables both domains without projecting Session tasks', () => {
    for (const domain of ['hook_registration', 'hook_execution'] as const) {
      expect(MANAGED_SESSION_ENABLED_DOMAINS).toContain(domain);
      expect(
        MANAGED_EXTENSION_RECORD_BODIES[domain]!.taskKindOf(null),
      ).toBeNull();
    }
  });

  // 【補足】各ケースについて parse が成功/失敗するか（valid）と、isStart の結果（start）が
  // フィクスチャの期待値どおりかを検証する。'$id' はケースの id をテスト名に埋め込む vitest の書式。
  it.each(fixtures.cases)('$id', (fixture) => {
    const body = MANAGED_EXTENSION_RECORD_BODIES[fixture.domain]!;
    const record = merge(fixtures.templates[fixture.domain], fixture.patch);
    if (fixture.valid) expect(() => body.parse(record)).not.toThrow();
    else expect(() => body.parse(record)).toThrow();
    expect(body.isStart(record)).toBe(fixture.start);
  });

  // 【補足】before → after のリビジョン遷移が isSuccessor で許可/拒否されることを検証する
  // （例: 終了したキャンセルの取り消し禁止、結果の差し替え禁止、hookId などの固定フィールドの変更禁止）。
  it.each(fixtures.successors)('$id', (fixture) => {
    const template = fixtures.templates[fixture.domain];
    expect(
      MANAGED_EXTENSION_RECORD_BODIES[fixture.domain]!.isSuccessor(
        merge(template, fixture.before),
        merge(template, fixture.after),
      ),
    ).toBe(fixture.valid);
  });
});
