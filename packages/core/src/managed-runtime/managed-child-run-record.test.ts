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
} from './managed-extension-projection.js';
import {
  CHILD_AGENT_STOP_REASONS,
  CHILD_RUN_STOP_REASONS,
  isChildSessionRun,
  parseChildRun,
  parseChildShellRun,
  type AnyChildRun,
} from './managed-child-run-record.js';
import {
  CHILD_NOTIFICATION_SOURCES,
  MANAGED_SESSION_ENABLED_CHILD_RUN_KINDS,
  MANAGED_SESSION_ENABLED_DOMAINS,
  assertManagedSessionChildRunKindEnabled,
  isChildNotificationSource,
} from './managed-session-records.js';

// 【補足】このファイルの役割: managed-child-run-record.ts が定義する `managed-child_run` レコード
// （親セッションから起動した子の実行 1 件の記録）の共有契約（shared contract）テスト。
// 子の実行には種類（kind）があり、'shell'（バックグラウンドのシェル）、'child_agent'（子エージェントの
// 子セッション）、'workflow'（ワークフローの子セッション）を扱う。検証データは
// contracts/managed-child-run-record-v1.fixtures.json にあり、packages/managed-agent-server の
// Java 側バリデーターも同じケースを再生して判定とエラー文言を一致させる。

// 【補足】フィクスチャ 1 件の型。template で種類別のテンプレート（child_agent / workflow 等）を選べる。

interface Fixture {
  id: string;
  domain: 'child_run';
  /** The fixture template the case merges onto; the domain's own by default. （このケースが patch を重ねるテンプレート名。省略時はドメイン名のテンプレート） */
  template?: string;
  patch: Record<string, unknown>;
  valid: boolean;
  start: boolean;
  /** The clause substring both validators must report on an invalid case. （不正ケースで両方のバリデーターが報告しなければならない、エラー文言の部分文字列） */
  error?: string;
}
// 【補足】フィクスチャ JSON を同期読み込みする（import.meta.url は ESM でのこのモジュール自身の URL）。
// keys / fixedKeys / stopReasons は shell 種別の、childAgent* は子セッション種別の許可キー・固定キー・停止理由の語彙。
const fixtures = JSON.parse(
  readFileSync(
    new URL(
      './contracts/managed-child-run-record-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  keys: readonly string[];
  fixedKeys: readonly string[];
  stopReasons: Record<string, readonly string[]>;
  childAgentKeys: readonly string[];
  childAgentFixedKeys: readonly string[];
  childAgentStopReasons: Record<string, readonly string[]>;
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

/**
 * Resolves a fixture's template, or fails loudly: a silent miss degenerates.
 *
 * 日本語
 * フィクスチャのテンプレートを解決する。見つからなければ大きな音を立てて（例外で）失敗する。
 * 黙って見逃すと（空オブジェクトにマージされて）テストが意味のないものに退化してしまうため。
 */
function templateOf(fixture: {
  id: string;
  domain: string;
  template?: string;
}) {
  const name = fixture.template ?? fixture.domain;
  const template = fixtures.templates[name];
  if (template === undefined) {
    throw new Error(`fixture ${fixture.id} names an unknown template`);
  }
  return template;
}

describe('managed-child-run-record/1 shared contract', () => {
  // 【補足】種類ごとのタスク投影と有効化ゲートの検証:
  // - shell → 'background_shell'、child_agent → 'child_agent'、workflow → 'workflow' タスクとして投影される
  // - child_run ドメイン自体は通常の有効ドメイン一覧に入らず、種類ごとのゲート
  //   （MANAGED_SESSION_ENABLED_CHILD_RUN_KINDS）で投稿可否を決める。未知の種類は拒否される
  // - 受領通知（acceptance notification）を出すのは子セッション系（child_agent / workflow）だけ
  it('projects per-kind tasks behind a per-kind enablement gate', () => {
    // H4b admitted the child_agent kind, H3's enablement (#13856) admitted
    // shell and the workflow runtime slice (#13803) admits the workflow
    // kind with its runtime in place; the domain itself still stays off the
    // plain enabled list.
    //
    // 日本語
    // H4b で child_agent 種別が受け入れられ、H3 の有効化（#13856）で shell が、ワークフローの
    // ランタイムスライス（#13803）でランタイムが揃った workflow 種別が受け入れられた。
    // ただしドメイン自体は依然として通常の有効一覧には入らない。
    const body = MANAGED_EXTENSION_RECORD_BODIES.child_run!;
    expect(
      body.taskKindOf(parseChildRun(fixtures.templates['child_run'])),
    ).toBe('background_shell');
    expect(
      body.taskKindOf(parseChildRun(fixtures.templates['child_agent'])),
    ).toBe('child_agent');
    expect(body.taskKindOf(parseChildRun(fixtures.templates['workflow']))).toBe(
      'workflow',
    );
    expect(MANAGED_TASK_KINDS).toContain('background_shell');
    expect(MANAGED_TASK_KINDS).toContain('child_agent');
    expect(MANAGED_TASK_KINDS).toContain('workflow');
    expect(MANAGED_SESSION_ENABLED_DOMAINS).not.toContain('child_run');
    expect(MANAGED_SESSION_ENABLED_CHILD_RUN_KINDS).toEqual([
      'child_agent',
      'shell',
      'workflow',
    ]);
    expect(() =>
      assertManagedSessionChildRunKindEnabled('child_agent'),
    ).not.toThrow();
    expect(() =>
      assertManagedSessionChildRunKindEnabled('shell'),
    ).not.toThrow();
    expect(() =>
      assertManagedSessionChildRunKindEnabled('workflow'),
    ).not.toThrow();
    expect(() => assertManagedSessionChildRunKindEnabled('unknown')).toThrow(
      'domain child_run kind unknown is registered but not enabled for submission.',
    );
    // Only child Sessions post acceptance notifications: an enabled
    // background shell run never rides the child wake predicates.
    //
    // 日本語
    // 受領通知を投稿するのは子セッションだけである。有効化されたバックグラウンドシェルの実行が、
    // 子の起床（wake）判定条件に乗ることはない。
    expect(CHILD_NOTIFICATION_SOURCES).toEqual(['child_agent', 'workflow']);
    expect(isChildNotificationSource('shell')).toBe(false);
  });

  // 【補足】フィクスチャ側の許可キー・固定キー・停止理由（stopReason）の語彙を、TS 側の定数・期待値で固定する。
  // 片方だけが契約を変えるとここで失敗する。停止理由は run の終端状態（settled / failed / cancelled）ごとに分かれる。
  it('pins the closed keys and the closed stop-reason vocabulary', () => {
    expect([...fixtures.keys].sort()).toEqual(
      [
        'commandRef',
        'exitCode',
        'exitSignal',
        'kind',
        'outputRef',
        'ownerScopeId',
        'run',
        'shellId',
        'startReceiptRef',
        'stopReason',
        'stopRequested',
      ].sort(),
    );
    expect([...fixtures.fixedKeys].sort()).toEqual(
      ['commandRef', 'kind', 'ownerScopeId', 'shellId'].sort(),
    );
    expect(fixtures.stopReasons).toEqual({
      settled: [...CHILD_RUN_STOP_REASONS.settled],
      failed: [...CHILD_RUN_STOP_REASONS.failed],
      cancelled: [...CHILD_RUN_STOP_REASONS.cancelled],
    });
    expect(fixtures.childAgentKeys).toEqual(
      [
        'childRunId',
        'childSessionId',
        'completion',
        'depth',
        'inputRef',
        'kind',
        'ownerScopeId',
        'predecessorChildRunId',
        'resultRef',
        'resultVersion',
        'rootSessionId',
        'run',
        'stopReason',
        'stopRequested',
        'terminalReceiptRef',
        'workspaceMode',
        'workingDirectory',
      ].sort(),
    );
    expect(fixtures.childAgentFixedKeys).toEqual(
      [
        'childRunId',
        'completion',
        'depth',
        'inputRef',
        'kind',
        'ownerScopeId',
        'predecessorChildRunId',
        'rootSessionId',
        'workspaceMode',
        'workingDirectory',
      ].sort(),
    );
    expect(fixtures.childAgentStopReasons).toEqual({
      settled: [...CHILD_AGENT_STOP_REASONS.settled],
      failed: [...CHILD_AGENT_STOP_REASONS.failed],
      cancelled: [...CHILD_AGENT_STOP_REASONS.cancelled],
    });
  });

  // 【補足】単体ケースの検証: valid ならパース結果が入力と等しく凍結（不変）されていること、
  // 不正なら指定のエラー文言を含む例外になること。最後に isStart の判定を確認する。
  it.each(fixtures.cases)('$id', (fixture) => {
    const body = MANAGED_EXTENSION_RECORD_BODIES[fixture.domain]!;
    const record = merge(templateOf(fixture), fixture.patch);
    if (fixture.valid) {
      const parsed = body.parse(record);
      // The committed body round-trips the input and is deeply frozen.
      // コミットされる本体は入力をそのまま往復し（等しく）、深く凍結されている。
      expect(parsed.record).toEqual(record);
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
      expect(() => body.parse(record)).toThrow(fixture.error as string);
    }
    expect(body.isStart(record)).toBe(fixture.start);
  });

  // 【補足】遷移ケース: before → after が正当な後継リビジョンかどうか（isSuccessor）が期待どおりかを確認する。
  it.each(fixtures.successors)('$id', (fixture) => {
    const template = templateOf(fixture);
    expect(
      MANAGED_EXTENSION_RECORD_BODIES[fixture.domain]!.isSuccessor(
        merge(template, fixture.before),
        merge(template, fixture.after),
      ),
    ).toBe(fixture.valid);
  });

  // 【補足】isChildSessionRun() が種類名で子セッション系（child_agent / workflow）を判定し、
  // shell や未登録の種類は false になる（既定で子セッションのルールに加わらない）ことを確認する。
  it('classifies each child Session kind by name', () => {
    expect(
      isChildSessionRun(parseChildRun(fixtures.templates['child_agent'])),
    ).toBe(true);
    expect(
      isChildSessionRun(parseChildRun(fixtures.templates['workflow'])),
    ).toBe(true);
    expect(
      isChildSessionRun(parseChildRun(fixtures.templates['child_run'])),
    ).toBe(false);
    // The parse refuses any other kind before this runs; past it, an
    // unlisted kind still joins no child Session rule by default.
    //
    // 日本語
    // パースはこれが実行される前に他の種類を拒否する。それを通り抜けたとしても、
    // 一覧に無い種類は既定ではどの子セッションのルールにも加わらない。
    // 【補足】`as unknown as AnyChildRun` は型チェックを意図的に迂回する二段キャスト（テストで不正値を作るため）。
    expect(
      isChildSessionRun({
        ...parseChildRun(fixtures.templates['child_agent']),
        kind: 'unregistered',
      } as unknown as AnyChildRun),
    ).toBe(false);
  });

  // 【補足】シェル専用の入口 parseChildShellRun() は子セッション系の本体を拒否し、shell だけを受け付ける。
  // シェル実行の処理系に子エージェントのレコードが紛れ込むのを防ぐ。
  it('refuses a child Session body at the shell-only entry point', () => {
    expect(() => parseChildShellRun(fixtures.templates['child_agent'])).toThrow(
      "Child run kind must be 'shell' for this consumer, got child_agent.",
    );
    expect(() => parseChildShellRun(fixtures.templates['workflow'])).toThrow(
      "Child run kind must be 'shell' for this consumer, got workflow.",
    );
    expect(parseChildShellRun(fixtures.templates['child_run']).kind).toBe(
      'shell',
    );
  });
});
