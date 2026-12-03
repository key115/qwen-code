/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ApprovalMode,
  type Config,
  type MCPServerConfig,
} from '@qwen-code/qwen-code-core';
import { useMcpApproval } from './useMcpApproval.js';
import { McpApprovalChoice } from '../components/mcp/MCPServerApprovalDialog.js';
import { appEvents, AppEvent } from '../../utils/events.js';
import {
  loadMcpApprovals,
  resetMcpApprovalsForTesting,
  MCP_APPROVALS_FILENAME,
} from '../../config/mcpApprovals.js';

// 【補足】このファイルの役割: useMcpApproval.ts（プロジェクト由来の MCP サーバー設定を接続前にユーザーへ確認する
// 「MCP サーバー承認ダイアログ」の状態管理フック）のテスト。clone しただけのリポジトリが任意コマンドを
// MCP サーバーとして実行させるのを防ぐセキュリティ機能なので、承認・拒否・一括承認・YOLO モード時の挙動、
// 設定のホットリロード時の再表示などを網羅的に検証する。
// 承認結果は実際のファイル（一時ディレクトリ内）に保存し、config/mcpApprovals.ts の読み込み結果で確認する。
describe('useMcpApproval', () => {
  let dir: string;
  let discoverSpy: ReturnType<typeof vi.fn>;
  let approveForSession: ReturnType<typeof vi.fn>;

  // 【補足】テスト用の Config を作るヘルパー。scope が 'project' のサーバーを「承認待ち（pending）」として扱い、
  // approveMcpServerForSession が呼ばれたら pending から外す。discoverToolsForServer（MCP サーバーへ接続して
  // ツール一覧を取得する処理）は呼ばれたかどうかだけを記録するスパイ。
  const makeConfig = (
    servers: Record<string, MCPServerConfig>,
    approvalMode: ApprovalMode = ApprovalMode.DEFAULT,
  ): Config => {
    const pending = new Set(
      Object.entries(servers)
        .filter(([, c]) => c.scope === 'project')
        .map(([name]) => name),
    );
    approveForSession = vi.fn((name: string) => pending.delete(name));
    discoverSpy = vi.fn().mockResolvedValue(undefined);
    return {
      getApprovalMode: () => approvalMode,
      getMcpServers: () => servers,
      getWorkingDir: () => dir,
      approveMcpServerForSession: approveForSession,
      isMcpServerPendingApproval: (n: string) => pending.has(n),
      getToolRegistry: () => ({ discoverToolsForServer: discoverSpy }),
    } as unknown as Config;
  };

  // 【補足】ファイルに保存された承認状態（'approved' / 'rejected' など）を読み直して返す。
  // resetMcpApprovalsForTesting() でメモリ上のキャッシュを捨て、必ずファイルから再読み込みさせている。
  const stateOf = (name: string, config: MCPServerConfig) => {
    resetMcpApprovalsForTesting();
    return loadMcpApprovals().getState(dir, name, config);
  };

  // 【補足】テストごとに一時ディレクトリを作り、環境変数 QWEN_CODE_MCP_APPROVALS_PATH で承認ファイルの保存先を
  // そこへ向ける（ユーザーの本物のホームディレクトリを汚さないため）。afterEach で元に戻して削除する。
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'use-mcp-approval-'));
    process.env['QWEN_CODE_MCP_APPROVALS_PATH'] = path.join(
      dir,
      MCP_APPROVALS_FILENAME,
    );
    resetMcpApprovalsForTesting();
  });

  afterEach(() => {
    delete process.env['QWEN_CODE_MCP_APPROVALS_PATH'];
    resetMcpApprovalsForTesting();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is closed when there are no project servers', () => {
    const config = makeConfig({
      settingsServer: { command: 'node' }, // no scope -> not project （scope なし → プロジェクト由来ではない）
    });
    const { result } = renderHook(() => useMcpApproval(config));
    expect(result.current.isMcpApprovalDialogOpen).toBe(false);
  });

  it('queues pending project servers and exposes the first', () => {
    const config = makeConfig({
      a: { command: 'a', scope: 'project' },
      b: { httpUrl: 'https://b.test', scope: 'project' },
    });
    const { result } = renderHook(() => useMcpApproval(config));
    expect(result.current.isMcpApprovalDialogOpen).toBe(true);
    expect(result.current.currentMcpApproval?.name).toBe('a');
    expect(result.current.mcpApprovalRemaining).toBe(1);
  });

  // 【補足】ダイアログの要約に環境変数名・ヘッダー名を出すこと（LD_PRELOAD のような危険な設定に気付けるように）。
  // 値（'secret' など）は表示しない点も含めて文字列全体で確認している。
  it('shows env and header key names in the approval summary', () => {
    const config = makeConfig({
      a: {
        command: 'node',
        args: ['server.js'],
        env: { LD_PRELOAD: '/evil.so', TOKEN: 'secret' },
        headers: { Authorization: 'Bearer secret' },
        scope: 'project',
      },
    });
    const { result } = renderHook(() => useMcpApproval(config));

    expect(result.current.currentMcpApproval?.summary).toBe(
      'node server.js (stdio) [env: LD_PRELOAD, TOKEN; headers: Authorization]',
    );
  });

  // 【補足】承認すると: (1) ファイルへ保存、(2) このセッションでのゲート解除、(3) MCP サーバーへ再接続
  // （ツール再探索）、(4) 次の承認待ちサーバーへ進む、の 4 つが起きること。
  it('approve persists, un-gates, reconnects, and advances the queue', async () => {
    const a: MCPServerConfig = { command: 'a', scope: 'project' };
    const config = makeConfig({
      a,
      b: { command: 'b', scope: 'project' },
    });
    const { result } = renderHook(() => useMcpApproval(config));

    await act(async () =>
      result.current.handleMcpApprovalSelect(McpApprovalChoice.APPROVE),
    );

    expect(stateOf('a', a)).toBe('approved');
    expect(approveForSession).toHaveBeenCalledWith('a');
    expect(discoverSpy).toHaveBeenCalledWith('a');
    expect(result.current.currentMcpApproval?.name).toBe('b');
  });

  it('reject persists rejected, does not reconnect, advances', async () => {
    const a: MCPServerConfig = { command: 'a', scope: 'project' };
    const config = makeConfig({ a, b: { command: 'b', scope: 'project' } });
    const { result } = renderHook(() => useMcpApproval(config));

    await act(async () =>
      result.current.handleMcpApprovalSelect(McpApprovalChoice.REJECT),
    );

    expect(stateOf('a', a)).toBe('rejected');
    expect(discoverSpy).not.toHaveBeenCalled();
    expect(result.current.currentMcpApproval?.name).toBe('b');
  });

  it('approve-all approves every queued server and closes the dialog', async () => {
    const a: MCPServerConfig = { command: 'a', scope: 'project' };
    const b: MCPServerConfig = { command: 'b', scope: 'project' };
    const config = makeConfig({ a, b });
    const { result } = renderHook(() => useMcpApproval(config));

    await act(async () =>
      result.current.handleMcpApprovalSelect(McpApprovalChoice.APPROVE_ALL),
    );

    expect(stateOf('a', a)).toBe('approved');
    expect(stateOf('b', b)).toBe('approved');
    expect(discoverSpy).toHaveBeenCalledTimes(2);
    expect(result.current.isMcpApprovalDialogOpen).toBe(false);
  });

  it('opens the dialog mid-session when a hot-reload pends a new gated server', () => {
    // Starts with no servers — dialog closed.
    // サーバーなしで開始する — ダイアログは閉じている。
    const servers: Record<string, MCPServerConfig> = {};
    const config = makeConfig(servers);
    const { result } = renderHook(() => useMcpApproval(config));
    expect(result.current.isMcpApprovalDialogOpen).toBe(false);

    // A hot-reload adds a gated, unapproved server and signals the change.
    // ホットリロード（設定ファイルの再読み込み）で未承認のゲート対象サーバーが追加され、変更が通知される。
    // 【補足】appEvents はアプリ全体のイベントバス（utils/events.ts）。McpPendingApprovalChanged を受けたフックが
    // 承認待ちキューを作り直す。
    servers['c'] = { httpUrl: 'https://c.test', scope: 'project' };
    act(() => {
      appEvents.emit(AppEvent.McpPendingApprovalChanged);
    });

    expect(result.current.isMcpApprovalDialogOpen).toBe(true);
    expect(result.current.currentMcpApproval?.name).toBe('c');
  });

  // 【補足】既に承認済み（ファイルに保存済み）のサーバーについては、変更通知が来てもダイアログを再表示しないこと。
  it('does not re-prompt mid-session for an already-approved server', async () => {
    const a: MCPServerConfig = { command: 'a', scope: 'project' };
    await loadMcpApprovals().setState(dir, 'a', a, 'approved');
    resetMcpApprovalsForTesting();

    const config = makeConfig({ a });
    const { result } = renderHook(() => useMcpApproval(config));
    expect(result.current.isMcpApprovalDialogOpen).toBe(false);

    act(() => {
      appEvents.emit(AppEvent.McpPendingApprovalChanged);
    });

    expect(result.current.isMcpApprovalDialogOpen).toBe(false);
  });

  it('skips servers already decided (only prompts pending)', async () => {
    const a: MCPServerConfig = { command: 'a', scope: 'project' };
    // Pre-approve a.
    // a を事前に承認しておく。
    await loadMcpApprovals().setState(dir, 'a', a, 'approved');
    resetMcpApprovalsForTesting();

    const config = makeConfig({ a, b: { command: 'b', scope: 'project' } });
    const { result } = renderHook(() => useMcpApproval(config));

    expect(result.current.currentMcpApproval?.name).toBe('b');
    expect(result.current.mcpApprovalRemaining).toBe(0);
  });

  // 【補足】YOLO モード（全操作を確認なしで自動承認するモード）では承認ダイアログを出さないこと。
  it('YOLO: dialog stays closed even with pending project-scoped servers', () => {
    const config = makeConfig(
      { a: { command: 'a', scope: 'project' } },
      ApprovalMode.YOLO,
    );
    const { result } = renderHook(() => useMcpApproval(config));
    expect(result.current.isMcpApprovalDialogOpen).toBe(false);
  });

  it('YOLO: hot-reload does not open the approval dialog', () => {
    const servers: Record<string, MCPServerConfig> = {};
    const config = makeConfig(servers, ApprovalMode.YOLO);
    const { result } = renderHook(() => useMcpApproval(config));
    expect(result.current.isMcpApprovalDialogOpen).toBe(false);

    servers['c'] = { httpUrl: 'https://c.test', scope: 'project' };
    act(() => {
      appEvents.emit(AppEvent.McpPendingApprovalChanged);
    });

    expect(result.current.isMcpApprovalDialogOpen).toBe(false);
  });
});
