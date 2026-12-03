/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: auto-classifier.ts の AutoClassifier（auto モードの中枢。プロセスで 1 つ）が、
// セッション ID ごと・エージェントごとに状態を正しく分けて保持するか（所有関係）を検証する。
// 分類器の判断内容そのものは classifier.test.ts、判定の流れは auto-classifier-view.test.ts が担当。
// 1 プロセスで複数セッション（例: デーモンやサブエージェント）が動くため、状態の混線は権限の取り違えに直結する。

import { LlmAutoJudge } from './auto-judge.js';

/**
 * `AutoClassifier` is process-wide; everything it caches is keyed by session id
 * and everything per agent lives on that agent's view. These tests are about
 * that ownership, not about the classifier's judgement — `classifier.test.ts`
 * covers the prompt and `resolver.test.ts` the decision procedure.
 *
 * 日本語
 * `AutoClassifier` はプロセス全体で共有される。キャッシュするものはすべてセッション ID をキーにし、
 * エージェントごとの状態はそのエージェントのビュー（view）に置く。これらのテストはその「所有関係」を
 * 扱うもので、分類器の判断内容は対象外 — プロンプトは `classifier.test.ts`、
 * 判定手順は `resolver.test.ts` が扱う。
 * 【注意: 実装との差異】`resolver.test.ts` はこのディレクトリに存在しない。判定手順のテストは
 * 現在 auto-classifier-view.test.ts が担っている（【推測】リネーム前の名前が残ったもの）。
 */

import { describe, it, expect } from 'vitest';
import {
  AutoClassifier,
  type AutoClassifierSession,
} from './auto-classifier.js';
import { buildClassifierSystemPrompt } from './classifier.js';
import type { AutoModeDenial } from './denials.js';
import type { PermissionRules } from '../../manager/decision/index.js';

// 【補足】拒否ログ 1 件分のテストデータを作るヘルパー。
function denial(display: string): AutoModeDenial {
  return { toolName: 'Bash', display, reason: 'blocked', timestamp: 1 };
}

// 【補足】userSettings 由来の allow ルールだけを持つ権限ルール集合を作る。`...allow` は可変長引数（Java の String...）。
function rules(...allow: string[]): PermissionRules {
  return { allow: { userSettings: allow }, deny: {}, ask: {} };
}

// 【補足】最小限の AutoClassifierSession を作る。overrides で judges などを足せる。
function session(
  id: string,
  overrides: Partial<AutoClassifierSession> = {},
): AutoClassifierSession {
  return {
    getSessionId: () => id,
    getMessages: () => [],
    getToolLookup: () => ({ get: () => undefined }),
    ...overrides,
  };
}

// 【補足】JEV 設定ファイルを読まずに常に LLM 分類器を使うよう固定したテスト用サブクラス。
class TestClassifier extends AutoClassifier {
  protected override readJevSettings() {
    return { classifier: 'llm' as const };
  }
}

// 【補足】ビュー（エージェントごとの判定窓口）のキャッシュと解放の検証。
describe('AutoClassifier — views', () => {
  // 【補足】同じ (セッション, エージェント) なら同じインスタンスを返し、どちらかが違えば別インスタンスになること。
  it('creates one view per (session, agent) pair', () => {
    const classifier = new TestClassifier();
    expect(classifier.getView('s1', 'agent')).toBe(
      classifier.getView('s1', 'agent'),
    );
    expect(classifier.getView('s1', 'agent')).not.toBe(
      classifier.getView('s2', 'agent'),
    );
    expect(classifier.getView('s1', 'agent')).not.toBe(
      classifier.getView('s1', 'other'),
    );
  });

  // 【補足】releaseView() はそのビューだけを破棄し（次回は新規作成）、同じセッションの他エージェントのビューは残ること。
  it('releases a view without touching its siblings', () => {
    const classifier = new TestClassifier();
    const view = classifier.getView('s1', 'agent');
    classifier.releaseView('s1', 'agent');
    expect(classifier.getView('s1', 'agent')).not.toBe(view);
    expect(classifier.getView('s1', 'other')).toBe(
      classifier.getView('s1', 'other'),
    );
  });

  // 【補足】セッション終了時の disposeSession() で、ビュー・拒否ログ・終了通知フラグがすべて消えること（メモリリーク防止）。
  it('drops every view and every session slot on disposeSession', () => {
    const classifier = new TestClassifier();
    const view = classifier.getView('s1', 'agent');
    classifier.recordDenial('s1', denial('rm -rf /'));
    classifier.setNeedsExitAttachment('s1', true);
    classifier.disposeSession('s1');
    expect(classifier.getView('s1', 'agent')).not.toBe(view);
    expect(classifier.getDenials('s1')).toEqual([]);
    expect(classifier.consumeNeedsExitAttachment('s1')).toBe(false);
  });
});

describe('AutoClassifier — availability', () => {
  // 【補足】isAvailable() は、セッションが LLM 判定器（judges.llm）を提供しているときだけ true。
  // 未提供なら auto モードは分類器を使えず、ユーザー確認に戻すことになる。
  it('is available when the session supplies an LLM judge', () => {
    const classifier = new TestClassifier();
    expect(classifier.isAvailable(undefined)).toBe(false);
    expect(classifier.isAvailable(session('s1'))).toBe(false);
    expect(
      classifier.isAvailable(
        session('s1', { judges: { llm: new LlmAutoJudge(async () => ({ shouldBlock: false, reason: '' })) } }),
      ),
    ).toBe(true);
  });

  // 【補足】ユーザーが設定した自然言語ルール（例: 'Rule one'）が分類器のシステムプロンプトに埋め込まれること。
  // ルール未指定なら classifier.ts の既定プロンプトと完全一致すること。
  it('folds user rules into the system prompt', () => {
    const classifier = new TestClassifier();
    expect(classifier.buildSystemPrompt({ allow: ['Rule one'] })).toContain(
      'Rule one',
    );
    expect(classifier.buildSystemPrompt()).toBe(
      buildClassifierSystemPrompt(undefined),
    );
  });
});

describe('AutoClassifier — per-session state', () => {
  // 【補足】拒否ログはセッションごとに独立し、別セッションの clearDenials() が影響しないこと。
  it('keeps refusal lists separate', () => {
    const classifier = new TestClassifier();
    classifier.recordDenial('first', denial('first session command'));
    expect(classifier.getDenials('first')).toHaveLength(1);
    expect(classifier.getDenials('second')).toEqual([]);

    classifier.clearDenials('second');
    expect(classifier.getDenials('first')).toHaveLength(1);
  });

  // 【補足】拒否ログの表示文字列は 200 文字に切り詰め、件数は最大 20 件（古いものから追い出す）であること。
  // 1 件目（500 文字）+ 25 件を記録し、残るのは直近 20 件で最後が 'command 24' になる。
  it('truncates the display field and evicts past the cap', () => {
    const classifier = new TestClassifier();
    classifier.recordDenial('s1', denial('x'.repeat(500)));
    expect(classifier.getDenials('s1')[0].display).toHaveLength(200);
    for (let i = 0; i < 25; i++) {
      classifier.recordDenial('s1', denial(`command ${i}`));
    }
    const denials = classifier.getDenials('s1');
    expect(denials).toHaveLength(20);
    expect(denials[19].display).toBe('command 24');
  });

  // 【補足】「auto モード終了」通知フラグはセッションごとで、consume すると false に戻る（1 回限り）こと。
  // session-permission-manager.ts が立て、attachments/generators/auto-mode-generators.ts が消費してモデルに通知する。
  it('keeps the exit flag per session and one-shot', () => {
    const classifier = new TestClassifier();
    expect(classifier.consumeNeedsExitAttachment('first')).toBe(false);
    classifier.setNeedsExitAttachment('first', true);
    expect(classifier.consumeNeedsExitAttachment('second')).toBe(false);
    expect(classifier.consumeNeedsExitAttachment('first')).toBe(true);
    expect(classifier.consumeNeedsExitAttachment('first')).toBe(false);
  });

  // 【補足】auto モード突入時に外した危険な allow ルール（例: Bash(python:*) は任意コード実行を素通りさせる）の
  // 退避先（stash）がセッションごとであること。復元は同じセッションでのみ元に戻る。
  it('keeps the dangerous-rule stash per session', () => {
    const classifier = new TestClassifier();
    const original = rules('Bash(python:*)');
    const stripped = classifier.stripDangerousAllowRules('first', original);
    expect(stripped.allow.userSettings).toEqual([]);

    // A different session never sees the first session's stash.
    // 別のセッションからは、1 つ目のセッションの退避ルールは決して見えない。
    expect(
      classifier.restoreDangerousAllowRules('second', stripped).allow
        .userSettings,
    ).toEqual([]);
    expect(
      classifier.restoreDangerousAllowRules('first', stripped).allow
        .userSettings,
    ).toEqual(['Bash(python:*)']);
  });
});
