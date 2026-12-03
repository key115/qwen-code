/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP サーバー 1 件の詳細画面（ServerDetailStep.tsx）で、
// 「View resources（リソースを見る）」アクションを出す/出さない条件（gating）を検証するテスト。
// 表示されるのは「onViewResources ハンドラが渡されている」「リソースが 1 件以上」「サーバーが無効化されていない」
// の 3 条件をすべて満たすときだけ。キー操作は検証しないので useKeypress は何もしないモックにしている。
import { render } from 'ink-testing-library';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MCPServerStatus } from '@qwen-code/qwen-code-core';
import { useKeypress } from '../../../hooks/useKeypress.js';
import { ServerDetailStep } from './ServerDetailStep.js';
import type { MCPServerDisplayInfo } from '../types.js';

// 【補足】useKeypress を自動モック化。beforeEach で空実装を与え、キー登録を無効化する。
vi.mock('../../../hooks/useKeypress.js');

// 【補足】接続済み・リソース 0 件の標準的なサーバー表示情報を作り、overrides で一部だけ変えるファクトリ。
const server = (
  overrides: Partial<MCPServerDisplayInfo> = {},
): MCPServerDisplayInfo => ({
  name: 'demo',
  status: MCPServerStatus.CONNECTED,
  source: 'user',
  config: {},
  toolCount: 0,
  promptCount: 0,
  resourceCount: 0,
  isDisabled: false,
  ...overrides,
});

describe('ServerDetailStep — View resources action gating', () => {
  beforeEach(() => {
    vi.mocked(useKeypress).mockImplementation(() => {});
  });

  it('shows "View resources" when a handler is wired and the server has resources', () => {
    const { lastFrame } = render(
      <ServerDetailStep
        server={server({ resourceCount: 2 })}
        onViewTools={vi.fn()}
        onViewResources={vi.fn()}
        onBack={vi.fn()}
      />,
    );
    expect(lastFrame()).toContain('View resources');
  });

  // Regression: ServerDetailStep is shared with the extensions manager
  // (McpServerActionsView). A caller that doesn't pass onViewResources must NOT
  // get a dead action that does nothing when selected.
  // 回帰テスト: ServerDetailStep は拡張機能マネージャー（McpServerActionsView）とも共有されている。
  // onViewResources を渡さない呼び出し元に、選んでも何も起きない「死んだ」アクションを出してはいけない。
  it('hides "View resources" when no handler is wired, even with resources', () => {
    const { lastFrame } = render(
      <ServerDetailStep
        server={server({ resourceCount: 2 })}
        onViewTools={vi.fn()}
        onBack={vi.fn()}
      />,
    );
    expect(lastFrame()).not.toContain('View resources');
  });

  it('hides "View resources" when the server has no resources', () => {
    const { lastFrame } = render(
      <ServerDetailStep
        server={server({ resourceCount: 0 })}
        onViewTools={vi.fn()}
        onViewResources={vi.fn()}
        onBack={vi.fn()}
      />,
    );
    expect(lastFrame()).not.toContain('View resources');
  });

  it('hides "View resources" when the server is disabled', () => {
    const { lastFrame } = render(
      <ServerDetailStep
        server={server({ resourceCount: 2, isDisabled: true })}
        onViewTools={vi.fn()}
        onViewResources={vi.fn()}
        onBack={vi.fn()}
      />,
    );
    expect(lastFrame()).not.toContain('View resources');
  });
});
