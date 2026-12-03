/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from '@testing-library/react';
import { render } from 'ink-testing-library';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SubagentConfig } from '@qwen-code/qwen-code-core';
import type {
  KeypressHandler,
  Key,
} from '../../../contexts/KeypressContext.js';
import { useKeypress } from '../../../hooks/useKeypress.js';
import { AgentSelectionStep } from './AgentSelectionStep.js';

// 【補足】このファイルの役割: サブエージェント管理ダイアログ（AgentsManagerDialog.tsx）の
// エージェント選択ステップ（AgentSelectionStep.tsx）のテスト。Ctrl+N / Ctrl+P（readline 系エディタの
// 「次/前」キー）で選択を上下に動かせることを確認する。
// useKeypress フックをモックし、コンポーネントが登録したキーハンドラーを activeKeypressHandler に捕まえて、
// テストから直接キーイベントを送り込む（実際の stdin を使わずに済む）。
vi.mock('../../../hooks/useKeypress.js');

let activeKeypressHandler: KeypressHandler | null = null;

// 【補足】Key オブジェクトの既定値を作り、テストで指定した項目だけ上書きする（Partial<Key> は全項目任意の Key 型）。
const createKey = (overrides: Partial<Key>): Key => ({
  name: '',
  sequence: '',
  ctrl: false,
  meta: false,
  shift: false,
  paste: false,
  ...overrides,
});

// 【補足】捕まえたキーハンドラーを act() の中で呼ぶ。act() は React の状態更新と再描画を完了させてから戻る。
const pressKey = (overrides: Partial<Key>) => {
  if (!activeKeypressHandler) {
    throw new Error('No active keypress handler');
  }
  const handler = activeKeypressHandler;
  act(() => {
    handler(createKey(overrides));
  });
};

// 【補足】テスト用の SubagentConfig を最小限の項目だけで作る。
const agent = (
  name: string,
  level: SubagentConfig['level'] = 'project',
): SubagentConfig =>
  ({
    name,
    level,
    description: '',
    systemPrompt: '',
  }) as unknown as SubagentConfig;

describe('AgentSelectionStep', () => {
  beforeEach(() => {
    activeKeypressHandler = null;
    // 【補足】isActive が true のハンドラーだけを「現在キー入力を受け取るハンドラー」として記録する。
    vi.mocked(useKeypress).mockImplementation((handler, { isActive }) => {
      if (isActive) {
        activeKeypressHandler = handler;
      }
    });
  });

  it('navigates with Ctrl+N/P readline aliases', () => {
    // 【補足】'●\uFE0E' は選択中の行の印（\uFE0E は絵文字ではなく文字として表示させる異体字セレクタ）。
    // '\u000E' は Ctrl+N、'\u0010' は Ctrl+P の制御文字。
    const { lastFrame } = render(
      <AgentSelectionStep
        availableAgents={[agent('first'), agent('second')]}
        onAgentSelect={vi.fn()}
      />,
    );

    expect(lastFrame()).toContain('●\uFE0E first');

    pressKey({ name: 'n', sequence: '\u000E', ctrl: true });
    expect(lastFrame()).toContain('●\uFE0E second');

    pressKey({ name: 'p', sequence: '\u0010', ctrl: true });
    expect(lastFrame()).toContain('●\uFE0E first');
  });
});
