/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッション終了時（/quit など）に表示されるサマリー
// SessionSummaryDisplay のテスト。終了メッセージ「Agent powering down. Goodbye!」と、
// 会話を再開するためのコマンド「qwen --resume <sessionId>」の表示条件を検証する。
// 本体は packages/cli/src/ui/components/SessionSummaryDisplay.tsx で、
// HistoryItemDisplay.tsx から履歴アイテムとして描画される。
// ink-testing-library の render() はターミナル UI（Ink）を仮想的に描画し、
// lastFrame() で最後に描画された文字列を取得できる（ブラウザ不要のスナップショット的検証）。
import { render } from 'ink-testing-library';
import { describe, it, expect, vi } from 'vitest';
import { SessionSummaryDisplay } from './SessionSummaryDisplay.js';
import * as SessionContext from '../contexts/SessionContext.js';
import type {
  ModelMetrics,
  ModelMetricsCore,
  SessionMetrics,
} from '../contexts/SessionContext.js';
import { MAIN_SOURCE } from '@qwen-code/qwen-code-core';
import { ConfigContext } from '../contexts/ConfigContext.js';

// 【補足】モデル別メトリクスを「メインエージェント由来（MAIN_SOURCE）のみ」として組み立てる
// テスト用ヘルパー。bySource は呼び出し元（メイン/サブエージェント等）ごとの内訳で、
// ここでは全量をメインに割り当てている。
const mainOnly = (core: ModelMetricsCore): ModelMetrics => ({
  ...core,
  bySource: { [MAIN_SOURCE]: core },
});

// 【補足】SessionContext モジュールをモックし、useSessionStats フックだけを差し替える。
// importOriginal で本物の実装を読み込み、その他のエクスポート（型や Provider 等）は
// そのまま使う（部分モック）。これにより Provider を用意せずに任意の統計値を注入できる。
vi.mock('../contexts/SessionContext.js', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionContext>();
  return {
    ...actual,
    useSessionStats: vi.fn(),
  };
});

const useSessionStatsMock = vi.mocked(SessionContext.useSessionStats);

// 【補足】統計値・セッション ID・プロンプト数・チャット記録の有無を指定して描画するヘルパー。
// TypeScript のデフォルト引数（= 'test-session-id-12345' など）は Java のオーバーロードの
// 代わりに使われ、省略時の値になる。
const renderWithMockedStats = (
  metrics: SessionMetrics,
  sessionId: string = 'test-session-id-12345',
  promptCount: number = 5,
  chatRecordingEnabled: boolean = true,
) => {
  useSessionStatsMock.mockReturnValue({
    stats: {
      sessionId,
      sessionStartTime: new Date(),
      metrics,
      lastPromptTokenCount: 0,
      promptCount,
    },

    getPromptCount: () => promptCount,
    startNewPrompt: vi.fn(),
  });

  // 【補足】Config は ConfigContext 経由で渡される。getChatRecordingService が undefined を返すと
  // 「チャット記録が無効」＝再開（--resume）できないので、再開メッセージは出ないはず。
  // `as never` は型チェックを回避するためのキャスト（必要なメソッドだけの最小モック）。
  const mockConfig = {
    getChatRecordingService: vi.fn(() =>
      chatRecordingEnabled ? ({} as never) : undefined,
    ),
  };

  return render(
    <ConfigContext.Provider value={mockConfig as never}>
      <SessionSummaryDisplay duration="1h 23m 45s" />
    </ConfigContext.Provider>,
  );
};

describe('<SessionSummaryDisplay />', () => {
  // 【補足】通常ケース: メッセージがあり記録も有効なら、終了メッセージと再開コマンドが表示される。
  // toMatchSnapshot() で描画全体を __snapshots__ と比較し、意図しないレイアウト変化も検知する。
  it('renders the summary display with a title', () => {
    const metrics: SessionMetrics = {
      models: {
        'gemini-2.5-pro': mainOnly({
          api: { totalRequests: 10, totalErrors: 1, totalLatencyMs: 50234 },
          tokens: {
            prompt: 1000,
            candidates: 2000,
            total: 3500,
            cached: 500,
            thoughts: 300,
          },
        }),
      },
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        totalDecisions: { accept: 0, reject: 0, modify: 0 },
        byName: {},
      },
      files: {
        totalLinesAdded: 42,
        totalLinesRemoved: 15,
      },
    };

    const { lastFrame } = renderWithMockedStats(metrics);
    const output = lastFrame();

    expect(output).toContain('Agent powering down. Goodbye!');
    expect(output).toContain('To continue this session, run');
    expect(output).toContain('qwen --resume test-session-id-12345');
    expect(output).toMatchSnapshot();
  });

  // 【補足】プロンプトが 0 件（何も会話していない）なら再開する意味がないため、
  // 再開メッセージを出さないことを検証する。
  it('does not show resume message when there are no messages', () => {
    const metrics: SessionMetrics = {
      models: {},
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        totalDecisions: { accept: 0, reject: 0, modify: 0 },
        byName: {},
      },
      files: {
        totalLinesAdded: 0,
        totalLinesRemoved: 0,
      },
    };

    // Pass promptCount = 0 to simulate no messages
    // promptCount = 0 を渡し、「メッセージが 1 件もない」状態を再現する
    const { lastFrame } = renderWithMockedStats(
      metrics,
      'test-session-id-12345',
      0,
    );
    const output = lastFrame();

    expect(output).toContain('Agent powering down. Goodbye!');
    expect(output).not.toContain('To continue this session, run');
    expect(output).not.toContain('qwen --resume');
  });

  // 【補足】チャット記録（ChatRecordingService）が無効だとセッションが保存されず再開できないため、
  // プロンプトがあっても再開メッセージを出さないことを検証する。
  it('does not show resume message when chat recording is disabled', () => {
    const metrics: SessionMetrics = {
      models: {},
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        totalDecisions: { accept: 0, reject: 0, modify: 0 },
        byName: {},
      },
      files: {
        totalLinesAdded: 0,
        totalLinesRemoved: 0,
      },
    };

    const { lastFrame } = renderWithMockedStats(
      metrics,
      'test-session-id-12345',
      5,
      false,
    );
    const output = lastFrame();

    expect(output).toContain('Agent powering down. Goodbye!');
    expect(output).not.toContain('To continue this session, run');
    expect(output).not.toContain('qwen --resume');
  });
});
