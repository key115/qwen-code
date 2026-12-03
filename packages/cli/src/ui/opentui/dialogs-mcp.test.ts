/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies the OpenTUI MCP dialog reproduces the original ink
 * MCPManagementDialog content: status icons/colors, source grouping order,
 * the approval/auth status-text overrides, the conditional detail actions,
 * per-step footers, and the clamp (non-wrap) list navigation.
 *
 * 日本語
 * OpenTUI 版の MCP ダイアログが、元の Ink 版 MCPManagementDialog と同じ内容を
 * 再現しているかを検証する: ステータスアイコン/色、取得元（source）ごとの
 * グループ順、承認/認証によるステータス文言の上書き、条件付きで出る詳細アクション、
 * ステップごとのフッター、端で止まる（折り返さない）一覧ナビゲーション。
 */

// 【補足】このファイルの役割: ./dialogs-mcp.tsx が export する「純粋関数」部分
// （表示文字列・色・アクション一覧・カーソル移動の計算）を単体テストする。
// 描画（React コンポーネント）は dialogs-mcp.test.tsx 側でテストしている。
// /mcp コマンドで開く MCP（Model Context Protocol）サーバー管理画面が、
// 旧 Ink UI から OpenTUI へ移植された際に見た目・挙動が変わっていないこと（parity）を保証する。

import { describe, it, expect, vi } from 'vitest';

// 【補足】@opentui/core はネイティブ FFI（Zig 製の描画エンジン）を読み込むため
// テスト環境では使えない。theme.ts がモジュール読み込み時に SyntaxStyle.fromStyles を
// 呼ぶので、そこだけ空オブジェクトを返すスタブに差し替える。
// vi.mock は vitest が import より前に巻き上げ（hoist）て実行する。
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

import { MCPServerStatus } from '@qwen-code/qwen-code-core';
import {
  buildMcpServerActions,
  clampNavIndex,
  groupMcpServersBySource,
  MCP_MANAGEMENT_STEPS,
  mcpServerRowColor,
  mcpServerStatusText,
  mcpSourceDisplayName,
  mcpStatusColor,
  mcpStatusIcon,
  mcpStepFooter,
  type McpServerInfo,
} from './dialogs-mcp.js';

// 【補足】テスト用の McpServerInfo を作るファクトリ。既定は「接続済み・user 由来・
// 認証不要・有効」の健全なサーバーで、各テストは overrides で検証したい項目だけ変える。
// Partial<T> は T の全プロパティを省略可能にした型（Java のビルダーで一部だけ設定するイメージ）。
function server(overrides: Partial<McpServerInfo> = {}): McpServerInfo {
  return {
    name: 'srv',
    status: MCPServerStatus.CONNECTED,
    source: 'user',
    toolCount: 0,
    invalidToolCount: 0,
    promptCount: 0,
    resourceCount: 0,
    isDisabled: false,
    hasOAuthTokens: false,
    requiresAuth: false,
    ...overrides,
  };
}

describe('status icon/color parity', () => {
  it('maps connection states to the original glyphs', () => {
    expect(mcpStatusIcon('connected')).toBe('✓');
    expect(mcpStatusIcon('connecting')).toBe('…');
    expect(mcpStatusIcon('disconnected')).toBe('✗');
    expect(mcpStatusIcon('unknown')).toBe('?');
  });

  it('maps connection states to the original colors', () => {
    expect(mcpStatusColor('connected')).toBe('green');
    expect(mcpStatusColor('connecting')).toBe('yellow');
    expect(mcpStatusColor('disconnected')).toBe('red');
    expect(mcpStatusColor('other')).toBe('gray');
  });
});

describe('mcpSourceDisplayName', () => {
  it('uses the original group names', () => {
    expect(mcpSourceDisplayName('user')).toBe('User MCPs');
    expect(mcpSourceDisplayName('project')).toBe('Project MCPs');
    expect(mcpSourceDisplayName('workspace')).toBe('Workspace Settings');
    expect(mcpSourceDisplayName('system')).toBe('System Settings');
    expect(mcpSourceDisplayName('extension')).toBe('Extension MCPs');
    expect(mcpSourceDisplayName('weird')).toBe('weird');
  });
});

describe('groupMcpServersBySource', () => {
  it('groups in SOURCE_ORDER regardless of input order', () => {
    const groups = groupMcpServersBySource([
      server({ name: 'ext', source: 'extension' }),
      server({ name: 'u1', source: 'user' }),
      server({ name: 'p1', source: 'project' }),
      server({ name: 'u2', source: 'user' }),
    ]);
    expect(groups.map((g) => g.source)).toEqual([
      'user',
      'project',
      'extension',
    ]);
    expect(groups[0].servers.map((s) => s.name)).toEqual(['u1', 'u2']);
  });

  it('omits empty sources', () => {
    expect(groupMcpServersBySource([])).toEqual([]);
  });
});

// 【補足】一覧の各行に出すステータス文言の優先順位を検証する:
// 無効化 > 承認待ち/却下 > 未接続かつ要認証 > 生の接続状態。
// 優先順位が崩れると、ユーザーが「何をすれば使えるようになるか」が分からなくなる。
describe('mcpServerStatusText', () => {
  it('prefers the disabled marker', () => {
    expect(mcpServerStatusText(server({ isDisabled: true }))).toBe('disabled');
  });

  it('shows approval states before auth', () => {
    expect(
      mcpServerStatusText(
        server({ approvalState: 'pending', requiresAuth: true }),
      ),
    ).toBe('needs approval');
    expect(
      mcpServerStatusText(
        server({ approvalState: 'rejected', requiresAuth: true }),
      ),
    ).toBe('rejected — edit config to re-approve');
  });

  it('shows needs authentication for unconnected auth-required servers', () => {
    expect(
      mcpServerStatusText(
        server({
          status: MCPServerStatus.DISCONNECTED,
          requiresAuth: true,
        }),
      ),
    ).toBe('needs authentication');
  });

  it('falls back to the raw status once connected', () => {
    expect(
      mcpServerStatusText(
        server({ status: MCPServerStatus.CONNECTED, requiresAuth: true }),
      ),
    ).toBe('connected');
  });

  it('colors approval/auth/disabled rows yellow', () => {
    expect(mcpServerRowColor(server({ isDisabled: true }))).toBe('yellow');
    expect(mcpServerRowColor(server({ approvalState: 'pending' }))).toBe(
      'yellow',
    );
    expect(
      mcpServerRowColor(
        server({ status: MCPServerStatus.DISCONNECTED, requiresAuth: true }),
      ),
    ).toBe('yellow');
    expect(mcpServerRowColor(server())).toBe('green');
    expect(
      mcpServerRowColor(server({ status: MCPServerStatus.DISCONNECTED })),
    ).toBe('red');
  });
});

// 【補足】サーバー詳細画面に並ぶアクション（ツール閲覧・再接続・承認・認証など）が
// サーバーの状態と呼び出し側の対応可否（resourcesSupported / approveSupported）に応じて
// 正しく出し分けられるかを検証する。key は選択時の処理分岐、label は表示文言。
describe('buildMcpServerActions', () => {
  it('offers browse + toggle + authenticate for a healthy server', () => {
    const actions = buildMcpServerActions(
      server({ toolCount: 2, resourceCount: 1 }),
      { resourcesSupported: true },
    );
    expect(actions.map((a) => a.key)).toEqual([
      'view-tools',
      'view-resources',
      'toggle-disable',
      'authenticate',
    ]);
  });

  it('adds reconnect when disconnected (and not awaiting approval)', () => {
    const actions = buildMcpServerActions(
      server({ status: MCPServerStatus.DISCONNECTED }),
    );
    expect(actions.map((a) => a.key)).toEqual([
      'reconnect',
      'toggle-disable',
      'authenticate',
    ]);
  });

  it('offers approve when pending and hides reconnect/authenticate', () => {
    const actions = buildMcpServerActions(
      server({ approvalState: 'pending' }),
      { approveSupported: true },
    );
    expect(actions.map((a) => a.key)).toEqual(['approve', 'toggle-disable']);
  });

  it('offers only Enable for a disabled server', () => {
    const actions = buildMcpServerActions(server({ isDisabled: true }));
    expect(actions).toEqual([
      { key: 'toggle-disable', label: 'Enable', action: 'toggle-disable' },
    ]);
  });

  it('uses Re-authenticate + Clear Authentication when tokens exist', () => {
    const actions = buildMcpServerActions(server({ hasOAuthTokens: true }));
    expect(actions.map((a) => a.label)).toContain('Re-authenticate');
    expect(actions.map((a) => a.label)).toContain('Clear Authentication');
  });

  it('hides resources unless the caller supports them', () => {
    const actions = buildMcpServerActions(server({ resourceCount: 3 }));
    expect(actions.some((a) => a.key === 'view-resources')).toBe(false);
  });
});

describe('mcpStepFooter', () => {
  it('uses the original per-step hints', () => {
    expect(mcpStepFooter(MCP_MANAGEMENT_STEPS.SERVER_LIST, 0)).toBe(
      'Esc to close',
    );
    expect(mcpStepFooter(MCP_MANAGEMENT_STEPS.SERVER_LIST, 2)).toBe(
      '↑↓ to navigate · Enter to select · Esc to close',
    );
    expect(mcpStepFooter(MCP_MANAGEMENT_STEPS.SERVER_DETAIL, 2)).toBe(
      '↑↓ to navigate · Enter to select · Esc to back',
    );
    expect(mcpStepFooter(MCP_MANAGEMENT_STEPS.TOOL_DETAIL, 2)).toBe(
      'Esc to back',
    );
    expect(mcpStepFooter(MCP_MANAGEMENT_STEPS.AUTHENTICATE, 2)).toBe(
      'Esc to go back',
    );
  });
});

// 【補足】他のダイアログの多くは ↑↓ で先頭/末尾を越えると反対側へ回り込むが、
// 元の Ink 版 MCP ダイアログは端で止まる仕様だったため、それを再現しているか確認する。
describe('clampNavIndex', () => {
  it('clamps instead of wrapping — MCP lists are not circular', () => {
    expect(clampNavIndex(0, 3, 'up')).toBe(0);
    expect(clampNavIndex(2, 3, 'down')).toBe(2);
    expect(clampNavIndex(0, 3, 'down')).toBe(1);
    expect(clampNavIndex(2, 3, 'up')).toBe(1);
  });
});
