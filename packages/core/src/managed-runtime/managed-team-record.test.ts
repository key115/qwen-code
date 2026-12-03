/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: エージェントチーム機能のレコード形式（managed-team-record/1）を、共有契約フィクスチャ
// contracts/managed-team-record-v1.fixtures.json で検証する。Java 側では ManagedTeamRecordContractTest.java が
// 同じフィクスチャを読むため、TS と Java のバリデーター（キー集合・不変キー・受理/拒否・エラーメッセージ・遷移判定）が
// 一致することを保証する。検証は managed-extension-projection.ts の MANAGED_EXTENSION_RECORD_BODIES
// （ドメインごとの parse / isStart / isSuccessor を束ねた登録表）経由で行い、実際のジャーナル検証と同じ経路を通す。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MANAGED_EXTENSION_RECORD_BODIES } from './managed-extension-projection.js';
import {
  MANAGED_TEAM_LEADER,
  MANAGED_TEAM_LIMITS,
} from './managed-team-record.js';
import {
  MANAGED_SESSION_ENABLED_DOMAINS,
  assertManagedSessionDomainEnabled,
} from './managed-session-records.js';

type TeamDomain = 'team_state' | 'team_task' | 'team_message' | 'team_plan';

interface Fixture {
  id: string;
  domain: TeamDomain;
  template: string;
  patch: Record<string, unknown>;
  valid: boolean;
  start: boolean;
  /** The clause substring both validators must report on an invalid case. （不正ケースで TS・Java 両方のバリデーターが報告しなければならないエラーメッセージの部分文字列） */
  error?: string;
}
// 【補足】フィクスチャの構成: templates（ドメインごとの正常レコードのひな形）、cases（ひな形に patch を
// 深くマージしたレコードの受理/拒否と開始状態かどうか）、successors（before/after の遷移が合法か）など。
// `Omit<Fixture, 'patch' | 'start'> & {...}` は Fixture から 2 キーを除き、before/after を足した型。
const fixtures = JSON.parse(
  readFileSync(
    new URL(
      './contracts/managed-team-record-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  contract: string;
  domains: Record<TeamDomain, { taskKind: null }>;
  leader: string;
  limits: Record<string, number>;
  keys: Record<TeamDomain, readonly string[]>;
  fixedKeys: Record<TeamDomain, readonly string[]>;
  templates: Record<string, Record<string, unknown>>;
  cases: Fixture[];
  successors: Array<
    Omit<Fixture, 'patch' | 'start'> & {
      before: Record<string, unknown>;
      after: Record<string, unknown>;
    }
  >;
};

// 【補足】ドメインごとにレコード ID として使われるフィールド名（parse 結果の recordId と照合する）。
const RECORD_ID: Record<TeamDomain, string> = {
  team_state: 'teamId',
  team_task: 'taskId',
  team_message: 'messageId',
  team_plan: 'requestId',
};

// 【補足】ひな形 base に patch を再帰的にマージした新しいオブジェクトを返す（base は structuredClone で複製し変更しない）。
// patch 側の値が（配列でない）オブジェクトなら再帰マージ、それ以外（null・配列・プリミティブ）は丸ごと置換。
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

/** Resolves a fixture's template, or fails loudly: a silent miss degenerates. （フィクスチャのひな形を解決する。見つからなければ大きく失敗させる: 黙って見逃すとテストが無意味なものに劣化するため） */
function templateOf(fixture: { id: string; template: string }) {
  const template = fixtures.templates[fixture.template];
  if (template === undefined) {
    throw new Error(`fixture ${fixture.id} names an unknown template`);
  }
  return template;
}

// 【補足】オブジェクトが再帰的に Object.freeze されているか（深い不変性）を判定する。
// パーサーが返すレコードを呼び出し側が書き換えられないことの確認に使う。
function frozenDeep(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return true;
  return Object.isFrozen(value) && Object.values(value).every(frozenDeep);
}

// 【補足】各テストの検証内容:
// - 'projects no task, ...': 契約名・リーダー名・上限値が TS 定数と一致し、チーム系レコードはタスク（taskKind）を
//   投影しないこと。また提出可能なドメインは team_state / team_task だけで、team_message / team_plan は
//   登録済みだが未有効（提出すると例外）であること（段階的リリースの状態を固定する）。
// - 'pins the closed keys ...': 各ドメインの許可キー集合と不変キー集合、ひな形のキーが契約どおりであること。
// - it.each(cases): 受理ケースはパース結果が入力と等価・recordId が正しい・深く凍結されている。
//   拒否ケースは期待したエラーメッセージ（Java と共通の部分文字列）で失敗。isStart の判定も期待どおり。
// - it.each(successors): before → after の遷移判定が期待値と一致すること。
describe('managed-team-record/1 shared contract', () => {
  it('projects no task, and enables only the lead-side domains', () => {
    expect(fixtures.contract).toBe('managed-team-record/1');
    expect(fixtures.leader).toBe(MANAGED_TEAM_LEADER);
    expect(fixtures.limits).toEqual({ ...MANAGED_TEAM_LIMITS });
    for (const domain of Object.keys(fixtures.domains) as TeamDomain[]) {
      const body = MANAGED_EXTENSION_RECORD_BODIES[domain]!;
      for (const template of Object.keys(fixtures.templates).filter((name) =>
        name.startsWith(domain),
      )) {
        expect(
          body.taskKindOf(body.parse(fixtures.templates[template]).record),
        ).toBeNull();
      }
      // H4e-b1 enabled the roster and the board after its physical pass;
      // the mailbox and plans wait on H4e-b2 and H4e-b3.
      //
      // 日本語
      // H4e-b1 は物理パス（実機検証）を経たうえでメンバー名簿（roster）とタスクボードを有効化した。
      // メールボックス（メッセージ）と計画は H4e-b2 と H4e-b3 を待っている。
      // 【補足】H4e-b1 等は開発段階（スライス）の識別子【推測】。
      if (domain === 'team_state' || domain === 'team_task') {
        expect(MANAGED_SESSION_ENABLED_DOMAINS).toContain(domain);
        expect(() => assertManagedSessionDomainEnabled(domain)).not.toThrow();
      } else {
        expect(MANAGED_SESSION_ENABLED_DOMAINS).not.toContain(domain);
        expect(() => assertManagedSessionDomainEnabled(domain)).toThrow(
          `domain ${domain} is registered but not enabled for submission.`,
        );
      }
    }
  });

  it('pins the closed keys and the fixed keys', () => {
    expect(fixtures.keys).toEqual({
      team_state: [
        'leadSessionId',
        'lifecycle',
        'members',
        'membershipRevision',
        'name',
        'run',
        'teamId',
      ],
      team_task: [
        'activeForm',
        'blockedBy',
        'descriptionRef',
        'metadataRef',
        'number',
        'owner',
        'run',
        'status',
        'subject',
        'taskId',
        'teamId',
      ],
      team_message: [
        'contentDigest',
        'contentRef',
        'from',
        'inputId',
        'kind',
        'messageId',
        'run',
        'targetSessionId',
        'teamId',
        'to',
      ],
      team_plan: [
        'decision',
        'feedbackRef',
        'member',
        'planRef',
        'planRevision',
        'requestId',
        'run',
        'teamId',
      ],
    });
    expect(fixtures.fixedKeys).toEqual({
      team_state: ['leadSessionId', 'name', 'teamId'],
      team_task: ['number', 'taskId', 'teamId'],
      team_message: [
        'contentDigest',
        'contentRef',
        'from',
        'kind',
        'messageId',
        'teamId',
        'to',
      ],
      team_plan: ['member', 'planRef', 'planRevision', 'requestId', 'teamId'],
    });
    for (const [name, template] of Object.entries(fixtures.templates)) {
      const domain = (Object.keys(fixtures.keys) as TeamDomain[]).find((each) =>
        name.startsWith(each),
      )!;
      expect(Object.keys(template).sort()).toEqual([...fixtures.keys[domain]]);
    }
  });

  it.each(fixtures.cases)('$id', (fixture) => {
    const body = MANAGED_EXTENSION_RECORD_BODIES[fixture.domain]!;
    const record = merge(templateOf(fixture), fixture.patch);
    if (fixture.valid) {
      const parsed = body.parse(record);
      expect(parsed.record).toEqual(record);
      expect(parsed.recordId).toBe(record[RECORD_ID[fixture.domain]]);
      expect(frozenDeep(parsed.record)).toBe(true);
    } else {
      expect(() => body.parse(record)).toThrow(fixture.error as string);
    }
    expect(body.isStart(record)).toBe(fixture.start);
  });

  it.each(fixtures.successors)('$id', (fixture) => {
    const template = templateOf(fixture);
    expect(
      MANAGED_EXTENSION_RECORD_BODIES[fixture.domain]!.isSuccessor(
        merge(template, fixture.before),
        merge(template, fixture.after),
      ),
    ).toBe(fixture.valid);
  });
});
