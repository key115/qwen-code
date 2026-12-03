/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  coreEvents,
  type Config,
  type TranscriptWriterHandle,
} from '@qwen-code/core';
import { registerTranscriptRuntimeConfigRecorder } from './runtimeConfigTranscript.js';
import { testProviderModel } from '../../../core/src/test-utils/model-resolution.js';

// 【補足】このファイルの役割: registerTranscriptRuntimeConfigRecorder()（./runtimeConfigTranscript.ts）の単体テスト。
// この関数はモデル変更・推論強度変更・コンテキストウィンドウ変更のイベント（coreEvents）を購読し、
// 変更のたびに現在の実行時設定をトランスクリプトへ記録する。記録した値はセッション再開時に
// resumeModel.ts で読み戻される。ここでは sessionId 指定の有無によるイベントの絞り込みと、
// 購読解除後に記録されないことを検証する。

// 【補足】記録処理が参照する Config のメソッドだけを持つフェイク。
// 現在のモデルは 'gmodel'、そのモデル別設定は推論強度 low・コンテキスト 200,000 トークン。

function createConfig(): Config {
  return {
    getModel: () => 'gmodel',
    getModelRequestIdentity: () => 'test-account',
    getSessionId: () => 'session-a',
    getModelProviderManager: () => ({
      getModel: async () => testProviderModel('gmodel'),
      getModelConfig: () => ({
        reasoning: { effort: 'low' },
        context: { contextWindow: 200_000 },
      }),
    }),
  } as unknown as Config;
}

// 【補足】トランスクリプトへの書き込み口（TranscriptWriterHandle）のフェイク。
// recordRuntimeConfig をスパイにして、何回・どんな値で記録されたかを検証する。
function createWriter() {
  const recordRuntimeConfig = vi.fn(async () => {});
  const writer = {
    recordRuntimeConfig,
    getSessionId: () => 'session-a',
  } as unknown as TranscriptWriterHandle;
  return { writer, recordRuntimeConfig };
}

describe('registerTranscriptRuntimeConfigRecorder', () => {
  // 【補足】テスト名の意味:「セッションを指定した場合は、そのセッションの実行時設定の変更だけを記録する」。
  // 複数セッションを扱うホスト（thread-manager）で、他セッションの変更を誤って記録しないための検証。
  // 1. session-b のイベントは無視される。 2. session-a の 3 種のイベントでそれぞれ記録される。
  // 3. 最後の記録内容が現在の設定のスナップショットである。 4. unsubscribe() 後は記録されない。
  // 記録は非同期（fire-and-forget）なので vi.waitFor() で呼び出し回数が揃うまで待つ。
  it('指定会话时只记录本会话的运行配置变更', async () => {
    const { writer, recordRuntimeConfig } = createWriter();
    const unsubscribe = registerTranscriptRuntimeConfigRecorder(
      createConfig(),
      () => writer,
      { sessionId: 'session-a' },
    );

    coreEvents.emitModelChanged('session-b', 'other-model');
    expect(recordRuntimeConfig).not.toHaveBeenCalled();

    coreEvents.emitModelChanged('session-a', 'gmodel');
    coreEvents.emitReasoningEffortChanged('session-a', 'low', 'gmodel');
    coreEvents.emitContextWindowChanged('session-a', 200_000, 'gmodel');
    await vi.waitFor(() =>
      expect(recordRuntimeConfig).toHaveBeenCalledTimes(3),
    );
    expect(recordRuntimeConfig).toHaveBeenLastCalledWith({
      model: 'gmodel',
      reasoningEffort: 'low',
      contextWindow: 200_000,
      generation: { reasoning: { effort: 'low' } },
    });

    unsubscribe();
    coreEvents.emitModelChanged('session-a', 'gmodel');
    expect(recordRuntimeConfig).toHaveBeenCalledTimes(3);
  });

  // 【補足】テスト名の意味:「セッションを指定しない場合は任意のセッションの変更を記録する（単一セッションのホスト向けの従来動作）」。
  it('不指定会话时记录任意会话的变更（单会话宿主沿用）', async () => {
    const { writer, recordRuntimeConfig } = createWriter();
    const unsubscribe = registerTranscriptRuntimeConfigRecorder(
      createConfig(),
      () => writer,
    );

    coreEvents.emitModelChanged('session-c', 'gmodel');
    await vi.waitFor(() =>
      expect(recordRuntimeConfig).toHaveBeenCalledTimes(1),
    );
    expect(recordRuntimeConfig).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'gmodel' }),
    );

    unsubscribe();
  });
});
