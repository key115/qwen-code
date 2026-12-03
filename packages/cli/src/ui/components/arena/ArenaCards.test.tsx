/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { AgentStatus } from '@qwen-code/qwen-code-core';
import { renderWithProviders } from '../../../test-utils/render.js';
import { ArenaSessionCard } from './ArenaCards.js';
import type { ArenaAgentCardData } from '../../types.js';

// 【補足】このファイルの役割:
// - ./ArenaCards.tsx の ArenaSessionCard（Arena = 同じタスクを複数モデルに解かせて比較する機能の、
//   セッション全体の比較サマリーカード）の描画テスト。
// - renderWithProviders（../../../test-utils/render.ts）で Ink コンポーネントを仮想ターミナルに描画し、
//   lastFrame() で得た最終フレームの文字列に、期待する見出しや値が含まれるかを検証する。
// - ブラウザの DOM ではなく「ターミナルに出る文字列」を検証するのが Ink テストの基本形。

describe('ArenaSessionCard', () => {
  // 【補足】2 体のエージェント結果から、比較サマリーの各セクション（Status Summary / Files Modified /
  // Approach Summary / Token Efficiency）が描かれることを確認する。
  // 併せて、旧レイアウトの表形式ヘッダーや「Quick Preview」「[Select Winner →]」などの
  // 廃止された要素が出ないこと（not.toContain）も確認し、表示の後戻り（regression）を防ぐ。
  // Files Modified は「両方が変更 → common」「片方だけ → <ラベル>-only」に分類される。
  // Token Efficiency は outputTokens（15,000）と実行時間を表示し、ツール呼び出し数は出さない。
  it('renders the comparison summary sections from agent results', () => {
    const agents: ArenaAgentCardData[] = [
      {
        label: 'qwen-coder-plus',
        status: AgentStatus.IDLE,
        durationMs: 12_000,
        totalTokens: 45_000,
        inputTokens: 30_000,
        outputTokens: 15_000,
        toolCalls: 12,
        successfulToolCalls: 12,
        failedToolCalls: 0,
        rounds: 3,
        diffSummary: {
          files: [
            { path: 'src/auth.ts', additions: 200, deletions: 80 },
            { path: 'tests/auth.test.ts', additions: 45, deletions: 9 },
          ],
          additions: 245,
          deletions: 89,
        },
        modifiedFiles: ['src/auth.ts', 'tests/auth.test.ts'],
        approachSummary: 'Refactored with JWT strategy pattern.',
      },
      {
        label: 'gpt-4o',
        status: AgentStatus.IDLE,
        durationMs: 10_000,
        totalTokens: 38_000,
        inputTokens: 25_000,
        outputTokens: 13_000,
        toolCalls: 8,
        successfulToolCalls: 8,
        failedToolCalls: 0,
        rounds: 2,
        diffSummary: {
          files: [
            { path: 'src/auth.ts', additions: 120, deletions: 40 },
            { path: 'src/middleware.ts', additions: 69, deletions: 27 },
          ],
          additions: 189,
          deletions: 67,
        },
        modifiedFiles: ['src/auth.ts', 'src/middleware.ts'],
        approachSummary: 'Made inline changes with validation layer.',
      },
    ];

    const { lastFrame } = renderWithProviders(
      <ArenaSessionCard
        sessionStatus="idle"
        task="Refactor authentication"
        totalDurationMs={12_000}
        agents={agents}
        width={100}
      />,
    );

    const output = lastFrame();
    expect(output).toContain('Arena Comparison Summary');
    expect(output).not.toContain('Status    Time    Tokens   Changes');
    expect(output).toContain('Status Summary:');
    expect(output).toContain('qwen-coder-plus: Idle');
    expect(output).toContain('gpt-4o: Idle');
    expect(output).toContain('Files Modified:');
    expect(output).toContain('common: src/auth.ts');
    expect(output).toContain('qwen-coder-plus-only: tests/auth.test.ts');
    expect(output).toContain('gpt-4o-only: src/middleware.ts');
    expect(output).toContain('Approach Summary:');
    expect(output).toContain('Refactored with JWT strategy pattern.');
    expect(output).toContain('Token Efficiency:');
    expect(output).toContain('15,000 tokens');
    expect(output).toContain('15,000 tokens · runtime 12.0s');
    expect(output).not.toContain('15,000 tokens · runtime 12.0s · 12 tools');
    expect(output).not.toContain('Quick Preview:');
    expect(output).not.toContain('[View Detailed Diff]');
    expect(output).not.toContain('[Select Winner →]');
  });

  // 【補足】両エージェントが同じファイル（reader.py）だけを変更した場合、各エージェント固有の
  // グループは空になる。空グループを「none」として並べると冗長なので、表示しないことを確認する。
  // （ラベルにコロンやドットを含むモデル名 gemma4:31b / qwen2.5:14b でも崩れないかも兼ねている）
  it('hides empty per-agent unique file groups', () => {
    const agents: ArenaAgentCardData[] = [
      {
        label: 'gemma4:31b',
        status: AgentStatus.IDLE,
        durationMs: 10_000,
        totalTokens: 10_000,
        inputTokens: 7_000,
        outputTokens: 3_000,
        toolCalls: 2,
        successfulToolCalls: 2,
        failedToolCalls: 0,
        rounds: 1,
        diffSummary: {
          files: [{ path: 'reader.py', additions: 20, deletions: 0 }],
          additions: 20,
          deletions: 0,
        },
        modifiedFiles: ['reader.py'],
        approachSummary: 'Created a reader.',
      },
      {
        label: 'qwen2.5:14b',
        status: AgentStatus.IDLE,
        durationMs: 8_000,
        totalTokens: 8_000,
        inputTokens: 6_000,
        outputTokens: 2_000,
        toolCalls: 2,
        successfulToolCalls: 2,
        failedToolCalls: 0,
        rounds: 1,
        diffSummary: {
          files: [{ path: 'reader.py', additions: 22, deletions: 0 }],
          additions: 22,
          deletions: 0,
        },
        modifiedFiles: ['reader.py'],
        approachSummary: 'Created a reader.',
      },
    ];

    const { lastFrame } = renderWithProviders(
      <ArenaSessionCard
        sessionStatus="idle"
        task="Create a reader"
        totalDurationMs={10_000}
        agents={agents}
        width={100}
      />,
    );

    const output = lastFrame();
    expect(output).toContain('common: reader.py');
    expect(output).not.toContain('only gemma4:31b: none');
    expect(output).not.toContain('only qwen2.5:14b: none');
  });
});
