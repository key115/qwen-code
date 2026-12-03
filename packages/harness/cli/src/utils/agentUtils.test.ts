/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';

// 【補足】このファイルの役割: agentUtils.ts の renderAgentActionFeedback() のテスト。
// agentSettings.ts の enableAgent / disableAgent の結果（AgentActionResult）から、ユーザーに見せる
// 文言（「Agent "x" enabled by setting it to enabled in ... settings.」等）を組み立てる関数。
// スコープ名とパスの装飾（太字・薄字など）は呼び出し側が formatScope コールバックで決めるので、
// テストでは `[label:path]` という目印付きの文字列を返す関数を渡し、組み立て結果だけを検証する。
// settings モジュールは SettingScope の値だけを持つモックに差し替え、重い設定読み込みを避けている。

vi.mock('../config/settings.js', () => ({
  SettingScope: {
    User: 'User',
    Project: 'Project',
  },
}));

import { renderAgentActionFeedback } from './agentUtils.js';
import { SettingScope } from '../config/settings.js';
import type { AgentActionResult } from './agentSettings.js';

describe('agentUtils', () => {
  describe('renderAgentActionFeedback', () => {
    const mockFormatScope = (label: string, path: string) =>
      `[${label}:${path}]`;

    it('should return error message if status is error', () => {
      // 【補足】エラー時は結果の error メッセージをそのまま返す。
      const result: AgentActionResult = {
        status: 'error',
        agentName: 'my-agent',
        action: 'enable',
        modifiedScopes: [],
        alreadyInStateScopes: [],
        error: 'Something went wrong',
      };
      expect(renderAgentActionFeedback(result, mockFormatScope)).toBe(
        'Something went wrong',
      );
    });

    it('should return default error message if status is error and no error message provided', () => {
      // 【補足】error メッセージが無ければ、操作名とエージェント名から既定の文言を作る。
      const result: AgentActionResult = {
        status: 'error',
        agentName: 'my-agent',
        action: 'enable',
        modifiedScopes: [],
        alreadyInStateScopes: [],
      };
      expect(renderAgentActionFeedback(result, mockFormatScope)).toBe(
        'An error occurred while attempting to enable agent "my-agent".',
      );
    });

    it('should return no-op message for enable', () => {
      const result: AgentActionResult = {
        status: 'no-op',
        agentName: 'my-agent',
        action: 'enable',
        modifiedScopes: [],
        alreadyInStateScopes: [],
      };
      expect(renderAgentActionFeedback(result, mockFormatScope)).toBe(
        'Agent "my-agent" is already enabled.',
      );
    });

    it('should return no-op message for disable', () => {
      const result: AgentActionResult = {
        status: 'no-op',
        agentName: 'my-agent',
        action: 'disable',
        modifiedScopes: [],
        alreadyInStateScopes: [],
      };
      expect(renderAgentActionFeedback(result, mockFormatScope)).toBe(
        'Agent "my-agent" is already disabled.',
      );
    });

    it('should return success message for enable (single scope)', () => {
      const result: AgentActionResult = {
        status: 'success',
        agentName: 'my-agent',
        action: 'enable',
        modifiedScopes: [
          { scope: SettingScope.User, path: '/path/to/user/settings' },
        ],
        alreadyInStateScopes: [],
      };
      expect(renderAgentActionFeedback(result, mockFormatScope)).toBe(
        'Agent "my-agent" enabled by setting it to enabled in [user:/path/to/user/settings] settings.',
      );
    });

    it('should return success message for enable (two scopes)', () => {
      // 【補足】変更したスコープ（modifiedScopes）とすでに有効だったスコープ（alreadyInStateScopes）を
      // 合わせて「A and B」形式で列挙する。スコープ名は小文字（user / project）に変換される。
      const result: AgentActionResult = {
        status: 'success',
        agentName: 'my-agent',
        action: 'enable',
        modifiedScopes: [
          { scope: SettingScope.User, path: '/path/to/user/settings' },
        ],
        alreadyInStateScopes: [
          {
            scope: SettingScope.Project,
            path: '/path/to/workspace/settings',
          },
        ],
      };
      expect(renderAgentActionFeedback(result, mockFormatScope)).toBe(
        'Agent "my-agent" enabled by setting it to enabled in [user:/path/to/user/settings] and [project:/path/to/workspace/settings] settings.',
      );
    });

    it('should return success message for disable (single scope)', () => {
      const result: AgentActionResult = {
        status: 'success',
        agentName: 'my-agent',
        action: 'disable',
        modifiedScopes: [
          { scope: SettingScope.User, path: '/path/to/user/settings' },
        ],
        alreadyInStateScopes: [],
      };
      expect(renderAgentActionFeedback(result, mockFormatScope)).toBe(
        'Agent "my-agent" disabled by setting it to disabled in [user:/path/to/user/settings] settings.',
      );
    });

    it('should return success message for disable (two scopes)', () => {
      // 【補足】無効化で 2 スコープとも無効になった場合は「is now disabled in both ...」という別の文言になる。
      const result: AgentActionResult = {
        status: 'success',
        agentName: 'my-agent',
        action: 'disable',
        modifiedScopes: [
          { scope: SettingScope.User, path: '/path/to/user/settings' },
        ],
        alreadyInStateScopes: [
          {
            scope: SettingScope.Project,
            path: '/path/to/workspace/settings',
          },
        ],
      };
      expect(renderAgentActionFeedback(result, mockFormatScope)).toBe(
        'Agent "my-agent" is now disabled in both [user:/path/to/user/settings] and [project:/path/to/workspace/settings] settings.',
      );
    });
  });
});
