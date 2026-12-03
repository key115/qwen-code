/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup } from 'ink-testing-library';
import { ContextUsage } from './ContextUsage.js';
import type {
  ContextCategoryBreakdown,
  ContextThresholds,
  ContextTier,
} from '../../types.js';

// 【補足】このファイルの役割: `/context` コマンドの結果を描画する ContextUsage.tsx の表示テスト。
// ink-testing-library で描画し、lastFrame()（最後に描画された端末の文字列）に期待するラベルや数値が
// 含まれるかを検証する。主な観点:
// - 指示ファイル（QWEN.md）と自動メモリを別カテゴリとして表示すること／古い形式では「Memory files」にまとめること
// - 100 万トークン級のウィンドウを「m」単位で表示すること、推定値（isEstimated）の表示文言
// - 圧縮しきい値（warn / auto / hard）セクションと、現在の段階の行に ▶ を付けること
// - 古いビルドが保存したデータ（省略可能なフィールドがない）でも `undefined tokens (NaN%)` を出さないこと
// 【補足】afterEach の cleanup() で、各テストで描画した Ink インスタンスを片付けて相互干渉を防ぐ。
afterEach(() => {
  cleanup();
});

// 【補足】自動圧縮（auto-compact）のしきい値。有効ウィンドウ 108k のうち 76.8k で警告（warn）、
// 95k で自動圧縮（auto）、105k で強制（hard）となる想定の値。
const thresholds: ContextThresholds = {
  effectiveWindow: 108_000,
  warn: 76_800,
  auto: 95_000,
  hard: 105_000,
};

// 【補足】カテゴリ別トークン内訳のテスト用データを作るヘルパー。currentTier（現在の段階）は必須で、
// 他の項目は overrides で部分的に上書きできる（Partial<T> は T の全プロパティを省略可能にした型）。
function makeBreakdown(
  currentTier: ContextTier,
  overrides: Partial<ContextCategoryBreakdown> = {},
): ContextCategoryBreakdown {
  return {
    systemPrompt: 5000,
    builtinTools: 8000,
    mcpTools: 0,
    memoryFiles: 200,
    skills: 1000,
    messages: 0,
    freeSpace: 80_000,
    autocompactBuffer: 33_000,
    thresholds,
    currentTier,
    ...overrides,
  };
}

// 【補足】instructionFiles（QWEN.md などの指示ファイル）が内訳にあれば、自動メモリとは別の行として表示し、
// 古い合算ラベル「Memory files」は出さないこと。
it('renders instructions independently from auto memory', () => {
  const { lastFrame } = render(
    <ContextUsage
      modelName="qwen3-coder"
      totalTokens={50000}
      contextWindowSize={128000}
      breakdown={makeBreakdown('safe', { instructionFiles: 100 })}
      builtinTools={[]}
      mcpTools={[]}
      skills={[]}
      instructionFiles={[{ path: 'QWEN.md', tokens: 100 }]}
      memoryFiles={[{ path: 'auto memory', tokens: 200 }]}
      showDetails={true}
    />,
  );
  expect(lastFrame()).toMatch(/Instruction files\s+100 tokens/);
  expect(lastFrame()).toMatch(/Auto memory\s+200 tokens/);
  expect(lastFrame()).toContain('QWEN.md');
  expect(lastFrame()).not.toContain('Memory files');
});

it.each([false, true])(
  // 【補足】instructionFiles を持たない古いデータでは、従来どおり「Memory files」1 行にまとめて表示すること。
  // 明細（QWEN.md のファイル名）は showDetails が true のときだけ出る。
  'preserves the combined memory category in legacy Ink snapshots (details: %s)',
  (showDetails) => {
    const { lastFrame } = render(
      <ContextUsage
        modelName="legacy-model"
        totalTokens={14200}
        contextWindowSize={128000}
        breakdown={makeBreakdown('safe', { freeSpace: 80_800 })}
        builtinTools={[]}
        mcpTools={[]}
        skills={[]}
        memoryFiles={[{ path: 'QWEN.md', tokens: 200 }]}
        showDetails={showDetails}
      />,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toMatch(/Memory files\s+200 tokens/);
    expect(frame).not.toContain('Instruction files');
    expect(frame).not.toContain('Auto memory');
    expect(frame.includes('QWEN.md')).toBe(showDetails);
  },
);

describe('ContextUsage — CompactionThresholds section (review #4168 R1.6)', () => {
  it('shows a million-token context window in millions', () => {
    // 【補足】コンテキストウィンドウのサイズ表示の単位切り替え。999_950 は四捨五入で 1.0m になる境界、
    // 999_949 は 999.9k のまま、という丸めの境界値を確認している。
    const frame = (contextWindowSize: number) =>
      render(
        <ContextUsage
          modelName="coder-model"
          totalTokens={50_000}
          contextWindowSize={contextWindowSize}
          breakdown={makeBreakdown('safe')}
          builtinTools={[]}
          mcpTools={[]}
          memoryFiles={[]}
          skills={[]}
          showDetails={false}
        />,
      ).lastFrame() ?? '';

    expect(frame(2_000_000)).toContain('2.0m tokens');
    expect(frame(1_000_000)).toContain('1.0m tokens');
    expect(frame(1_000_000)).not.toContain('1000.0k');
    expect(frame(999_950)).toContain('1.0m tokens');
    expect(frame(999_949)).toContain('999.9k tokens');
  });

  it('keeps a loaded skill name and listing cost on one line with one body-cost label', () => {
    // 【補足】読み込み済み（loaded）スキルの行は、名前と一覧のコストを 1 行に収め、本文分のコスト
    // 「body loaded」ラベルは 1 回だけ（+5.0k tokens として）別に表示すること。
    const name = 'agent-reproduce-feature';
    const { lastFrame } = render(
      <ContextUsage
        modelName="qwen3-coder"
        totalTokens={50_000}
        contextWindowSize={128_000}
        breakdown={makeBreakdown('safe', { skills: 10_000 })}
        builtinTools={[]}
        mcpTools={[]}
        memoryFiles={[]}
        skills={[{ name, tokens: 5000, loaded: true, bodyTokens: 5000 }]}
        showDetails={true}
      />,
    );
    const frame = lastFrame() ?? '';
    const skills = frame.slice(frame.lastIndexOf('Skills'));
    const nameLine = skills.split('\n').find((line) => line.includes(name));
    expect(nameLine).toBeDefined();
    expect(nameLine).toContain('5.0k tokens');
    expect(nameLine).not.toContain('body loaded');
    expect(nameLine).not.toContain('active');
    expect(skills.match(/body loaded/g)).toHaveLength(1);
    expect(skills).toContain('+5.0k tokens');
  });

  it('keeps a positive estimated count in the numeric usage view', () => {
    // 【補足】使用量が推定値でも正の値があれば、「まだ API 応答がない」ではなく数値の内訳を表示すること。
    const { lastFrame } = render(
      <ContextUsage
        modelName="qwen3-coder"
        totalTokens={50_000}
        contextWindowSize={128_000}
        breakdown={makeBreakdown('safe')}
        builtinTools={[]}
        mcpTools={[]}
        memoryFiles={[]}
        skills={[]}
        isEstimated={true}
      />,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('Token usage is estimated');
    expect(frame).toContain('Used');
    expect(frame).toContain('Messages');
    expect(frame).not.toContain('No API response yet');
  });

  it('shows an estimated history as messages when the provider total is gone (#12235)', () => {
    // 【補足】プロバイダー報告の合計（totalTokens）が 0 でも、推定した会話履歴（messages）があれば
    // Messages 行として表示すること。#12235 は関連 issue 番号。
    const frame = (messages: number) =>
      render(
        <ContextUsage
          modelName="qwen3-coder"
          totalTokens={0}
          contextWindowSize={128_000}
          breakdown={makeBreakdown('warn', { messages })}
          builtinTools={[]}
          mcpTools={[]}
          memoryFiles={[]}
          skills={[]}
          isEstimated={true}
        />,
      ).lastFrame() ?? '';

    expect(frame(90_000)).toContain('Messages');
    expect(frame(0)).not.toContain('Messages');
    // The captions follow the row: an estimated history is not
    // pre-conversation overhead.
    //
    // 日本語
    // 説明文（キャプション）も行の有無に合わせて変わる。推定した会話履歴は「会話開始前のオーバーヘッド」ではない。
    expect(frame(90_000)).toContain(
      'Estimated usage, including the conversation',
    );
    expect(frame(90_000)).not.toContain('pre-conversation');
    expect(frame(0)).toContain('Estimated pre-conversation overhead');
  });

  it('renders startup context and cached prefix while ignoring legacy residuals', () => {
    // 【補足】前半: startupContext（起動時コンテキスト）と cachedTokens（キャッシュ済みプレフィックス）は表示し、
    // 古い残余項目 unattributed（どのカテゴリにも属さない分）は表示しないこと。
    const present = render(
      <ContextUsage
        modelName="qwen3-coder"
        totalTokens={50_000}
        contextWindowSize={128_000}
        breakdown={makeBreakdown('safe', {
          startupContext: 1_200,
          unattributed: 900,
          cachedTokens: 30_000,
        })}
        builtinTools={[]}
        mcpTools={[]}
        memoryFiles={[]}
        skills={[]}
      />,
    );
    const frame = present.lastFrame() ?? '';
    expect(frame).toContain('Startup context');
    expect(frame).not.toContain('Unattributed');
    expect(frame).toContain('Cached prefix');
    present.unmount();

    // Zero-suppression half. `makeBreakdown`'s defaults omit the optional fields,
    // which is the shape of a `context_usage` item persisted by an older build
    // and replayed after `/restore`; `startupContext` is also 0 by
    // construction on a pre-first-send `/context`. Without the `> 0` guards
    // these rows render as `undefined tokens (NaN%)`.
    // Keep totalTokens positive so the cached-prefix guard is exercised.
    //
    // 日本語
    // ゼロ値を表示しない処理の検証（後半）。`makeBreakdown` の既定値は省略可能なフィールドを含まず、これは
    // 古いビルドが保存した `context_usage` アイテムを `/restore` 後に再生したときの形と同じである。
    // また、最初の送信前の `/context` では `startupContext` は構造上 0 になる。`> 0` のガードがなければ、
    // これらの行は `undefined tokens (NaN%)` と表示されてしまう。
    // キャッシュ済みプレフィックスのガードを通すため、totalTokens は正の値のままにしておく。
    const absent = render(
      <ContextUsage
        modelName="qwen3-coder"
        totalTokens={50_000}
        contextWindowSize={128_000}
        breakdown={makeBreakdown('safe')}
        builtinTools={[]}
        mcpTools={[]}
        memoryFiles={[]}
        skills={[]}
      />,
    );
    const zeroFrame = absent.lastFrame() ?? '';
    // The legend still renders, so the absences below are the guards and not
    // an empty frame.
    //
    // 日本語
    // 凡例（Usage by category）は描画されているので、下の「含まれない」は空の画面のせいではなく、
    // ガードが働いた結果だと言える。
    expect(zeroFrame).toContain('Usage by category');
    expect(zeroFrame).not.toContain('Startup context');
    expect(zeroFrame).not.toContain('Unattributed');
    expect(zeroFrame).not.toContain('Cached prefix');
  });

  it('renders the new three-tier section with all four threshold rows', () => {
    // 【補足】圧縮しきい値セクションに、有効ウィンドウと 3 つのしきい値、現在の段階の計 5 行が出ること。
    const { lastFrame } = render(
      <ContextUsage
        modelName="qwen3-coder"
        totalTokens={0}
        contextWindowSize={128_000}
        breakdown={makeBreakdown('safe')}
        builtinTools={[]}
        mcpTools={[]}
        memoryFiles={[]}
        skills={[]}
        isEstimated={true}
      />,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('Compaction thresholds');
    expect(frame).toContain('Effective window');
    expect(frame).toContain('Warn threshold');
    expect(frame).toContain('Auto threshold');
    expect(frame).toContain('Hard threshold');
    expect(frame).toContain('Current tier');
  });

  it('shows safe tier without any ▶ marker', () => {
    // 【補足】safe 段階では、どのしきい値の行にも ▶ 印を付けないこと。
    const { lastFrame } = render(
      <ContextUsage
        modelName="qwen3-coder"
        totalTokens={50_000}
        contextWindowSize={128_000}
        breakdown={makeBreakdown('safe')}
        builtinTools={[]}
        mcpTools={[]}
        memoryFiles={[]}
        skills={[]}
      />,
    );
    const frame = lastFrame() ?? '';
    // safe tier → no ▶ marker on any threshold row
    // safe 段階 → どのしきい値の行にも ▶ 印は付かない
    expect(frame).not.toContain('▶');
    // The literal word "safe" appears as the Current tier value
    // 「safe」という文字列が Current tier の値として表示される
    expect(frame).toMatch(/Current tier[\s\S]*safe/);
  });

  it('places ▶ on the warn row when currentTier === warn', () => {
    // 【補足】warn 段階では Warn threshold の行だけに ▶ を付けること。
    const { lastFrame } = render(
      <ContextUsage
        modelName="qwen3-coder"
        totalTokens={80_000}
        contextWindowSize={128_000}
        breakdown={makeBreakdown('warn')}
        builtinTools={[]}
        mcpTools={[]}
        memoryFiles={[]}
        skills={[]}
      />,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('▶');
    // ▶ は Warn threshold の行にだけ現れ、他の行には現れないこと。
    // The ▶ should appear on the Warn-threshold line and nowhere else.
    const lines = frame.split('\n');
    const warnLine = lines.find((l) => l.includes('Warn threshold')) ?? '';
    expect(warnLine).toContain('▶');
    const autoLine = lines.find((l) => l.includes('Auto threshold')) ?? '';
    expect(autoLine).not.toContain('▶');
    const hardLine = lines.find((l) => l.includes('Hard threshold')) ?? '';
    expect(hardLine).not.toContain('▶');
  });

  it('places ▶ on the hard row when currentTier === hard', () => {
    // 【補足】hard 段階では Hard threshold の行に ▶ を付けること。
    const { lastFrame } = render(
      <ContextUsage
        modelName="qwen3-coder"
        totalTokens={106_000}
        contextWindowSize={128_000}
        breakdown={makeBreakdown('hard')}
        builtinTools={[]}
        mcpTools={[]}
        memoryFiles={[]}
        skills={[]}
      />,
    );
    const frame = lastFrame() ?? '';
    const lines = frame.split('\n');
    const hardLine = lines.find((l) => l.includes('Hard threshold')) ?? '';
    expect(hardLine).toContain('▶');
    // Current tier reads `hard`
    // Current tier の値が `hard` であること
    expect(frame).toMatch(/Current tier[\s\S]*hard/);
  });

  it('orders skill rows by size whether `loaded` is false or absent (#12235)', () => {
    // `loaded?: boolean` is optional on the wire type, so a payload from an
    // older daemon omits it. Absent and `false` are the same state — not
    // loaded — so the pair must order by token cost, not by payload order.
    //
    // 日本語
    // 通信上の型では `loaded?: boolean` が省略可能なので、古いデーモンからのデータには含まれない。
    // 「省略」と `false` は同じ状態（未読み込み）なので、2 つはデータの並び順ではなくトークン数の順に並ばなければならない。
    // 【補足】for ループで並び順を入れ替えた 2 通りを描画し、どちらでも大きい big-skill が先に来ることを確認する。
    const small = { name: 'small-skill', tokens: 10, loaded: false };
    const big = { name: 'big-skill', tokens: 50 };
    for (const skills of [
      [small, big],
      [big, small],
    ]) {
      const { lastFrame, unmount } = render(
        <ContextUsage
          modelName="qwen3-coder"
          totalTokens={50_000}
          contextWindowSize={128_000}
          breakdown={makeBreakdown('safe', { skills: 60 })}
          builtinTools={[]}
          mcpTools={[]}
          memoryFiles={[]}
          skills={skills}
          showDetails={true}
        />,
      );
      const frame = lastFrame() ?? '';
      expect(frame).toContain('big-skill');
      expect(frame.indexOf('big-skill')).toBeLessThan(
        frame.indexOf('small-skill'),
      );
      unmount();
    }
  });
});
