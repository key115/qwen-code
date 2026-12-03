/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: ManagedToolExecutor（managed-runtime-tool-executor.ts）が
// 拡張機能（extension）由来の Shell ツール呼び出しを扱うときの「結果不明（unknown）」の挙動を検証する。
// 拡張のシェルは runManagedExtensionShell（managed-extension-shell.ts）で実行され、プロセス停止を
// 証明できないと ManagedExtensionExecutionUnknownError を投げる。実行器はそれを受けて
// 呼び出しを 'unknown' 状態で保持し、同じ呼び出しを二度実行（replay）しないことが求められる。
// 二重実行されると、副作用のあるコマンド（ファイル書き込み等）が重複してしまうため重要な性質。
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import { ManagedExtensionExecutionUnknownError } from './managed-extension-error.js';
import {
  createManagedToolSet,
  ManagedToolExecutor,
  ManagedMcpToolUnknownError,
} from './managed-runtime-tool-executor.js';

// 【補足】検証内容: 拡張シェルの実行結果が証明できない（unknown）場合に、
// 1. execute() は ManagedMcpToolUnknownError で失敗する（成功・失敗のどちらにも確定させない）
// 2. status() は 'unknown' を返し、セッションは設定変更可能なアイドル状態とみなされない
// 3. 同じ reference（sessionId/promptId/callId/引数ダイジェスト）で再実行しても runShell は 1 回しか呼ばれない
// 【補足】モックの意図: runShell を常に ManagedExtensionExecutionUnknownError を投げる関数に差し替え、
// 「元のプロセスの停止が確認できない」状況を人工的に作っている。resolver はツールセットを返す関数で、
// ネイティブのツールセット（createManagedToolSet）の runShell だけを置き換えたものを返す。
it('retains an unproven extension Shell as unknown without settling or replaying the native invocation', async () => {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), 'extension-executor-'),
  );
  const runShell = vi.fn(async () => {
    throw new ManagedExtensionExecutionUnknownError(
      'Original owner stop is unknown.',
    );
  });
  const native = createManagedToolSet(directory, 'owner');
  const resolver = vi.fn(async () => ({ ...native, runShell }));
  const executor = new ManagedToolExecutor(resolver);
  // 【補足】managedExtension は「どの拡張のどのパッケージ版で動いているか」を示すピン情報。
  // これが付いていると、実行器は通常のシェルではなく拡張用シェル経路（runShell）を使う。
  const input = {
    command: 'printf test',
    managedExtension: {
      harnessSessionId: 'root',
      configRevision: 1,
      pin: {
        extensionId: 'one',
        packageRevision: 1,
        packageDigest: 'a'.repeat(64),
      },
    },
  };
  // 【補足】reference はツール呼び出しを一意に識別するキー。argsDigest は入力引数のハッシュで、
  // 同じ callId でも引数が違えば別呼び出しとして扱うための安全装置。
  const reference = {
    sessionId: 'owner',
    promptId: 'prompt',
    callId: 'original-step',
    argsDigest: managedToolDigest(input),
  };
  try {
    await expect(
      executor.execute(reference, 'run_shell_command', input),
    ).rejects.toBeInstanceOf(ManagedMcpToolUnknownError);
    expect(executor.status(reference)).toMatchObject({ state: 'unknown' });
    expect(executor.isSessionConfigurationIdle('owner')).toBe(false);
    expect(resolver).toHaveBeenCalledWith(reference, {
      toolName: 'run_shell_command',
      input,
    });
    // 【補足】2 回目の execute。既に unknown として保持されているので、ネイティブ呼び出しを再実行せず
    // 同じエラーを返すことを確認する（下の toHaveBeenCalledTimes(1) が「再実行なし」の証拠）。
    await expect(
      executor.execute(reference, 'run_shell_command', input),
    ).rejects.toBeInstanceOf(ManagedMcpToolUnknownError);
    expect(runShell).toHaveBeenCalledTimes(1);
  } finally {
    await executor.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});
