/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { executeSandbox } from './execute-sandbox.js';
import {
  sandboxAsset,
  type ExecutionSandboxPolicy,
} from './sandbox-execution.js';
import { getJsInterpreterCommand } from '../utils/runtime-info.js';
import {
  encodeSandboxWriteRequest,
  MAX_FILE_HEADER_BYTES,
  type SandboxWriteRequest,
} from './file-worker-protocol.js';

// 【補足】このファイルの役割: サンドボックス内でファイル書き込みを行う「ファイルワーカー」を起動するクライアント側。
// Edit/WriteFile ツールの書き込みもシェルコマンドと同じサンドボックス制約（書き込み可能範囲など）を受けさせるため、
// 本体プロセスで直接書かず、executeSandbox() で node file-worker.js をサンドボックス内に起動し、stdin で要求を渡す。
// 呼び出し元: packages/core/src/sandbox/runtime-file.ts の writeRuntimeFile()。
// 通信プロトコル: 要求は file-worker-protocol.ts の形式（JSON ヘッダー行 + 本文バイト列）、
// 応答は stdout に 1 行の JSON（{ ok: true } または { ok: false, error, code }）。

// 【補足】ファイルを 1 つサンドボックス経由で書き込む。成功なら resolve、失敗なら（可能なら errno の code 付きで）reject。
// 手順:
// 1. read-only ポリシーなら起動せずに EROFS エラー。
// 2. 要求をエンコードし、Node でワーカースクリプトをサンドボックス実行（cwd はワークスペース、環境変数は最小限）。
// 3. stdout を応答、stderr を診断情報として収集（どちらも末尾 MAX_FILE_HEADER_BYTES 分だけ保持してメモリ肥大を防ぐ）。
// 4. サンドボックスの終了状態が confirmed でない・エラー・中断なら失敗。
// 5. 応答 JSON を解析し、ok なら成功、ok:false ならワーカーのエラーメッセージと code を復元して投げる。
export async function writeSandboxFile(
  policy: ExecutionSandboxPolicy,
  request: SandboxWriteRequest,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  if (policy.filesystem === 'read-only') {
    throw Object.assign(
      new Error('File writes are disabled by the read-only sandbox policy.'),
      { code: 'EROFS' },
    );
  }
  const stdin = encodeSandboxWriteRequest(request);
  let reply = '';
  let diagnostics = '';
  const appendBounded = (current: string, chunk: string) =>
    (current + chunk).slice(-MAX_FILE_HEADER_BYTES);
  const handle = await executeSandbox(
    policy,
    {
      executable: getJsInterpreterCommand(import.meta.url).command,
      args: [sandboxAsset('file-worker')],
      cwd: policy.workspace,
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
      stdin,
    },
    (event) => {
      if (event.type !== 'data' || typeof event.chunk !== 'string') return;
      if (event.stream === 'stdout') reply = appendBounded(reply, event.chunk);
      else if (event.stream === 'stderr')
        diagnostics = appendBounded(diagnostics, event.chunk);
    },
    signal,
    false,
    {},
    { streamStdout: true },
  );
  const result = await handle.result;
  if (
    result.sandboxStatus.state !== 'confirmed' ||
    result.error ||
    result.aborted
  ) {
    const detail = [result.error?.message, diagnostics || result.output]
      .filter(Boolean)
      .join('\n');
    throw new Error(
      `Sandbox file write failed (${result.sandboxStatus.state}): ${detail}`,
    );
  }
  let parsedReply: Record<string, unknown> | undefined;
  try {
    parsedReply = JSON.parse(reply.trim()) as Record<string, unknown>;
  } catch {
    if (result.sandboxStatus.exitCode === 0)
      throw new Error('Invalid sandbox file worker reply.');
    throw new Error(
      `Sandbox file worker exited ${result.sandboxStatus.exitCode}: ${diagnostics || result.output || reply || 'invalid reply'}`,
    );
  }
  if (result.sandboxStatus.exitCode === 0 && parsedReply['ok'] === true) return;
  if (parsedReply['ok'] === false && typeof parsedReply['error'] === 'string') {
    throw Object.assign(new Error(parsedReply['error']), {
      ...(typeof parsedReply['code'] === 'string'
        ? { code: parsedReply['code'] }
        : {}),
    });
  }
  throw new Error('Invalid sandbox file worker reply.');
}
