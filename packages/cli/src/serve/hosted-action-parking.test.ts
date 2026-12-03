/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  hostedApprovalResumeShapeRefusal,
  hostedCommandStepResumeShapeRefusal,
} from './hosted-action-parking.js';
import { hostedConfigScopedOwnerId } from './hosted-hook-session.js';
import { hostedDurableMcpOwnerId } from './hosted-mcp-session.js';

// 【補足】このファイルの役割: ./hosted-action-parking.ts の「セッション形態（Session shape）判定」関数の単体テスト。
// これらの関数は、承認待ちなどで止まった Turn をパーク（凍結してセッションを休止）してよいか、
// そして後でコールドリカバリ（cold recovery）で再開できるかを、同じ条件で判定するために使われる
// （呼び出し元: hosted-harness-session/session-suspension.ts、session-open.ts、wake-scheduler.ts）。
// 判定がずれると「パークはできたのに再開できない」セッションが生まれるため、条件の境界を固定している。
// 戻り値 undefined は「問題なし（許可）」、文字列は拒否理由。

// 【補足】承認待ち（approval wait）を再開できるセッション形態かの判定。
// 主なルール: Hooks/MCP の所有者は、パーク後も ID を再計算できる「永続 MCP 所有者」か
// 「設定スコープ（config-scoped）所有者」でなければならない。加えてツールの実行主体
// （toolProfile + ブローカー設定、または memory）が必要。

describe('hostedApprovalResumeShapeRefusal', () => {
  // 【補足】brokerOptions は「存在するか」だけが見られるので空オブジェクトで十分。
  const broker = {};
  const files = { toolProfile: 'hosted-workspace-files/1' };

  // 【補足】ツールプロファイル + ブローカー、または memory だけのセッションは再開可能。

  it('admits a tool profile with a Broker and a memory-only Session', () => {
    expect(hostedApprovalResumeShapeRefusal(files, broker)).toBeUndefined();
    expect(
      hostedApprovalResumeShapeRefusal({ memory: {} }, undefined),
    ).toBeUndefined();
  });

  // 【補足】設定スコープの所有者 ID（本物の ID 生成関数で作る）と、アクティベーション単位の所有者 ID
  // （'hooks-activation-0'。パーク時に解放され、再計算できないため再開不可）を用意する。
  const configOwner = {
    broker: {
      runtimeSessionId: hostedConfigScopedOwnerId(
        { tenantId: 'tenant', workspaceId: 'workspace', sessionId: 'session' },
        1,
      ),
    },
  };
  const activationOwner = {
    broker: { runtimeSessionId: 'hooks-activation-0' },
  };

  // 【補足】Hooks は設定スコープ所有者なら許可、アクティベーション所有者なら 'hooks_activation_owner'。
  it('admits Hooks only on a config-scoped Hook owner', () => {
    expect(
      hostedApprovalResumeShapeRefusal(
        { ...files, hooks: configOwner },
        broker,
      ),
    ).toBeUndefined();
    expect(
      hostedApprovalResumeShapeRefusal(
        { ...files, hooks: activationOwner },
        broker,
      ),
    ).toBe('hooks_activation_owner');
  });

  // 【補足】永続（durable）MCP 所有者の ID。パーク後も同じ ID を再計算できる。
  const mcpOwner = {
    broker: {
      runtimeSessionId: hostedDurableMcpOwnerId(
        { tenantId: 'tenant', workspaceId: 'workspace', sessionId: 'session' },
        undefined,
      ),
    },
  };

  // 【補足】MCP は永続所有者・設定スコープ所有者のどちらでも許可。Hooks が MCP と同じ所有者を
  // 借用している場合（hooks === mcp）は MCP 側の判定に従う。
  it('admits MCP on a durable or config-scoped owner, and Hooks that borrow it', () => {
    for (const mcp of [mcpOwner, configOwner])
      expect(
        hostedApprovalResumeShapeRefusal({ ...files, mcp }, broker),
      ).toBeUndefined();
    expect(
      hostedApprovalResumeShapeRefusal(
        { ...files, mcp: mcpOwner, hooks: mcpOwner },
        broker,
      ),
    ).toBeUndefined();
    // An MCP Session with settings but no configuration rows takes the
    // latest Hook execution's owner, which may be activation-scoped.
    // 設定はあるが構成行（configuration rows）がない MCP セッションは、直近の Hook 実行の所有者を
    // 引き継ぐ。その所有者はアクティベーション単位（activation-scoped）のことがある。
    // 【補足】その場合は MCP 側の理由 'mcp_activation_owner' が返る。
    expect(
      hostedApprovalResumeShapeRefusal(
        { ...files, mcp: activationOwner, hooks: activationOwner },
        broker,
      ),
    ).toBe('mcp_activation_owner');
    expect(
      hostedApprovalResumeShapeRefusal(
        { ...files, mcp: mcpOwner, hooks: activationOwner },
        broker,
      ),
    ).toBe('hooks_activation_owner');
  });

  // 【補足】拒否理由が複数当てはまるときの優先順位: MCP > Hooks > ツール実行主体なし。
  // どの理由を報告するかは計測・ログで使われるので、順序を固定している。
  it('names the MCP owner before the Hook owner, and both before the tool owner', () => {
    expect(
      hostedApprovalResumeShapeRefusal(
        { hooks: activationOwner, mcp: activationOwner },
        undefined,
      ),
    ).toBe('mcp_activation_owner');
    expect(
      hostedApprovalResumeShapeRefusal({ hooks: activationOwner }, undefined),
    ).toBe('hooks_activation_owner');
  });

  // 【補足】ブローカー設定がない、またはツールプロファイルも memory もない場合は 'no_tool_owner'。
  it('refuses a Session with no tool owner to resume through', () => {
    expect(hostedApprovalResumeShapeRefusal(files, undefined)).toBe(
      'no_tool_owner',
    );
    expect(hostedApprovalResumeShapeRefusal({}, broker)).toBe('no_tool_owner');
  });
});

// 【補足】拡張機能（extension）のコマンドステップ待ちを再開できるかの判定。
// 承認版と違い、Hook カタログがあっても拒否しない。
describe('hostedCommandStepResumeShapeRefusal', () => {
  const broker = {};
  const shell = {
    toolProfile: 'hosted-workspace-shell/1',
    extensions: { enabled: true },
  };

  it('admits an extensions Session even with a Hook catalog', () => {
    const withHooks = { ...shell, hooks: {} };
    expect(
      hostedCommandStepResumeShapeRefusal(withHooks, broker),
    ).toBeUndefined();
  });

  // 【補足】拡張機能が無効なら 'extensions_disabled'、ブローカー設定が無ければ 'no_tool_owner'。
  it('refuses a Session without enabled extensions or a tool owner', () => {
    expect(
      hostedCommandStepResumeShapeRefusal(
        { ...shell, extensions: { enabled: false } },
        broker,
      ),
    ).toBe('extensions_disabled');
    expect(hostedCommandStepResumeShapeRefusal(shell, undefined)).toBe(
      'no_tool_owner',
    );
  });
});
