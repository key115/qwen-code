/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import {
  encodeTextFileContentAsync,
  type CoreWriteTextFileRequest,
} from '../services/fileSystemService.js';
import {
  getSandboxFileVersion,
  type SandboxFileVersion,
} from './file-version.js';
import { writeSandboxFile } from './file-worker-client.js';
import { assertShellSandboxCwd } from './runtime-shell-policy.js';

// 【補足】このファイルの役割: Edit / WriteFile ツールのファイル書き込みを、サンドボックス設定の有無で振り分ける。
// - サンドボックス無効: 通常の FileSystemService.writeTextFile() で直接書く。
// - サンドボックス有効: file-worker-client.ts の writeSandboxFile() でサンドボックス内のワーカーに書かせる。
// 呼び出し元: packages/core/src/tools/edit.ts、packages/core/src/tools/write-file.ts。

// 【補足】サンドボックス有効時だけ、書き込み前に比較するためのファイルバージョンを記録して返す。
// 戻り値: undefined = サンドボックス無効（比較不要）、null = ファイルが存在しない、それ以外 = バージョン。
// `config.getShellExecutionSandbox?.()` はメソッド自体が無い場合（テスト用モック等）にも安全に呼ぶためのオプショナル呼び出し。
export function captureRuntimeFileVersion(
  config: Config,
  filePath: string,
): SandboxFileVersion | null | undefined {
  if (!config.getShellExecutionSandbox?.()) return undefined;
  return getSandboxFileVersion(filePath);
}

// 【補足】テキストファイルを書き込む。サンドボックス有効時は:
// 1. expected（captureRuntimeFileVersion で記録したバージョン）が必須。無ければ例外。
// 2. 作業ディレクトリ（targetDir）がサンドボックスのワークスペース内にあることを確認。
// 3. 元ファイルの文字コード（_meta に保持された情報。非 UTF-8 なら iconv-lite）を考慮して内容をバイト列にエンコード
//    （fileSystemService.ts の encodeTextFileContentAsync）。
// 4. ワーカーに書き込みを依頼（バージョン不一致なら ESTALE で失敗）。
export async function writeRuntimeFile(
  config: Config,
  params: CoreWriteTextFileRequest,
  expected: SandboxFileVersion | null | undefined,
  signal: AbortSignal,
): Promise<void> {
  const policy = config.getShellExecutionSandbox?.();
  if (!policy) {
    await config.getFileSystemService().writeTextFile(params);
    return;
  }
  signal.throwIfAborted();
  if (expected === undefined) throw new Error('Missing sandbox file version.');
  assertShellSandboxCwd(policy, config.getTargetDir());
  const content = await encodeTextFileContentAsync(
    params.path,
    params.content,
    params._meta,
  );
  await writeSandboxFile(
    policy,
    {
      operation: 'write',
      destination: params.path,
      content,
      expected,
    },
    signal,
  );
}
