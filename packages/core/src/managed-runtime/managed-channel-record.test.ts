/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MANAGED_EXTENSION_RECORD_BODIES } from './managed-extension-projection.js';
import {
  MANAGED_SESSION_ENABLED_CHANNEL_ADAPTERS,
  MANAGED_SESSION_ENABLED_DOMAINS,
} from './managed-session-records.js';

// 【補足】このファイルの役割: managed-channel-record.ts が定義するチャネル連携レコード
// （channel_route = 外部チャットとセッションの対応付け、channel_delivery = セッション結果の配信計画）の
// 共有契約（shared contract）テスト。検証データは contracts/managed-channel-record-v1.fixtures.json にあり、
// 同じフィクスチャをJava 実装（packages/managed-agent-server の ManagedChannelRecordContractTest）とも共有して
// 両実装の判定が一致することを保証する狙い。レコード本体の parse / isStart / isSuccessor は
// managed-extension-projection.ts の MANAGED_EXTENSION_RECORD_BODIES 経由で呼び出す。

// 【補足】フィクスチャ JSON の型。templates はドメインごとの「正しい基準レコード」、
// cases は基準に patch を重ねた単体ケース（valid = parse 成功すべきか、start = 新規作成として妥当か）、
// successors は before → after の遷移が妥当か（valid）を判定するケース。

type Domain = 'channel_route' | 'channel_delivery';
interface Fixture {
  id: string;
  domain: Domain;
  patch: Record<string, unknown>;
  valid: boolean;
  start: boolean;
}
// 【補足】import.meta.url は ESM での「このモジュール自身の URL」（CommonJS の __dirname に相当する用途）。
// それを基準に相対パスで JSON を同期読み込みしている。
const fixtures = JSON.parse(
  readFileSync(
    new URL(
      './contracts/managed-channel-record-v1.fixtures.json',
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

// 【補足】base に patch を深くマージ（deep merge）した新しいオブジェクトを返すテスト用ヘルパー。
// プレーンオブジェクトは再帰的にマージし、配列・null・プリミティブは丸ごと置き換える。
// structuredClone で複製するため、テンプレート自体は変更されない。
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

describe('managed-channel-record/1 shared contract', () => {
  // 【補足】両ドメインが「有効なドメイン」として登録され、route は task を作らず delivery だけが
  // 'channel_delivery' タスクとして投影されること、有効なアダプター一覧が固定されていることを確認する。
  it('registers both bodies as enabled, adapter-scoped domains, and projects only a delivery as a task', () => {
    // H5b/H5c: both domains are submittable, and the route policy's adapter
    // is the gate — only the enabled adapters (email, DingTalk, GitHub, WeCom)
    // are admitted. A delivery is a task of its route Session (#13746 F3); a
    // route is not.
    //
    // 日本語
    // H5b/H5c: 両ドメインとも投稿（submit）可能で、関門になるのはルートポリシーのアダプターである。
    // 有効なアダプター（email、DingTalk、GitHub、WeCom）だけが受け入れられる。
    // delivery はそのルートのセッションのタスク（#13746 F3）だが、route はタスクではない。
    for (const domain of ['channel_route', 'channel_delivery'] as const) {
      expect(MANAGED_SESSION_ENABLED_DOMAINS).toContain(domain);
    }
    expect(
      MANAGED_EXTENSION_RECORD_BODIES.channel_route!.taskKindOf({}),
    ).toBeNull();
    expect(
      MANAGED_EXTENSION_RECORD_BODIES.channel_delivery!.taskKindOf({}),
    ).toBe('channel_delivery');
    expect(MANAGED_SESSION_ENABLED_CHANNEL_ADAPTERS).toEqual([
      'email',
      'dingtalk',
      'github',
      'wecom',
    ]);
  });

  // 【補足】フィクスチャの単体ケースを 1 件ずつテストにする（'$id' でケース ID がテスト名になる）。
  // parse が valid どおりに成功/例外となり、isStart が start と一致することを確認する。
  it.each(fixtures.cases)('$id', (fixture) => {
    const body = MANAGED_EXTENSION_RECORD_BODIES[fixture.domain]!;
    const record = merge(fixtures.templates[fixture.domain], fixture.patch);
    if (fixture.valid) expect(() => body.parse(record)).not.toThrow();
    else expect(() => body.parse(record)).toThrow();
    expect(body.isStart(record)).toBe(fixture.start);
  });

  // 【補足】遷移ケース: before → after が正当な後継リビジョンかどうか（isSuccessor）が期待どおりかを確認する。
  it.each(fixtures.successors)('$id', (fixture) => {
    const template = fixtures.templates[fixture.domain];
    expect(
      MANAGED_EXTENSION_RECORD_BODIES[fixture.domain]!.isSuccessor(
        merge(template, fixture.before),
        merge(template, fixture.after),
      ),
    ).toBe(fixture.valid);
  });

  // 【補足】疎配列（sparse array: 要素が「穴」になっている配列）のセグメント計画を拒否することの検証。
  // JSON からは生じないが、プログラムで組み立てたレコードに穴があると forEach 等が穴を飛ばすため、
  // インデックスで走査して穴を非オブジェクトとして検出できる必要がある。
  it('rejects a sparse segment plan before publication', () => {
    const body = MANAGED_EXTENSION_RECORD_BODIES.channel_delivery!;
    const sparse = structuredClone(fixtures.templates.channel_delivery) as {
      segments: unknown[];
    };
    // One hole of length 1: the index walk must see it as a non-object.
    // 長さ 1 で穴が 1 つの配列: インデックス走査はこれを非オブジェクトとして扱わなければならない。
    sparse.segments = new Array(1) as unknown[];
    expect(() => body.parse(sparse)).toThrow();
    expect(body.isStart(sparse)).toBe(false);

    // A hole behind a real segment: deletion leaves the hole, not null.
    // 実在するセグメントの後ろの穴: delete は null ではなく穴を残す（長さは 2 のまま）。
    const holed = structuredClone(fixtures.templates.channel_delivery) as {
      segments: unknown[];
    };
    delete holed.segments[1];
    expect(holed.segments).toHaveLength(2);
    expect(() => body.parse(holed)).toThrow();
  });
});
