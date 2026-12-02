/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッションの途中で「参照ソース記録ツール」（ToolNames.RECORD_SOURCE = 'record_source'。
// packages/core/src/services/session-sources.ts の SessionSourceService が管理する、セッションに紐づく
// 参照ソース（ワークスペース内ファイル・添付・URL）を記録するツール）を遅れて有効化したとき
// （Config.registerSessionSourceTool()、packages/core/src/config/config.ts）の挙動を検証する。
// 権限設定によるツールの登録状態（registered / deferred / disabled）と、visibleTools での公開指定の組み合わせごとに、
//   - レジストリに登録されるか、遅延ツール一覧（getDeferredToolSummary）に載るか
//   - モデルへの関数宣言に現れるか
//   - 起動時コンテキスト（startup context: 会話履歴の先頭に置く環境情報）の再生成で遅延ツールとして案内されるか
//   - 既存の会話履歴（2 件目以降）が壊れないか
// を確認する。

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config } from './config.js';
import {
  getInitialChatHistory,
  getStartupContextLength,
} from '../core/environmentContext.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { LlmClient } from '../core/client.js';
import { LlmChat } from '../core/llm-chat.js';
import { ToolSearchTool } from '../tools/tool-search.js';
import { ToolCallTool } from '../tools/tool-call.js';
import { ToolNames } from '../tools/tool-names.js';
import { SessionSourceService } from '../services/session-sources.js';
import { PermissionManager } from '../permissions/permission-manager.js';

// 【補足】テストで作った一時ワークスペースを集め、afterEach でまとめて削除する。
// splice(0) は配列を空にしつつ中身を取り出す書き方（次のテストに古いパスを残さない）。
const workspaces: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    workspaces
      .splice(0)
      .map((workspace) => rm(workspace, { recursive: true, force: true })),
  );
});

describe('late session source activation', () => {
  // 【補足】期待値の表:
  //   status      visible | レジストリ | 遅延一覧 | 関数宣言 | 起動コンテキストで案内
  //   registered  false   | あり       | あり     | なし     | あり
  //   registered  true    | あり       | なし     | あり     | なし
  //   deferred    false   | あり       | あり     | なし     | あり
  //   disabled    false   | なし       | なし     | なし     | なし
  it.each([
    { status: 'registered', visible: false },
    { status: 'registered', visible: true },
    { status: 'deferred', visible: false },
    { status: 'disabled', visible: false },
  ] as const)(
    'refreshes source discovery and declarations ($status, visible=$visible)',
    async ({ status, visible }) => {
      const workspace = await mkdtemp(
        join(tmpdir(), 'qwen-source-activation-'),
      );
      workspaces.push(workspace);
      const config = new Config({
        cwd: workspace,
        targetDir: workspace,
        model: 'test-model',
        debugMode: false,
        chatRecording: false,
        usageStatisticsEnabled: false,
        telemetry: { enabled: false },
        visibleTools: visible ? [ToolNames.RECORD_SOURCE] : [],
      });
      const registry = new ToolRegistry(config);
      vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
      registry.registerTool(new ToolCallTool(registry));
      registry.registerTool(new ToolSearchTool(config));
      // 【補足】準備: 起動時コンテキスト（1 件）＋既存の会話 2 件を持つチャットを LlmClient に直接差し込む。
      // client['chat'] はブラケット記法で private フィールドに代入するテスト用の書き方（型チェックを通る）。
      const client = new LlmClient(config);
      const [startupHistory] = await getInitialChatHistory(config);
      const conversation = [
        { role: 'user', parts: [{ text: 'Keep the previous request' }] },
        { role: 'model', parts: [{ text: 'Keep the previous answer' }] },
      ];
      client['chat'] = new LlmChat(config, {}, [
        ...startupHistory,
        ...conversation,
      ]);
      expect(getStartupContextLength(client.getHistory())).toBe(1);
      await client.setTools();
      const permissions = new PermissionManager(config);
      vi.spyOn(permissions, 'getToolRegistrationStatus').mockResolvedValue(
        status,
      );
      vi.spyOn(config, 'getPermissionManager').mockReturnValue(permissions);
      config.setSessionSourceServiceFactory(
        () =>
          new SessionSourceService({
            sessionId: config.getSessionId(),
            workspaceCwd: () => config.storage.getProjectRoot(),
            load: async () => ({}),
            persist: async () => undefined,
          }),
      );
      // 【補足】権限マネージャーの getToolRegistrationStatus をモックして登録状態を決め、出典記録ツールを遅れて登録する。
      // registerSessionSourceTool() 直後はまだレジストリに現れず、次の setTools() で反映されることを確認する。
      await config.registerSessionSourceTool(registry);
      expect(
        registry
          .getDeferredToolSummary()
          .some(({ name }) => name === ToolNames.RECORD_SOURCE),
      ).toBe(false);
      expect(
        registry
          .getAllTools()
          .some(({ name }) => name === ToolNames.RECORD_SOURCE),
      ).toBe(false);
      await client.setTools();
      expect(
        registry
          .getAllTools()
          .some(({ name }) => name === ToolNames.RECORD_SOURCE),
      ).toBe(status !== 'disabled');
      expect(
        registry
          .getDeferredToolSummary()
          .some(({ name }) => name === ToolNames.RECORD_SOURCE),
      ).toBe(status !== 'disabled' && !visible);
      const declarations =
        client
          .getChat()
          .getGenerationConfig()
          .tools?.flatMap((tool) =>
            'functionDeclarations' in tool
              ? (tool.functionDeclarations ?? [])
              : [],
          ) ?? [];
      expect(
        declarations.some(({ name }) => name === ToolNames.RECORD_SOURCE),
      ).toBe(visible);
      expect(registry.isDeferredToolRevealed(ToolNames.RECORD_SOURCE)).toBe(
        false,
      );
      // 【補足】起動時コンテキストの再生成（refreshStartupContextReminder）前は履歴にツール名が無く、
      // 再生成後は遅延ツールとして案内される場合だけ現れる。先頭の起動コンテキストは 1 件のまま置き換わり、
      // 以降の会話はそのまま残る。
      const beforeContextRefresh = JSON.stringify(client.getHistory());
      expect(beforeContextRefresh).not.toContain(ToolNames.RECORD_SOURCE);
      await client.refreshStartupContextReminder();
      const history = client.getHistory();
      expect(JSON.stringify(history).includes(ToolNames.RECORD_SOURCE)).toBe(
        status !== 'disabled' && !visible,
      );
      expect(getStartupContextLength(history)).toBe(1);
      expect(history.slice(1)).toEqual(conversation);
    },
  );
});
