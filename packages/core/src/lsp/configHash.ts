/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { LspServerConfig } from './types.js';
import { sortJsonValue } from './sort-json-value.js';

// 【補足】このファイルの役割: LSP サーバー設定（LspServerConfig）から安定したハッシュ値を計算する。
// 呼び出し元: packages/core/src/lsp/lsp-server-manager.ts。設定の再読み込み時に、サーバーごとの
// ハッシュを前回と比較し、設定が変わったサーバーだけを再起動・入れ替えするために使う。

// 【補足】処理の流れ:
//   1. 設定の全フィールドを明示的に列挙したオブジェクトを作る
//   2. sortJsonValue でキー順を正規化（キーの並び順が違うだけで別ハッシュにならないように）
//   3. JSON 文字列化して SHA-256 の 16 進文字列を返す
// `satisfies Record<keyof LspServerConfig, unknown>` は、LspServerConfig の全キーが漏れなく
// 列挙されていることをコンパイル時に検査する（型を変えずに検査だけ行う TypeScript 4.9+ の構文）。
// LspServerConfig にフィールドが追加されたのにここへの追加を忘れると、コンパイルエラーになる。
export function lspServerConfigHash(config: LspServerConfig): string {
  const hashInput = {
    source: config.source,
    extensionArtifactRevision: config.extensionArtifactRevision,
    name: config.name,
    languages: config.languages,
    transport: config.transport,
    command: config.command,
    args: config.args,
    env: config.env,
    initializationOptions: config.initializationOptions,
    settings: config.settings,
    extensionToLanguage: config.extensionToLanguage,
    workspaceFolder: config.workspaceFolder,
    rootUri: config.rootUri,
    startupTimeout: config.startupTimeout,
    shutdownTimeout: config.shutdownTimeout,
    restartOnCrash: config.restartOnCrash,
    maxRestarts: config.maxRestarts,
    trustRequired: config.trustRequired,
    socket: config.socket,
  } satisfies Record<keyof LspServerConfig, unknown>;
  const stableConfig = sortJsonValue(hashInput);
  return createHash('sha256')
    .update(JSON.stringify(stableConfig))
    .digest('hex');
}
