/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  MANAGED_EXTENSION_RECORD_BODIES,
  MANAGED_TASK_KINDS,
  projectManagedTask,
} from './managed-extension-projection.js';
import {
  SCHEDULE_CATCH_UP_POLICIES,
  SCHEDULE_OVERLAP_POLICIES,
  SCHEDULE_SESSION_MODES,
  type AutomationRun,
} from './managed-automation-record.js';
import {
  assertManagedSessionDomainEnabled,
  assertManagedSessionScheduleSessionModeEnabled,
  MANAGED_SESSION_ENABLED_DOMAINS,
  MANAGED_SESSION_ENABLED_SCHEDULE_SESSION_MODES,
  ManagedSessionRecordError,
} from './managed-session-records.js';

// 【補足】このファイルの役割: managed-automation-record.ts が定義する自動化（automation）レコードの
// 共有契約（shared contract）テスト。対象は 2 ドメイン:
// - schedule: cron 式・タイムゾーン・重複/取りこぼし（overlap / catch-up）ポリシーを持つ定期実行の定義
// - automation_run: その定義から発生した 1 回分の実行
// 検証データは contracts/managed-automation-record-v1.fixtures.json にあり、
// packages/managed-agent-server の Java 側バリデーターも同じケースを再生して判定を一致させる。

// 【補足】フィクスチャ 1 件の型。テンプレートに patch を重ね、omit のキーを削除して検証対象を作る。

type Domain = 'schedule' | 'automation_run';
interface Fixture {
  id: string;
  domain: Domain;
  patch: Record<string, unknown>;
  valid: boolean;
  start: boolean;
  /** The clause substring both validators must report on an invalid case. （不正ケースで両方のバリデーターが報告しなければならない、エラー文言の部分文字列） */
  error?: string;
  /** Keys removed after the patch: a record missing a required key. （patch 適用後に削除するキー: 必須キーが欠けたレコードを作るため） */
  omit?: readonly string[];
}
// 【補足】フィクスチャ JSON を同期読み込みする（import.meta.url は ESM でのこのモジュール自身の URL）。
// domains = ドメインごとの期待タスク種別、validatedTimezones = 検証済みタイムゾーン、
// *Policies / sessionModes = ポリシーの語彙、keys / fixedKeys = 許可キーと変更不可キー。
const fixtures = JSON.parse(
  readFileSync(
    new URL(
      './contracts/managed-automation-record-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  contract: string;
  domains: Record<Domain, { taskKind: string | null }>;
  validatedTimezones: readonly string[];
  overlapPolicies: readonly string[];
  catchUpPolicies: readonly string[];
  sessionModes: readonly string[];
  keys: Record<Domain, readonly string[]>;
  fixedKeys: Record<Domain, readonly string[]>;
  templates: Record<Domain, Record<string, unknown>>;
  cases: Fixture[];
  successors: Array<
    Omit<Fixture, 'patch' | 'start' | 'omit'> & {
      before: Record<string, unknown>;
      after: Record<string, unknown>;
    }
  >;
};

/** `merge` followed by dropping `omit`'s top-level keys. （`merge` の後で `omit` に挙げたトップレベルキーを削除する） */
function record(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
  omit: readonly string[] = [],
): Record<string, unknown> {
  const value = merge(base, patch);
  for (const key of omit) delete value[key];
  return value;
}

// 【補足】base に patch を深くマージした新しいオブジェクトを返すテスト用ヘルパー
// （プレーンオブジェクトは再帰マージ、配列・null・プリミティブは置き換え。structuredClone でテンプレートを保護する）。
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

describe('managed-automation-record/1 shared contract', () => {
  // 【補足】タスク投影と有効化状態の検証:
  // - schedule 定義はタスクにならず、automation_run は 'automation_run' タスクとして投影される
  // - 投影されたタスク行の definitionRevision は常に null（正本はレコード側の値 3）
  // - 両ドメインは投稿可能だが、セッションモードは 'persistent' のみ許可され 'per_run' は拒否される
  // 【注意: 実装との差異】テスト名の "staying disabled" は旧仕様の名残と思われ、
  // 現在は H6b で両ドメインとも有効化済み（下の expect がそれを確認している）。
  it('projects neither definition and every run, staying disabled', () => {
    // The Schedule definition is no task; every run projects
    // automation_run. Enabling either domain is the H6 producer slice's
    // own explicit step.
    //
    // 日本語
    // Schedule 定義はタスクではない。すべての run は automation_run として投影される。
    // どちらのドメインを有効化するかは、H6 のプロデューサー側スライスが自分で明示的に行う手順である。
    const scheduleBody = MANAGED_EXTENSION_RECORD_BODIES.schedule!;
    expect(
      scheduleBody.taskKindOf(
        scheduleBody.parse(fixtures.templates.schedule).record,
      ),
    ).toBe(fixtures.domains.schedule.taskKind);
    const parsed = MANAGED_EXTENSION_RECORD_BODIES.automation_run!.parse(
      fixtures.templates.automation_run,
    );
    expect(
      MANAGED_EXTENSION_RECORD_BODIES.automation_run!.taskKindOf(parsed.record),
    ).toBe(fixtures.domains.automation_run.taskKind);
    expect(MANAGED_TASK_KINDS).toContain('automation_run');
    expect(parsed.recordId).toBe('run-1');
    // The run block holds no definition pin of its own, so an
    // automation_run task row always reads definitionRevision: null; the
    // authoritative revision lives on the record itself.
    //
    // 日本語
    // run ブロック自体は定義リビジョンの固定（pin）を持たないため、automation_run のタスク行は
    // 常に definitionRevision: null となる。正本のリビジョンはレコード本体にある。
    expect(
      projectManagedTask(null, parsed.run, 1_000).definitionRevision,
    ).toBeNull();
    expect((parsed.record as AutomationRun).definitionRevision).toBe(3);
    // H6b enabled both domains for submission; the mode gate beside the
    // domain list is what still refuses a per_run definition.
    //
    // 日本語
    // H6b で両ドメインとも投稿可能になった。per_run 定義を今も拒否しているのは、
    // ドメイン一覧と並ぶセッションモードの関門（mode gate）である。
    for (const domain of ['schedule', 'automation_run'] as const) {
      expect(MANAGED_SESSION_ENABLED_DOMAINS).toContain(domain);
      expect(() => assertManagedSessionDomainEnabled(domain)).not.toThrow();
    }
    expect(MANAGED_SESSION_ENABLED_SCHEDULE_SESSION_MODES).toEqual([
      'persistent',
    ]);
    expect(() =>
      assertManagedSessionScheduleSessionModeEnabled('persistent'),
    ).not.toThrow();
    expect(() =>
      assertManagedSessionScheduleSessionModeEnabled('per_run'),
    ).toThrow(ManagedSessionRecordError);
  });

  // 【補足】フィクスチャ側のキー集合とポリシー語彙を TS 側の定数・期待値で固定（pin）し、
  // 片側だけが契約を変えた場合にテストが失敗するようにする。
  it('pins the closed keys, fixed keys and policy vocabularies', () => {
    expect([...fixtures.keys.schedule].sort()).toEqual(
      [
        'catchUp',
        'catchUpLimit',
        'cron',
        'definitionDigest',
        'definitionRevision',
        'enabled',
        'gate',
        'goal',
        'kind',
        'overlap',
        'ownerScopeId',
        'promptRef',
        'run',
        'scheduleId',
        'sessionMode',
        'targetSessionId',
        'timezone',
      ].sort(),
    );
    expect([...fixtures.keys.automation_run].sort()).toEqual(
      [
        'automationRunId',
        'definitionRevision',
        'gateOutputRef',
        'kind',
        'occurrenceKey',
        'run',
        'scheduleId',
        'sessionMode',
        'targetSessionId',
      ].sort(),
    );
    expect([...fixtures.fixedKeys.schedule].sort()).toEqual(
      ['kind', 'ownerScopeId', 'scheduleId'].sort(),
    );
    expect([...fixtures.fixedKeys.automation_run].sort()).toEqual(
      [
        'automationRunId',
        'definitionRevision',
        'gateOutputRef',
        'kind',
        'occurrenceKey',
        'scheduleId',
        'sessionMode',
        'targetSessionId',
      ].sort(),
    );
    expect(fixtures.overlapPolicies).toEqual([...SCHEDULE_OVERLAP_POLICIES]);
    expect(fixtures.catchUpPolicies).toEqual([...SCHEDULE_CATCH_UP_POLICIES]);
    expect(fixtures.sessionModes).toEqual([...SCHEDULE_SESSION_MODES]);
  });

  // 【補足】フィクスチャで使うタイムゾーンが、実行環境の IANA tz データベース
  // （Intl.supportedValuesOf('timeZone')）に存在することを確認する。環境差でテストが誤判定するのを防ぐ。
  it('anchors every fixture timezone in the host tz database', () => {
    const zones = Intl.supportedValuesOf('timeZone');
    for (const zone of fixtures.validatedTimezones) {
      expect(zones).toContain(zone);
    }
  });

  // 【補足】単体ケースの検証: valid ならパース結果が入力と等しく凍結（不変）されていること、
  // 不正なら指定されたエラー文言の例外になること。最後に isStart の判定を確認する。
  it.each(fixtures.cases)('$id', (fixture) => {
    const body = MANAGED_EXTENSION_RECORD_BODIES[fixture.domain]!;
    const candidate = record(
      fixtures.templates[fixture.domain],
      fixture.patch,
      fixture.omit,
    );
    if (fixture.valid) {
      const parsed = body.parse(candidate);
      expect(parsed.record).toEqual(candidate);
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
      // Every invalid case names the clause that must refuse it, so a
      // masked guard can never slip a fixture green.
      //
      // 日本語
      // 不正ケースはすべて、それを拒否すべき条項（エラー文言）を指定している。そのため、
      // 別のチェックが先に例外を投げて本来のガードが隠れたまま、フィクスチャが通ってしまうことはない。
      expect(() => body.parse(candidate)).toThrow(fixture.error as string);
    }
    expect(body.isStart(candidate)).toBe(fixture.start);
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
});
