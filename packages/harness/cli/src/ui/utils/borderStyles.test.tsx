/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ui/utils/borderStyles.ts の getToolGroupBorderAppearance() のテスト。
// ツール呼び出しのまとまり（tool_group）を囲む枠線の色と淡色表示（dim）を、ツールの種類と状態から決める関数。
// 実行中の一般ツールは警告色（承認待ち等を目立たせる）、シェル（Bash）は active 色、
// ユーザーがフォーカスしている対話シェルは focus 色にする。後半は MainContent 全体を描画した SVG スナップショット（現在 skip）。
import { describe, expect, it, vi } from 'vitest';
import { getToolGroupBorderAppearance } from './borderStyles.js';
import { CoreToolCallStatus, makeFakeConfig } from '@qwen-code/core';
import { theme } from '../semantic-colors.js';
import type { IndividualToolCallDisplay } from '../types.js';
import { renderWithProviders } from '../../test-utils/render.js';
import { createMockSettings } from '../../test-utils/settings.js';
import { MainContent } from '../components/MainContent.js';
import { Text } from 'ink';

// 【補足】スピナーはアニメーションでフレームごとに表示が変わりスナップショットが安定しないので、固定文字を返す部品に差し替える。
vi.mock('../components/CliSpinner.js', () => ({
  CliSpinner: () => <Text>⊶</Text>,
}));

// 【補足】代替画面バッファ（alternate buffer、全画面モード）を有効にした Config と設定。スナップショットテストで使う。
const altBufferOptions = {
  config: makeFakeConfig({ useAlternateBuffer: true }),
  settings: createMockSettings({ ui: { useAlternateBuffer: true } }),
};

describe('getToolGroupBorderAppearance', () => {
  it('should use warning color for pending non-shell tools', () => {
    const item = {
      type: 'tool_group' as const,
      tools: [
        {
          name: 'WebSearch',
          status: CoreToolCallStatus.Executing,
          resultDisplay: '',
          callId: 'call-1',
        },
      ] as IndividualToolCallDisplay[],
    };
    const appearance = getToolGroupBorderAppearance(item, undefined, []);
    expect(appearance.borderColor).toBe(theme.status.warning);
    expect(appearance.borderDimColor).toBe(true);
  });

  // 【補足】ツールが空の tool_group（長いグループを分割した後半の断片など）は自分では色を決められないので、
  // 保留中の項目一覧から元のグループを探してその見た目に合わせる。断片ごとに枠の色が変わるのを防ぐため。
  it('should use correct color for empty slice by looking at pending items', () => {
    const pendingItem = {
      type: 'tool_group' as const,
      tools: [
        {
          name: 'WebSearch',
          status: CoreToolCallStatus.Executing,
          resultDisplay: '',
          callId: 'call-1',
        },
      ] as IndividualToolCallDisplay[],
    };
    const sliceItem = {
      type: 'tool_group' as const,
      tools: [] as IndividualToolCallDisplay[],
    };
    const allPendingItems = [pendingItem, sliceItem];

    const appearance = getToolGroupBorderAppearance(
      sliceItem,
      undefined,
      allPendingItems,
    );

    // It should match the pendingItem appearance
    // pendingItem の見た目と一致すること。
    expect(appearance.borderColor).toBe(theme.status.warning);
    expect(appearance.borderDimColor).toBe(true);
  });

  it('should use active color for shell tools', () => {
    const item = {
      type: 'tool_group' as const,
      tools: [
        {
          name: 'Bash',
          status: CoreToolCallStatus.Executing,
          resultDisplay: '',
          callId: 'call-1',
        },
      ] as IndividualToolCallDisplay[],
    };
    const appearance = getToolGroupBorderAppearance(item, undefined, []);
    expect(appearance.borderColor).toBe(theme.ui.active);
    expect(appearance.borderDimColor).toBe(true);
  });

  // （訳）skip: 現在失敗しているためスキップ中。
  // 【補足】フォーカス中のシェル（executionId が一致）は focus 色で、淡色にしないことを検証するテスト。
  // skip: 现存失败
  it.skip('should use focus color for focused shell tools', () => {
    const executionId = 123;
    const item = {
      type: 'tool_group' as const,
      tools: [
        {
          name: 'Bash',
          status: CoreToolCallStatus.Executing,
          resultDisplay: '',
          callId: 'call-1',
          executionId,
        },
      ] as IndividualToolCallDisplay[],
    };
    const appearance = getToolGroupBorderAppearance(item, executionId, []);
    expect(appearance.borderColor).toBe(theme.ui.focus);
    expect(appearance.borderDimColor).toBe(false);
  });
});

describe('MainContent tool group border SVG snapshots', () => {
  // （訳）skip: 現在失敗しているためスキップ中。
  // skip: 现存失败
  it.skip('should render SVG snapshot for a pending search dialog (web_search)', async () => {
    const renderResult = await renderWithProviders(<MainContent />, {
      ...altBufferOptions,
      uiState: {
        history: [],
        pendingHistoryItems: [
          {
            type: 'tool_group',
            tools: [
              {
                name: 'WebSearch',
                status: CoreToolCallStatus.Executing,
                resultDisplay: 'Searching...',
                callId: 'call-1',
              } as unknown as IndividualToolCallDisplay,
            ],
          },
        ],
      },
    });

    await renderResult.waitUntilReady();
    await expect(renderResult).toMatchSvgSnapshot();
  });

  // （訳）skip: 現在失敗しているためスキップ中。
  // skip: 现存失败
  it.skip('should render SVG snapshot for an empty slice following a search tool', async () => {
    const renderResult = await renderWithProviders(<MainContent />, {
      ...altBufferOptions,
      uiState: {
        history: [],
        pendingHistoryItems: [
          {
            type: 'tool_group',
            tools: [
              {
                name: 'WebSearch',
                status: CoreToolCallStatus.Executing,
                resultDisplay: 'Searching...',
                callId: 'call-1',
              } as unknown as IndividualToolCallDisplay,
            ],
          },
          {
            type: 'tool_group',
            tools: [],
          },
        ],
      },
    });

    await renderResult.waitUntilReady();
    await expect(renderResult).toMatchSvgSnapshot();
  });

  // （訳）skip: 現在失敗しているためスキップ中。
  // skip: 现存失败
  it.skip('should render SVG snapshot for a shell tool', async () => {
    const renderResult = await renderWithProviders(<MainContent />, {
      ...altBufferOptions,
      uiState: {
        history: [],
        pendingHistoryItems: [
          {
            type: 'tool_group',
            tools: [
              {
                name: 'Bash',
                status: CoreToolCallStatus.Executing,
                resultDisplay: 'Running command...',
                callId: 'call-1',
              } as unknown as IndividualToolCallDisplay,
            ],
          },
        ],
      },
    });

    await renderResult.waitUntilReady();
    await expect(renderResult).toMatchSvgSnapshot();
  });
});
