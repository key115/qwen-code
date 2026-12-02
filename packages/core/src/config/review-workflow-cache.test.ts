/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /review スキルが途中でワークフロー機能を有効化したとき
// （Config.enableReviewWorkflow()、packages/core/src/config/config.ts）に、モデルへ送るツール宣言が変わらない
// （= プロンプトキャッシュが途切れない、cache continuity）ことを検証する回帰テスト。
// CodeModeOnly 構成では WORKFLOW ツールは遅延（deferred）扱いでレジストリに追加され、宣言には現れず、
// tool_search で検索したときに初めて exec 用シグネチャ（tools.workflow(args: ...)）として公開される。

import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Config } from './config.js';
import type { LlmChat } from '../core/llm-chat.js';
import { PermissionManager } from '../permissions/permission-manager.js';
import { ExecTool } from '../tools/exec.js';
import { ToolNames } from '../tools/tool-names.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { ToolSearchTool } from '../tools/tool-search.js';

describe('review workflow cache continuity', () => {
  let directory: string;

  // 【補足】QWEN_HOME を一時ディレクトリに向け、ワークフローの有効/無効を指定する環境変数を未設定にして、
  // ワークフロー機能が無効な状態から始める。
  beforeEach(() => {
    directory = mkdtempSync(path.join(os.tmpdir(), 'review-workflow-cache-'));
    vi.stubEnv('QWEN_HOME', directory);
    vi.stubEnv('QWEN_CODE_ENABLE_WORKFLOWS', undefined);
    vi.stubEnv('QWEN_CODE_DISABLE_WORKFLOWS', undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  });

  it('keeps declarations stable through workflow activation and search', async () => {
    const config = new Config({
      cwd: directory,
      targetDir: directory,
      model: 'test-model',
      debugMode: false,
      codeModeOnly: true,
    });
    const permissions = new PermissionManager(config);
    permissions.initialize();
    vi.spyOn(config, 'getPermissionManager').mockReturnValue(permissions);
    const registry = new ToolRegistry(config);
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
    registry.registerTool(new ExecTool(config));
    registry.registerTool(new ToolSearchTool(config));
    const setTools = vi.fn();
    const client = config.getLlmClient();
    vi.spyOn(client, 'isInitialized').mockReturnValue(true);
    vi.spyOn(client, 'getChat').mockReturnValue({
      setTools,
    } as unknown as LlmChat);

    // 【補足】手順:
    //   1. LlmClient.setTools() でチャットに渡したツール宣言を before として保存（WORKFLOW はまだ未登録）
    //   2. enableReviewWorkflow() で WORKFLOW を登録 → setTools が再度呼ばれるが、宣言は before と同一
    //   3. tool_search で 'select:workflow' を検索すると、<function>…</function> 内に WORKFLOW のスキーマと
    //      jsName・exec 用シグネチャが返る
    //   4. 検索後に setTools() しても宣言は before と同一（検索結果は会話内のテキストで渡し、宣言は変えない）
    await client.setTools();
    const before = JSON.stringify(setTools.mock.lastCall?.[0]);
    expect(registry.getAllToolNames()).not.toContain(ToolNames.WORKFLOW);
    await config.enableReviewWorkflow();
    expect(setTools).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(setTools.mock.lastCall?.[0])).toBe(before);

    const result = await registry
      .getTool(ToolNames.TOOL_SEARCH)!
      .build({ query: 'select:workflow' })
      .execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    const declaration = String(result.llmContent).match(
      /<function>(.*?)<\/function>/s,
    )?.[1];
    expect(declaration).toBeDefined();
    expect(JSON.parse(declaration!)).toMatchObject({
      ...registry.getTool(ToolNames.WORKFLOW)!.schema,
      jsName: 'workflow',
      signature: expect.stringContaining('tools.workflow(args:'),
    });
    await client.setTools();
    expect(JSON.stringify(setTools.mock.lastCall?.[0])).toBe(before);
  });
});
