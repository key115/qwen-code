/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it, expect } from 'vitest';
import { selectTip } from './tipScheduler.js';
import { TipHistory } from './tipHistory.js';
import type { ContextualTip, TipContext } from './tipRegistry.js';

// 【補足】このファイルの役割: tips/tipScheduler.ts の selectTip()（次に表示するヒントを 1 件選ぶ関数）
// の単体テスト。selectTip は次の順で候補を絞り込む:
//   1. trigger（'startup' = 起動時 / 'post-response' = 応答後）が一致するもの
//   2. isRelevant(context) が true のもの（例外を投げたものは除外）
//   3. TipHistory.isCooledDown() でクールダウンが明けているもの
//   4. priority 降順 → getLastShown() 昇順（LRU）でソートし先頭を返す
// 本物の tipRegistry ではなく、テスト用の架空ヒント tipA/tipB/tipC を渡して各ステップを個別に検証する。
// TipHistory も本物を使うが、保存先は一時ファイル（afterEach で削除）にしている。

// 【補足】一時ファイルのパスを記録し、afterEach で削除するための配列（tipHistory.test.ts と同じ仕組み）。
const tempPaths: string[] = [];

function tmpPath(): string {
  const p = join(
    tmpdir(),
    `test-scheduler-${Date.now()}-${Math.random().toString(36).slice(2)}.json`,
  );
  tempPaths.push(p);
  return p;
}

afterEach(() => {
  for (const p of tempPaths) {
    rmSync(p, { force: true });
  }
  tempPaths.length = 0;
});

// 【補足】既定値入りの TipContext を作り、overrides で一部だけ上書きできるヘルパー。
// Partial<TipContext> は「全プロパティを省略可能にした型」で、必要な項目だけ渡せる。
function createContext(overrides: Partial<TipContext> = {}): TipContext {
  return {
    lastPromptTokenCount: 0,
    contextWindowSize: 1_000_000,
    sessionPromptCount: 5,
    sessionCount: 10,
    platform: 'linux',
    ...overrides,
  };
}

function createHistory(): TipHistory {
  return new TipHistory({ sessionCount: 10, tips: {} }, tmpPath());
}

// 【補足】テスト用の架空ヒント。tipA と tipB は応答後（post-response）用で priority が 10 と 20、
// tipC は起動時（startup）用。isRelevant は常に true にして、他の絞り込み条件だけを試せるようにしている。
const tipA: ContextualTip = {
  id: 'tip-a',
  content: 'Tip A content',
  trigger: 'post-response',
  isRelevant: () => true,
  cooldownPrompts: 3,
  priority: 10,
};

const tipB: ContextualTip = {
  id: 'tip-b',
  content: 'Tip B content',
  trigger: 'post-response',
  isRelevant: () => true,
  cooldownPrompts: 3,
  priority: 20,
};

const tipC: ContextualTip = {
  id: 'tip-c',
  content: 'Tip C content',
  trigger: 'startup',
  isRelevant: () => true,
  cooldownPrompts: 0,
  priority: 10,
};

describe('selectTip', () => {
  // 【補足】候補が 1 件もなければ null（呼び出し側はヒントを表示しない）。
  it('returns null for empty tips', () => {
    const result = selectTip(
      'post-response',
      createContext(),
      [],
      createHistory(),
    );
    expect(result).toBeNull();
  });

  // 【補足】'startup' で呼ぶと、priority がより高い tipB があっても trigger が一致する tipC だけが選ばれる。
  it('filters by trigger type', () => {
    const history = createHistory();
    const result = selectTip(
      'startup',
      createContext(),
      [tipA, tipB, tipC],
      history,
    );
    expect(result).not.toBeNull();
    expect(result!.id).toBe('tip-c');
  });

  // 【補足】どちらも条件を満たすとき、priority が大きい tipB（20）が tipA（10）より優先される。
  it('selects highest priority tip', () => {
    const history = createHistory();
    const result = selectTip(
      'post-response',
      createContext(),
      [tipA, tipB],
      history,
    );
    expect(result!.id).toBe('tip-b');
  });

  // 【補足】priority が同じ場合は、表示が古い（または一度も表示されていない）ものを優先する。
  // 同じヒントばかり出ないようにローテーションさせるための仕組み。
  it('uses LRU for equal priority — prefers never-shown tip', () => {
    const history = createHistory();
    const tipX: ContextualTip = { ...tipA, id: 'tip-x', priority: 10 };
    const tipY: ContextualTip = { ...tipA, id: 'tip-y', priority: 10 };

    // Show tip-x first (gets high session-shown score)
    // 先に tip-x を表示済みにする（セッション内表示済みなので高いスコアになる）
    history.recordShown('tip-x', 1);

    const ctx = createContext({ sessionPromptCount: 10 });
    const result = selectTip('post-response', ctx, [tipX, tipY], history);
    // tip-y was never shown (lastShown=0), so it should be selected (LRU)
    // tip-y は未表示（lastShown=0）なので、LRU によりこちらが選ばれるはず
    expect(result!.id).toBe('tip-y');
  });

  // 【補足】クールダウン中のヒントは候補から外れ、他に候補がなければ null になることを確認する。
  it('respects cooldown', () => {
    const history = createHistory();
    const tip: ContextualTip = {
      ...tipA,
      cooldownPrompts: 5,
    };

    // Show at prompt 3
    // 3 回目のプロンプトで表示したことにする
    history.recordShown(tip.id, 3);

    // At prompt 5, cooldown not met (5 - 3 = 2 < 5)
    // 5 回目の時点ではクールダウン未達（5 - 3 = 2 < 5）なので選ばれない
    const ctx1 = createContext({ sessionPromptCount: 5 });
    const result1 = selectTip('post-response', ctx1, [tip], history);
    expect(result1).toBeNull();

    // At prompt 8, cooldown met (8 - 3 = 5 >= 5)
    // 8 回目の時点ではクールダウン達成（8 - 3 = 5 >= 5）なので再び選ばれる
    const ctx2 = createContext({ sessionPromptCount: 8 });
    const result2 = selectTip('post-response', ctx2, [tip], history);
    expect(result2!.id).toBe('tip-a');
  });

  // 【補足】priority が高くても isRelevant() が false のヒントは除外される。
  it('skips tips where isRelevant returns false', () => {
    const history = createHistory();
    const irrelevant: ContextualTip = {
      ...tipB,
      isRelevant: () => false,
    };
    const result = selectTip(
      'post-response',
      createContext(),
      [irrelevant, tipA],
      history,
    );
    expect(result!.id).toBe('tip-a');
  });

  // 【補足】isRelevant() が例外を投げても selectTip 全体は失敗せず、そのヒントだけを除外する。
  // ヒントは補助機能なので、1 件の不具合で CLI の応答表示が止まることを防ぐ。
  it('handles isRelevant throwing an error', () => {
    const history = createHistory();
    const broken: ContextualTip = {
      ...tipB,
      isRelevant: () => {
        throw new Error('boom');
      },
    };
    const result = selectTip(
      'post-response',
      createContext(),
      [broken, tipA],
      history,
    );
    expect(result!.id).toBe('tip-a');
  });
});
