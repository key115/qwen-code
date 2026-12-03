/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP 管理ダイアログで、選択したサーバーが提供するツール一覧を表示する
// ステップ（ToolListStep.tsx）のテスト。Ctrl+N / Ctrl+P（readline 由来のキー割り当て）で
// カーソル（'❯' マーカー）が上下に移動することを検証する。
// キー入力は useKeypress をモックし、登録されたハンドラを直接呼んで再現する。
import { act } from '@testing-library/react';
import { render } from 'ink-testing-library';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  KeypressHandler,
  Key,
} from '../../../contexts/KeypressContext.js';
import { useKeypress } from '../../../hooks/useKeypress.js';
import { ToolListStep } from './ToolListStep.js';
import type { MCPToolDisplayInfo } from '../types.js';

// 【補足】useKeypress を自動モック化し、beforeEach でアクティブなキーハンドラを捕まえる。
vi.mock('../../../hooks/useKeypress.js');

let activeKeypressHandler: KeypressHandler | null = null;

const createKey = (overrides: Partial<Key>): Key => ({
  name: '',
  sequence: '',
  ctrl: false,
  meta: false,
  shift: false,
  paste: false,
  ...overrides,
});

// 【補足】捕まえたハンドラにキーを渡してキー押下を再現する（act() で state 更新を確定させる）。
const pressKey = (overrides: Partial<Key>) => {
  if (!activeKeypressHandler) {
    throw new Error('No active keypress handler');
  }
  const handler = activeKeypressHandler;
  act(() => {
    handler(createKey(overrides));
  });
};

const tool = (name: string): MCPToolDisplayInfo => ({
  name,
  serverName: 'server',
  isValid: true,
});

describe('ToolListStep', () => {
  beforeEach(() => {
    activeKeypressHandler = null;
    vi.mocked(useKeypress).mockImplementation((handler, { isActive }) => {
      if (isActive) {
        activeKeypressHandler = handler;
      }
    });
  });

  it('navigates with Ctrl+N/P readline aliases', () => {
    const { lastFrame } = render(
      <ToolListStep
        tools={[tool('first'), tool('second')]}
        serverName="server"
        onSelect={vi.fn()}
        onBack={vi.fn()}
      />,
    );

    expect(lastFrame()).toContain('❯ first');

    // 【補足】'\u000E' / '\u0010' は端末が実際に送る Ctrl+N / Ctrl+P の制御文字。
    pressKey({ name: 'n', sequence: '\u000E', ctrl: true });
    expect(lastFrame()).toContain('❯ second');

    pressKey({ name: 'p', sequence: '\u0010', ctrl: true });
    expect(lastFrame()).toContain('❯ first');
  });
});
