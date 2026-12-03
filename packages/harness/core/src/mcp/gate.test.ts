/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { MCPServerConfig } from './mcpServerConfig.js';
import {
  gateDenyMessage,
  MCP_GATE_DENY_ALLOWLIST,
  MCP_GATE_DENY_EXCLUDELIST,
  MCP_GATE_LIST_DENY_REASONS,
  isHostPolicyDeny,
  MCP_POLICY_BLOCKED_MESSAGE,
  McpSettingsGate,
  type McpGateRequest,
  type McpServerGate,
} from './gate.js';

// 【補足】このファイルの役割: ./gate.ts の MCP サーバー利用可否ゲートを検証する。
// McpSettingsGate は設定の許可リスト（mcp.allowed）と除外リスト（mcp.excluded）だけを見て
// 「このサーバーをこのセッションで使ってよいか」を決める既定実装。McpManager が生成し、
// 各サーバーの接続前に evaluate() で判定される。企業ポリシー等でサーバーを禁止する入口なので、
// 判定順・大文字小文字の扱い・別名（permissionAliases）の扱いを厳密に確認している。

const gate = new McpSettingsGate();

// 【補足】既定値（command: 'node' のサーバー 'docs'、リストは空）に overrides を重ねた判定リクエストを作る。
function request(overrides: Partial<McpGateRequest> = {}): McpGateRequest {
  return {
    config: Object.assign(new MCPServerConfig(), { command: 'node' }),
    serverName: 'docs',
    allowList: [],
    excludeList: [],
    ...overrides,
  };
}

describe('McpSettingsGate', () => {
  it('allows an unrestricted server', () => {
    expect(gate.evaluate(request())).toEqual({ allowed: true });
  });

  // 【補足】許可リストが空でなく、そこに名前が無ければ拒否。ユーザー向け文言は設定キー mcp.allowed を案内する。
  it('denies a server missing from a non-empty allowlist', () => {
    const decision = gate.evaluate(request({ allowList: ['other'] }));

    expect(decision).toMatchObject({
      allowed: false,
      reason: MCP_GATE_DENY_ALLOWLIST,
    });
    expect(gateDenyMessage(decision)).toContain('mcp.allowed');
  });

  // 【補足】空の許可リストは「全て許可」の意味（「何も許可しない」ではない）。
  it('treats an empty allowlist as no restriction', () => {
    expect(gate.evaluate(request({ allowList: [] }))).toEqual({
      allowed: true,
    });
  });

  it('denies a server on the excludelist', () => {
    const decision = gate.evaluate(request({ excludeList: ['docs'] }));

    expect(decision).toMatchObject({
      allowed: false,
      reason: MCP_GATE_DENY_EXCLUDELIST,
    });
    expect(gateDenyMessage(decision)).toContain('mcp.excluded');
  });

  it('reports the allowlist before the excludelist', () => {
    // Order is observable: it decides which remediation the user is told about.
    // 判定順は外から見える: どちらの対処法（どの設定を直すべきか）をユーザーに伝えるかが決まるため。
    const decision = gate.evaluate(
      request({ allowList: ['other'], excludeList: ['docs'] }),
    );

    expect(decision).toMatchObject({ reason: MCP_GATE_DENY_ALLOWLIST });
  });

  it('matches list entries exactly, without case folding', () => {
    // Deliberate: folding case here would admit servers the runtime rejects
    // today. `canLoadServer` in the CLI folds case for display only.
    // 意図的: ここで大文字小文字を同一視すると、現在ランタイムが拒否しているサーバーまで
    // 許可してしまう。CLI の `canLoadServer` が大文字小文字を同一視するのは表示用途だけ。
    expect(gate.evaluate(request({ allowList: ['DOCS'] }))).toMatchObject({
      allowed: false,
      reason: MCP_GATE_DENY_ALLOWLIST,
    });
    expect(gate.evaluate(request({ excludeList: ['DOCS'] }))).toEqual({
      allowed: true,
    });
  });

  // 【補足】企業管理（managed）サーバーは内部名（'enterprise_123'）と元の名前（別名 'docs'）の
  // 2 つを持つ。許可はどちらの名前でも一致すればよく（ただし大文字小文字は区別）、
  // 除外はどちらの名前で指定されていても優先して拒否される。
  it('matches canonical and original enterprise names exactly with either exclusion winning', () => {
    const managed = {
      serverName: 'enterprise_123',
      permissionAliases: ['docs'],
    };
    expect(
      gate.evaluate(request({ ...managed, allowList: ['docs'] })).allowed,
    ).toBe(true);
    expect(
      gate.evaluate(request({ ...managed, allowList: ['enterprise_123'] }))
        .allowed,
    ).toBe(true);
    expect(
      gate.evaluate(request({ ...managed, allowList: ['DOCS'] })).allowed,
    ).toBe(false);
    expect(
      gate.evaluate(
        request({
          ...managed,
          allowList: ['enterprise_123'],
          excludeList: ['docs'],
        }),
      ).allowed,
    ).toBe(false);
    expect(
      gate.evaluate(
        request({
          ...managed,
          allowList: ['docs'],
          excludeList: ['enterprise_123'],
        }),
      ).allowed,
    ).toBe(false);
  });

  it('has no lifecycle of its own', () => {
    // The settings gate reads through to the caller's inputs, so there is
    // nothing to warm up, poll, or tear down.
    // 設定ゲートは呼び出し側の入力をその場で読むだけなので、事前準備・ポーリング・後片付けが不要。
    // 【補足】McpServerGate の initialize/start/stop は任意メソッド（`?`）。製品側の別実装では
    // 使われうるが、既定実装は持たないことを確認する。
    const asGate: McpServerGate = gate;
    expect(asGate.initialize).toBeUndefined();
    expect(asGate.start).toBeUndefined();
    expect(asGate.stop).toBeUndefined();
  });
});

// 【補足】拒否理由（reason）の分類とメッセージ生成の検証。
describe('gate deny reasons', () => {
  it('names the administrator-list reasons core reacts to', () => {
    expect(MCP_GATE_LIST_DENY_REASONS).toEqual([
      MCP_GATE_DENY_ALLOWLIST,
      MCP_GATE_DENY_EXCLUDELIST,
    ]);
    // A host policy reason is deliberately not named here: core only needs to
    // tell "the user's own lists rejected it" from "some host policy did".
    // ホストポリシー由来の理由は意図的にここへ列挙しない: core が区別したいのは「ユーザー自身の
    // リストが拒否した」のか「何らかのホストポリシーが拒否した」のか、だけだから。
    // 【補足】isHostPolicyDeny() はリスト由来以外の拒否（例: 'enterprise'）を true にする。
    expect(MCP_GATE_LIST_DENY_REASONS).not.toContain('enterprise');
    expect(isHostPolicyDeny({ allowed: false, reason: 'enterprise' })).toBe(
      true,
    );
    expect(
      isHostPolicyDeny({ allowed: false, reason: MCP_GATE_DENY_ALLOWLIST }),
    ).toBe(false);
    expect(isHostPolicyDeny({ allowed: true })).toBe(false);
  });

  // 【補足】未知の reason で detail も無ければ汎用メッセージ、detail があればその文言をそのまま使う。
  it('falls back to a generic message when a gate supplies no wording', () => {
    expect(gateDenyMessage({ allowed: false, reason: 'something-new' })).toBe(
      MCP_POLICY_BLOCKED_MESSAGE,
    );
    expect(
      gateDenyMessage({
        allowed: false,
        reason: 'something-new',
        detail: 'host wording',
      }),
    ).toBe('host wording');
  });

  it('returns no message for an allow', () => {
    expect(gateDenyMessage({ allowed: true })).toBe('');
  });
});
