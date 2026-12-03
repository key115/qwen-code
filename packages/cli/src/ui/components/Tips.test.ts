/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI が表示する「ヒント（tips）」の選択ロジック selectTip()
// （../../services/tips/ 配下）のテスト。ヒントは起動時（'startup'）とモデル応答後（'post-response'）に表示され、
// 応答後のヒントはコンテキストウィンドウの使用量（トークン数）に応じて「圧縮（/compress）を勧める」などの内容を選ぶ。
// TipHistory は「どのヒントをいつ表示したか」を JSON ファイルに記録し、同じヒントの連続表示（クールダウン中）を避ける。
// 【補足】ファイル名は Tips.test.ts だが、テスト対象は UI コンポーネントではなく services/tips のロジック。
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it, expect } from 'vitest';
import {
  selectTip,
  tipRegistry,
  type TipContext,
} from '../../services/tips/index.js';
import { TipHistory } from '../../services/tips/tipHistory.js';

// 【補足】テストで作った一時 JSON ファイルのパスを記録しておき、afterEach でまとめて削除する。
const tempPaths: string[] = [];

// 【補足】OS の一時ディレクトリ配下に、衝突しないランダムなファイル名を作る（TipHistory の保存先として使う）。
function tmpPath(): string {
  const p = join(
    tmpdir(),
    `test-tips-${Date.now()}-${Math.random().toString(36).slice(2)}.json`,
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

// 【補足】selectTip に渡す判定材料（TipContext）を作るヘルパー。既定はコンテキスト 100 万トークンの新規ユーザー。
// Partial<TipContext> は「全プロパティが省略可能になった TipContext」型で、必要な項目だけ上書きできる。
function createContext(overrides: Partial<TipContext> = {}): TipContext {
  return {
    lastPromptTokenCount: 0,
    contextWindowSize: 1_000_000,
    sessionPromptCount: 0,
    sessionCount: 1,
    platform: 'linux',
    // Matches computeThresholds(1_000_000) — kept inline so this test stays
    // hermetic to the registry's tier logic rather than re-deriving constants.
    //
    // 日本語
    // computeThresholds(1_000_000) の結果と一致させた値。ここに直接書いておくことで、このテストを
    // レジストリ側の段階（tier）判定ロジックから独立させ、定数を再計算しないようにしている。
    // 【補足】warn = 警告、auto = 自動圧縮、hard = 強制的な上限、effectiveWindow = 実効ウィンドウサイズ（トークン数）。
    thresholds: {
      warn: 830_000,
      auto: 850_000,
      hard: 977_000,
      effectiveWindow: 980_000,
    },
    ...overrides,
  };
}

// 【補足】空の履歴（セッション 1 回目・表示済みヒントなし）を一時ファイルに紐づけて作る。
function createHistory(): TipHistory {
  return new TipHistory({ sessionCount: 1, tips: {} }, tmpPath());
}

// 【補足】selectTip(トリガー種別, 状況, ヒント登録簿, 表示履歴) が状況に合うヒントを 1 つ返す（無ければ null）ことを検証する。
describe('selectTip', () => {
  // 【補足】新規ユーザーの起動時には何らかの startup ヒントが返ることを確認。`tip!` は「null ではない」と TypeScript に伝える非 null アサーション。
  it('returns a startup tip for new user', () => {
    const ctx = createContext({ sessionCount: 1 });
    const history = createHistory();
    const tip = selectTip('startup', ctx, tipRegistry, history);
    expect(tip).not.toBeNull();
    expect(tip!.trigger).toBe('startup');
  });

  // 【補足】使用量が auto〜hard の間なら「context-high」（コンテキストが多い）ヒントになることを確認。
  it('returns context-high tip when context usage is high', () => {
    const ctx = createContext({
      // Between auto (850K) and hard (977K) — context-high band.
      // 訳: auto（85 万）と hard（97.7 万）の間 = context-high の帯域。
      lastPromptTokenCount: 970_000,
      contextWindowSize: 1_000_000,
      sessionPromptCount: 10,
    });
    const history = createHistory();
    const tip = selectTip('post-response', ctx, tipRegistry, history);
    expect(tip).not.toBeNull();
    expect(tip!.id).toBe('context-high');
  });

  // 【補足】使用量が hard 以上なら「context-critical」（危険域）ヒントになることを確認。
  it('returns context-critical tip when context usage is critical', () => {
    const ctx = createContext({
      // At/above hard (977K) — context-critical band.
      // 訳: hard（97.7 万）以上 = context-critical の帯域。
      lastPromptTokenCount: 980_000,
      contextWindowSize: 1_000_000,
      sessionPromptCount: 10,
    });
    const history = createHistory();
    const tip = selectTip('post-response', ctx, tipRegistry, history);
    expect(tip).not.toBeNull();
    expect(tip!.id).toBe('context-critical');
  });

  // 【補足】使用量が warn〜auto の間でセッションが長い（10 プロンプト）なら、圧縮機能を紹介する compress-intro ヒントになることを確認。
  it('returns compress-intro tip when context is moderate and session is long', () => {
    const ctx = createContext({
      // Between warn (830K) and auto (850K) — compress-intro band.
      // 訳: warn（83 万）と auto（85 万）の間 = compress-intro の帯域。
      lastPromptTokenCount: 840_000,
      contextWindowSize: 1_000_000,
      sessionPromptCount: 10,
    });
    const history = createHistory();
    const tip = selectTip('post-response', ctx, tipRegistry, history);
    expect(tip).not.toBeNull();
    expect(tip!.id).toBe('compress-intro');
  });

  // 【補足】使用量が少ないうちは、応答後のヒントを出さない（null）ことを確認。
  it('returns null for post-response when context usage is low', () => {
    const ctx = createContext({
      lastPromptTokenCount: 100_000,
      contextWindowSize: 1_000_000,
      sessionPromptCount: 2,
    });
    const history = createHistory();
    const tip = selectTip('post-response', ctx, tipRegistry, history);
    expect(tip).toBeNull();
  });

  // 【補足】一度表示したヒントは、クールダウン期間内（同じプロンプト数）には再表示されないことを確認。
  it('respects cooldown — does not re-show same tip within cooldown period', () => {
    const ctx = createContext({
      lastPromptTokenCount: 970_000,
      contextWindowSize: 1_000_000,
      sessionPromptCount: 10,
    });
    const history = createHistory();

    // First selection should return context-high
    // 訳: 最初の選択では context-high が返るはず。
    const tip1 = selectTip('post-response', ctx, tipRegistry, history);
    expect(tip1!.id).toBe('context-high');

    // Record it as shown
    // 訳: 表示済みとして履歴に記録する（第 2 引数は表示時のプロンプト数）。
    history.recordShown(tip1!.id, 10);

    // Same prompt count — should be cooled down, skip context-high
    // 訳: 同じプロンプト数のまま = クールダウン中なので context-high はスキップされるはず。
    const tip2 = selectTip('post-response', ctx, tipRegistry, history);
    // Should either be null or a different tip
    // 訳: null か、別のヒントのどちらかになるはず。
    expect(tip2?.id).not.toBe('context-high');
  });

  // 【補足】新規ユーザー向けヒント（優先度 70）が起動時に選ばれることを確認。
  it('selects a new-user tip for brand new users', () => {
    const ctx = createContext({ sessionCount: 1 });
    const history = createHistory();
    const tip = selectTip('startup', ctx, tipRegistry, history);
    // New user tips have priority 70, so one of them should be selected
    // 訳: 新規ユーザー向けヒントは優先度 70 なので、そのいずれかが選ばれるはず。
    expect(tip).not.toBeNull();
    expect(tip!.priority).toBe(70);
  });

  // 【補足】LRU（Least Recently Used: 最も長く表示されていないものを優先）方式で、起動時ヒントがセッションごとに入れ替わることを確認。
  it('rotates startup tips across sessions via LRU', () => {
    const ctx = createContext({ sessionCount: 1 });
    const history = createHistory();

    // Pick first tip
    // 訳: 1 つ目のヒントを選ぶ。
    const tip1 = selectTip('startup', ctx, tipRegistry, history);
    expect(tip1).not.toBeNull();
    history.recordShown(tip1!.id, 0);

    // Pick second tip — should be different due to LRU
    // 訳: 2 つ目のヒントを選ぶ。LRU により 1 つ目とは別のものになるはず。
    const tip2 = selectTip('startup', ctx, tipRegistry, history);
    expect(tip2).not.toBeNull();
    expect(tip2!.id).not.toBe(tip1!.id);
  });

  // 【補足】利用回数の多いユーザー（25 セッション）でも、insight コマンドの紹介など優先度 70 のヒントが選ばれることを確認。
  it('returns a priority-70 tip for experienced users with insight available', () => {
    const ctx = createContext({ sessionCount: 25 });
    const history = createHistory();
    const tip = selectTip('startup', ctx, tipRegistry, history);
    // insight-command has priority 70, same as other new-user tips
    // 訳: insight-command は他の新規ユーザー向けヒントと同じ優先度 70。
    expect(tip).not.toBeNull();
    expect(tip!.priority).toBe(70);
  });
});
