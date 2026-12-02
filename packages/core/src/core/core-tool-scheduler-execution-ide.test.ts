/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { IdeClient } from '../ide/ide-client.js';
import type { ToolCallConfirmationDetails } from '../tools/tools.js';
import { CoreToolScheduler } from './coreToolScheduler.js';

// 【補足】このファイルの役割: ./coreToolScheduler.ts の private メソッド openIdeDiffIfEnabled() が
// 「実行環境（execution environment）の境界」を守ることを検証する。
// ツールがコンテナ等の隔離された実行環境（config.getExecutionEnvironment() が値を返す）で動く場合、
// 編集対象のパス（例: /etc/hosts）はワーカー側のファイルであり、ホスト側の IDE（VS Code 等）で
// 差分を開くと別のファイル（ホストの /etc/hosts）を表示・上書きしてしまう危険がある。
// そのためローカル実行のときだけ IDE の差分画面を開くべき、というのが検証の主旨。

describe('execution environment IDE boundary', () => {
  afterEach(() => vi.restoreAllMocks());

  // 【補足】it.each で contained=true（コンテナ実行）/ false（ローカル実行）の 2 通りを同じ本体で検証する。
  // IdeClient.getInstance をスパイし、差分表示が有効な偽の IDE クライアントを返すようにしている。
  // Config は必要なメソッドだけ持つ部分オブジェクトを `as unknown as Config` で型変換したもの
  // （TypeScript は構造的型付けだが、不足メソッドがあるため一度 unknown を経由させる）。
  // private メソッドは同様の型変換で呼び出している。
  // 期待値: コンテナ実行なら IDE クライアント取得すら行わない、ローカル実行なら openDiff がパスと新内容で呼ばれる。
  it.each([true, false])(
    'opens host IDE diffs only for local execution (container=%s)',
    async (contained) => {
      const openDiff = vi.fn().mockResolvedValue({ status: 'rejected' });
      vi.spyOn(IdeClient, 'getInstance').mockResolvedValue({
        isDiffingEnabled: () => true,
        openDiff,
      } as unknown as IdeClient);
      const scheduler = new CoreToolScheduler({
        config: {
          getToolRegistry: () => undefined,
          getIdeMode: () => true,
          getExecutionEnvironment: () => (contained ? {} : undefined),
        } as unknown as Config,
        onAllToolCallsComplete: vi.fn(),
        onToolCallsUpdate: vi.fn(),
        getPreferredEditor: () => 'vscode',
        onEditorClose: vi.fn(),
      });
      const details: ToolCallConfirmationDetails = {
        type: 'edit',
        title: 'Worker edit',
        fileName: 'hosts',
        filePath: '/etc/hosts',
        fileDiff: 'worker diff',
        originalContent: 'worker original',
        newContent: 'worker updated',
        onConfirm: vi.fn(),
      };
      await (
        scheduler as unknown as {
          openIdeDiffIfEnabled(
            details: ToolCallConfirmationDetails,
            callId: string,
            signal: AbortSignal,
          ): Promise<void>;
        }
      ).openIdeDiffIfEnabled(
        details,
        'worker-call',
        new AbortController().signal,
      );
      if (contained) {
        expect(IdeClient.getInstance).not.toHaveBeenCalled();
        expect(openDiff).not.toHaveBeenCalled();
      } else {
        expect(openDiff).toHaveBeenCalledWith('/etc/hosts', 'worker updated');
      }
    },
  );
});
