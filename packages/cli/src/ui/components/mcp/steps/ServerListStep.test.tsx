/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP 管理ダイアログの最初の画面である「サーバー一覧」ステップ
// （ServerListStep.tsx）のテスト。
// - Ctrl+N / Ctrl+P（readline 由来のキー割り当て）でカーソルが移動することを検証する。
// - ワークスペース設定由来の MCP サーバーはユーザー承認が必要で、未承認/拒否のサーバーは
//   探索（discovery）時に起動がスキップされる。その「切断」の理由を正しく表示することを検証する。
import { act } from '@testing-library/react';
import { render } from 'ink-testing-library';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MCPServerStatus } from '@qwen-code/qwen-code-core';
import type {
  KeypressHandler,
  Key,
} from '../../../contexts/KeypressContext.js';
import { useKeypress } from '../../../hooks/useKeypress.js';
import { ServerListStep } from './ServerListStep.js';
import type { MCPServerDisplayInfo } from '../types.js';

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

const server = (name: string): MCPServerDisplayInfo => ({
  name,
  status: MCPServerStatus.CONNECTED,
  source: 'user',
  config: {},
  toolCount: 0,
  promptCount: 0,
  resourceCount: 0,
  isDisabled: false,
});

describe('ServerListStep', () => {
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
      <ServerListStep
        servers={[server('first'), server('second')]}
        onSelect={vi.fn()}
      />,
    );

    expect(lastFrame()).toContain('❯ first');

    // 【補足】'\u000E' / '\u0010' は端末が実際に送る Ctrl+N / Ctrl+P の制御文字。
    pressKey({ name: 'n', sequence: '\u000E', ctrl: true });
    expect(lastFrame()).toContain('❯ second');

    pressKey({ name: 'p', sequence: '\u0010', ctrl: true });
    expect(lastFrame()).toContain('❯ first');
  });

  describe('approval reason (gated servers skipped by discovery)', () => {
    // 【補足】承認待ち（pending）または拒否（rejected）のワークスペース由来サーバーを作る。
    // 起動されていないので status は DISCONNECTED になる。
    const gatedServer = (
      name: string,
      approvalState: 'pending' | 'rejected',
    ): MCPServerDisplayInfo => ({
      name,
      status: MCPServerStatus.DISCONNECTED,
      source: 'workspace',
      config: { scope: 'workspace' },
      toolCount: 0,
      promptCount: 0,
      resourceCount: 0,
      isDisabled: false,
      approvalState,
    });

    // 【補足】単に「disconnected」と出すと接続エラーと区別できないため、拒否されたことと
    // 再承認の方法（設定を編集する）を表示することを確認する。
    it('shows "rejected" with the re-approve hint, not a bare "disconnected"', () => {
      const { lastFrame } = render(
        <ServerListStep
          servers={[gatedServer('blocked', 'rejected')]}
          onSelect={vi.fn()}
        />,
      );
      expect(lastFrame()).toContain('rejected — edit config to re-approve');
    });

    it('shows "needs approval" for a pending gated server', () => {
      const { lastFrame } = render(
        <ServerListStep
          servers={[gatedServer('waiting', 'pending')]}
          onSelect={vi.fn()}
        />,
      );
      expect(lastFrame()).toContain('needs approval');
    });

    // 【補足】承認スキップは障害ではないので、「エラーログを見て」という案内を出すと誤解を招く。
    it('does not show the debug-log hint for an approval-skipped server', () => {
      const { lastFrame } = render(
        <ServerListStep
          servers={[gatedServer('blocked', 'rejected')]}
          onSelect={vi.fn()}
        />,
      );
      expect(lastFrame()).not.toContain('see error logs');
    });

    // 【補足】逆に approvalState を持たない本当の接続失敗では、従来どおりログ参照の案内を出すことを確認する。
    it('still shows the debug-log hint for a genuinely failed connection', () => {
      const failed: MCPServerDisplayInfo = {
        name: 'broken',
        status: MCPServerStatus.DISCONNECTED,
        source: 'user',
        config: {},
        toolCount: 0,
        promptCount: 0,
        resourceCount: 0,
        isDisabled: false,
      };
      const { lastFrame } = render(
        <ServerListStep servers={[failed]} onSelect={vi.fn()} />,
      );
      expect(lastFrame()).toContain('see error logs');
      expect(lastFrame()).not.toContain('needs approval');
    });
  });
});
