/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./managed-detach.ts の detachCurrentSessionToAgentView() の単体テスト。
// 現在の対話セッションを Agent View の監視デーモン（supervisor）へ引き渡す（adopt RPC）際に、
// セッション ID・作業ディレクトリ・承認モード・サンドボックス設定・端末サイズを正しく渡すかを検証する。
// ensureSupervisor を差し替えて実際のデーモンは起動せず、adopt モックの呼び出し引数を検査する。
// 特にサンドボックス設定は「文字列ならそのまま、オブジェクトなら JSON 文字列、null/undefined なら undefined」に
// 正規化されることを複数テストで固定している。
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { detachCurrentSessionToAgentView } from './managed-detach.js';

describe('detachCurrentSessionToAgentView', () => {
  // 【補足】基本ケース: 各パスは path.resolve で絶対パス化され、端末サイズも含めて adopt に渡ること。
  // adopt モック内で後に宣言する sessionId を参照しているが、呼ばれるのは宣言後なので問題ない
  // （const の一時的デッドゾーン TDZ は実行時点で評価される）。
  it('asks the supervisor to adopt the current idle session', async () => {
    const globalDir = '/tmp/qwen-agent-view-detach';
    const adopt = vi.fn(async () => ({ sessionId, adopted: true }));
    const sessionId = '123e4567-e89b-12d3-a456-426614174000';
    const config = {
      getSessionId: () => sessionId,
      getProjectRoot: () => path.join(globalDir, 'project'),
      getTargetDir: () => path.join(globalDir, 'project', 'src'),
      getApprovalMode: () => 'default',
      getSandbox: () => undefined,
    };

    const result = await detachCurrentSessionToAgentView(config, {
      globalDir,
      terminal: { columns: 100, rows: 40 },
      ensureSupervisor: async () => ({
        adopt,
      }),
    });

    expect(result).toEqual({ sessionId });
    expect(adopt).toHaveBeenCalledWith({
      sessionId,
      projectCwd: path.resolve(globalDir, 'project'),
      activeCwd: path.resolve(globalDir, 'project', 'src'),
      approvalMode: 'default',
      sandbox: undefined,
      terminal: { columns: 100, rows: 40 },
    });
  });

  // 【補足】承認モードが未設定なら文字列 'undefined' にせず undefined のまま渡す（String() 変換の事故防止）。
  it('does not stringify a missing approval mode', async () => {
    const adopt = vi.fn(async () => ({ sessionId, adopted: true }));
    const sessionId = '123e4567-e89b-12d3-a456-426614174000';
    const config = {
      getSessionId: () => sessionId,
      getProjectRoot: () => '/project',
      getTargetDir: () => '/project',
      getApprovalMode: () => undefined,
      getSandbox: () => undefined,
    };

    await detachCurrentSessionToAgentView(config, {
      ensureSupervisor: async () => ({ adopt }),
    });

    expect(adopt).toHaveBeenCalledWith(
      expect.objectContaining({
        approvalMode: undefined,
      }),
    );
  });

  // 【補足】文字列のサンドボックス指定（'linux'）は JSON.stringify せずそのまま（'"linux"' にしない）。
  it('passes a string sandbox mode through without JSON quoting', async () => {
    const adopt = vi.fn(async () => ({ sessionId, adopted: true }));
    const sessionId = '123e4567-e89b-12d3-a456-426614174000';
    const config = {
      getSessionId: () => sessionId,
      getProjectRoot: () => '/project',
      getTargetDir: () => '/project',
      getApprovalMode: () => undefined,
      getSandbox: () => 'linux',
    };

    await detachCurrentSessionToAgentView(config, {
      ensureSupervisor: async () => ({ adopt }),
    });

    expect(adopt).toHaveBeenCalledWith(
      expect.objectContaining({
        sandbox: 'linux',
      }),
    );
  });

  // 【補足】null は文字列 'null' にせず undefined として渡す。
  it('does not stringify a null sandbox mode', async () => {
    const adopt = vi.fn(async () => ({ sessionId, adopted: true }));
    const sessionId = '123e4567-e89b-12d3-a456-426614174000';
    const config = {
      getSessionId: () => sessionId,
      getProjectRoot: () => '/project',
      getTargetDir: () => '/project',
      getApprovalMode: () => undefined,
      getSandbox: () => null,
    };

    await detachCurrentSessionToAgentView(config, {
      ensureSupervisor: async () => ({ adopt }),
    });

    expect(adopt).toHaveBeenCalledWith(
      expect.objectContaining({
        sandbox: undefined,
      }),
    );
  });

  // 【補足】オブジェクトのサンドボックス設定（docker コマンドとイメージ等）は RPC で渡せるよう JSON 文字列化する。
  it('JSON-stringifies an object sandbox config', async () => {
    const adopt = vi.fn(async () => ({ sessionId, adopted: true }));
    const sessionId = '123e4567-e89b-12d3-a456-426614174000';
    const config = {
      getSessionId: () => sessionId,
      getProjectRoot: () => '/project',
      getTargetDir: () => '/project',
      getApprovalMode: () => undefined,
      getSandbox: () => ({ command: 'docker', image: 'qwen-sandbox' }),
    };

    await detachCurrentSessionToAgentView(config, {
      ensureSupervisor: async () => ({ adopt }),
    });

    expect(adopt).toHaveBeenCalledWith(
      expect.objectContaining({
        sandbox: '{"command":"docker","image":"qwen-sandbox"}',
      }),
    );
  });
});
