/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マルチモーダル（Omni）のメディアポリシー機能と CodeModeOnly モードの組み合わせを、
// CoreToolScheduler（packages/core/src/core/coreToolScheduler.ts）経由で検証する結合テスト。
//   1. 'fixed_policy' 発行元（ユーザーやモデルではなく、システムのメディア処理ポリシーが固定的に起動する呼び出し）は
//      メディアポリシー記述子（mediaPolicyDescriptor）を持つツールにだけ許可されること
//   2. exec 内のツールが返したメディア（画像の fileData や注釈テキスト）が、後でスクリプトが失敗しても失われないこと

import { describe, expect, it, vi } from 'vitest';
import type { Part } from '@google/genai';
import { ApprovalMode } from '../config/approval-mode.js';
import { CoreToolScheduler } from '../core/coreToolScheduler.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { MockTool } from '../test-utils/mock-tool.js';
import { ExecTool } from '../tools/exec.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { Kind, type MediaPolicyToolDescriptor } from '../tools/tools.js';

// 【補足】MockTool に mediaPolicyDescriptor（画像を入力に取り、メディアを必ず出力するツールである旨の宣言）を
// 付けたテスト用ツール。`override get` は親クラスのゲッターを上書きする TypeScript 構文（Java の @Override に相当）。
class PolicyTool extends MockTool {
  override get mediaPolicyDescriptor(): MediaPolicyToolDescriptor {
    return {
      kind: 'media_policy',
      inputMediaTypes: ['image'],
      outputs: [{ kind: 'media', required: true }],
    };
  }
}

// 【補足】CodeModeOnly の Config・ToolRegistry・CoreToolScheduler を組み立てる。
// onAllToolCallsComplete に渡した completed モックで、スケジュールした呼び出しの最終状態を受け取る。
function setup(omniEnabled = false) {
  const config = makeFakeConfig({
    codeModeOnly: true,
    omniEnabled,
    approvalMode: ApprovalMode.DEFAULT,
    targetDir: '/tmp',
    cwd: '/tmp',
  });
  const registry = new ToolRegistry(config);
  vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
  const completed = vi.fn();
  const scheduler = new CoreToolScheduler({
    config,
    onAllToolCallsComplete: async (calls) => completed(calls),
    onToolCallsUpdate: vi.fn(),
    getPreferredEditor: () => undefined,
    onEditorClose: vi.fn(),
  });
  return { config, registry, completed, scheduler };
}

describe('Omni integration with CodeModeOnly', () => {
  // 【補足】fixed_policy の呼び出しは、記述子を持つ PolicyTool なら実行されて success、
  // 持たない MockTool なら実行前に拒否（executionStatus 'not_started'、execute は呼ばれない）。
  // 偽装された発行元が Shell や Edit など一般ツールの権限確認を迂回する抜け道にならないことの確認。
  it.each([true, false])(
    'admits fixed_policy only for a media tool (descriptor=%s)',
    async (policy) => {
      const { registry, completed, scheduler } = setup();
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'processed',
        returnDisplay: 'processed',
      });
      registry.registerTool(
        new (policy ? PolicyTool : MockTool)({
          name: 'omni_downsample_image',
          kind: Kind.Read,
          execute,
        }),
      );
      await scheduler.schedule(
        {
          callId: 'fixed-policy',
          name: 'omni_downsample_image',
          args: {},
          isClientInitiated: false,
          prompt_id: 'policy-prompt',
          executionOrigin: {
            kind: 'fixed_policy',
            policyId: 'guard',
            stage: 'transport_guard',
          },
        },
        new AbortController().signal,
      );
      await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());
      const call = completed.mock.calls[0]?.[0][0];
      expect(call?.status).toBe(policy ? 'success' : 'error');
      expect(execute).toHaveBeenCalledTimes(policy ? 1 : 0);
      if (!policy) expect(call.response.executionStatus).toBe('not_started');
    },
  );

  // 【補足】exec 内で read_media が返した functionResponse.parts（媒体リソースの注釈テキスト、
  // 解像度変更の説明、fileData の画像参照、派生テキスト）が、外側の exec の応答にそのまま引き継がれることを確認する。
  // スクリプトがその後 throw しても（scriptFails=true）呼び出しは success 扱いで、出力にはエラー文も含まれる。
  // 中国語の注釈文字列はテストデータ（実運用のメディア注釈形式）なので変更しない。
  it.each([false, true])(
    'retains uploaded media and annotations even after a later script error (%s)',
    async (scriptFails) => {
      const { config, registry, completed, scheduler } = setup(true);
      registry.registerTool(new ExecTool(config));
      const parts: Part[] = [
        { text: '【媒体资源】sample.png：media-1-ab' },
        { text: '【媒体处理说明】sample.png：2048px → 768px' },
        { fileData: { mimeType: 'image/png', fileUri: 'oss://sample' } },
        { text: 'derived transcript' },
      ];
      registry.registerTool(
        new MockTool({
          name: 'read_media',
          kind: Kind.Read,
          execute: async () => ({
            llmContent: [
              {
                functionResponse: {
                  name: 'read_media',
                  id: 'exec-media:code:1',
                  response: { output: 'read sample.png' },
                  parts,
                },
              },
            ],
            returnDisplay: 'read sample.png',
          }),
        }),
      );
      await scheduler.schedule(
        {
          callId: 'exec-media',
          name: 'exec',
          args: {
            source: `const result = await tools.read_media({}); text(result.output); result.content?.forEach(image); ${scriptFails ? "throw new Error('later failure');" : ''}`,
          },
          isClientInitiated: false,
          prompt_id: 'media-prompt',
        },
        new AbortController().signal,
      );
      await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());
      const call = completed.mock.calls[0]?.[0][0];
      expect(call?.status).toBe('success');
      const response = call.response.responseParts[0].functionResponse;
      expect(response.parts).toEqual(parts);
      expect(response.response.output).toContain('read sample.png');
      if (scriptFails)
        expect(response.response.output).toContain('later failure');
    },
    10_000,
  );
});
