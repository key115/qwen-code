/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core';
import { dreamCommand } from './dreamCommand.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';

// 【補足】このファイルの役割: スラッシュコマンド `/dream`（dreamCommand.ts）の単体テスト。
// `/dream` は自動メモリーのトピックファイルを整理・統合（consolidate）するコマンドで、動作が 2 系統ある:
// - 通常（対話/ACP）: 統合用プロンプトを作って `submit_prompt` としてメインモデルに送らせる。
// - 構造化想起モード（getMemoryRecallMode() === 'structured'）: runManualDream() でランタイム側が統合を完了させる。
// さらに「手動 dream 実行記録（writeDreamManualRun）」を書くタイミングが、対話モードでは完了後（onComplete）、
// ACP モードでは即時、と異なる点を検証する。MemoryManager はすべて vi.fn() のモックで置き換えている。
describe('dreamCommand', () => {
  // 【補足】ACP モードでも使えるよう supportedModes に 'acp' が含まれることを確認する。
  it('declares acp in supportedModes', () => {
    expect(dreamCommand.supportedModes).toEqual(['interactive', 'acp']);
  });

  // 【補足】Config 未ロード（null）のとき、例外にせずエラーメッセージを返すことを確認する。
  it('returns error when config is not loaded', async () => {
    const context = createMockCommandContext({ services: { config: null } });
    const result = await dreamCommand.action?.(context, '');
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('Config'),
    });
  });

  // 【補足】対話モード（既定）の検証:
  // 1. buildConsolidationPrompt() が「メモリーのルート」と「会話履歴ディレクトリ（<プロジェクトDir>/chats）」で呼ばれる。
  // 2. 戻り値は submit_prompt で、onComplete コールバックが付いている。
  // 3. 記録の書き込み（writeDreamManualRun）はまだ呼ばれていない（モデルの処理完了後に onComplete で行うため）。
  // path.join を使うのは OS ごとのパス区切り（Windows の '\'）の違いをテストで吸収するため。
  it('submits a consolidation prompt in interactive mode without eager metadata write', async () => {
    const projectRoot = path.join('tmp', 'dream-project');
    const buildConsolidationPrompt = vi.fn().mockReturnValue('dream prompt');
    const writeDreamManualRun = vi.fn();
    const context = createMockCommandContext({
      services: {
        config: {
          getProjectRoot: vi.fn().mockReturnValue(projectRoot),
          getMemoryManager: vi.fn().mockReturnValue({
            buildConsolidationPrompt,
            writeDreamManualRun,
          }),
          getSessionId: vi.fn().mockReturnValue('session-1'),
        },
      },
    });

    const result = await dreamCommand.action?.(context, '');
    const expectedTranscriptDir = path.join(
      new Storage(projectRoot).getProjectDir(),
      'chats',
    );

    expect(result).toEqual({
      type: 'submit_prompt',
      content: 'dream prompt',
      onComplete: expect.any(Function),
    });
    expect(buildConsolidationPrompt).toHaveBeenCalledWith(
      expect.any(String),
      expectedTranscriptDir,
    );
    // In interactive mode, writeDreamManualRun is deferred to onComplete
    // 対話モードでは writeDreamManualRun は onComplete まで遅延される
    expect(writeDreamManualRun).not.toHaveBeenCalled();
  });

  it('runs the runtime-managed dream instead of submitting a prompt in structured mode', async () => {
    // The structured session prompt forbids the main model from touching
    // managed-memory paths with the file tools the consolidation prompt
    // requires, so /dream must not submit that prompt to the main model.
    //
    // 日本語
    // 構造化セッションのプロンプトは、統合プロンプトが必要とするファイルツールでメインモデルが
    // 管理メモリーのパスに触れることを禁止している。そのため /dream はそのプロンプトをメインモデルに送ってはならない。
    // 【補足】ここでは runManualDream() が引数（projectRoot, config, sessionId, undefined, abortSignal）で呼ばれ、
    // buildConsolidationPrompt() は呼ばれず、結果の systemMessage が info メッセージとして返ることを確認する。
    // モックコンテキストの abortSignal は未設定なので最後の引数は undefined になる。
    const projectRoot = path.join('tmp', 'dream-project');
    const buildConsolidationPrompt = vi.fn().mockReturnValue('dream prompt');
    const runManualDream = vi.fn().mockResolvedValue({
      touchedTopics: [],
      createdEntries: 0,
      updatedEntries: 1,
      deletedEntries: 0,
      dedupedEntries: 0,
      splitEntries: 0,
      keywordBackfilled: 0,
      systemMessage: 'Managed auto-memory dream (agent): consolidated',
    });
    const context = createMockCommandContext({
      services: {
        config: {
          getProjectRoot: vi.fn().mockReturnValue(projectRoot),
          getMemoryRecallMode: vi.fn().mockReturnValue('structured'),
          getMemoryManager: vi.fn().mockReturnValue({
            buildConsolidationPrompt,
            runManualDream,
          }),
          getSessionId: vi.fn().mockReturnValue('session-1'),
        },
      },
    });

    const result = await dreamCommand.action?.(context, '');

    expect(runManualDream).toHaveBeenCalledWith(
      projectRoot,
      context.services.config,
      'session-1',
      undefined,
      undefined,
    );
    expect(buildConsolidationPrompt).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Managed auto-memory dream (agent): consolidated',
    });
  });

  // 【補足】ACP モードの検証: ACP 側は onComplete を扱わないため、writeDreamManualRun() は即座に呼ばれ、
  // 戻り値の submit_prompt には onComplete プロパティが含まれないことを確認する。
  it('calls writeDreamManualRun eagerly in ACP mode without onComplete', async () => {
    const projectRoot = path.join('tmp', 'dream-project');
    const buildConsolidationPrompt = vi.fn().mockReturnValue('dream prompt');
    const writeDreamManualRun = vi.fn();
    const context = createMockCommandContext({
      executionMode: 'acp',
      services: {
        config: {
          getProjectRoot: vi.fn().mockReturnValue(projectRoot),
          getMemoryManager: vi.fn().mockReturnValue({
            buildConsolidationPrompt,
            writeDreamManualRun,
          }),
          getSessionId: vi.fn().mockReturnValue('session-1'),
        },
      },
    });

    const result = await dreamCommand.action?.(context, '');
    expect(writeDreamManualRun).toHaveBeenCalledWith(
      projectRoot,
      'session-1',
      undefined,
      undefined,
    );
    expect(result).toEqual({ type: 'submit_prompt', content: 'dream prompt' });
    expect(result).not.toHaveProperty('onComplete');
  });

  // 【補足】ACP モードで記録の書き込みが失敗（reject）しても、その失敗は握りつぶされ、
  // コマンドは通常どおり submit_prompt を返すことを確認する（記録は付随処理なので本処理を止めない）。
  it('silently catches writeDreamManualRun errors in ACP mode', async () => {
    const projectRoot = path.join('tmp', 'dream-project');
    const buildConsolidationPrompt = vi.fn().mockReturnValue('dream prompt');
    const writeDreamManualRun = vi
      .fn()
      .mockRejectedValue(new Error('disk full'));
    const context = createMockCommandContext({
      executionMode: 'acp',
      services: {
        config: {
          getProjectRoot: vi.fn().mockReturnValue(projectRoot),
          getMemoryManager: vi.fn().mockReturnValue({
            buildConsolidationPrompt,
            writeDreamManualRun,
          }),
          getSessionId: vi.fn().mockReturnValue('session-1'),
        },
      },
    });

    const result = await dreamCommand.action?.(context, '');
    expect(result).toEqual({ type: 'submit_prompt', content: 'dream prompt' });
  });
});
