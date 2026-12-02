/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: テスト専用の子プロセス用スクリプト。
// packages/core/src/agents/workspace-agents/workspace-lock.test.ts が複数の子プロセスとして同時起動し、
// 各プロセスが updateWorkspaceAgents（store.ts）でワークスペースのエージェント名簿へ
// 並行に追記する。最終的に全件が残っていれば、プロセス間ロックが正しく機能していると検証できる。
// 設定は環境変数（AGENT_LOCK_*）で受け取り、追加した名前を JSON で標準出力に返す。
// 【補足】このファイルはトップレベル await（ESM モジュールでのみ使える、関数外での await）を使っている。

import { Storage } from '../../config/storage.js';
import { generateAgentId, updateWorkspaceAgents } from './store.js';

// 【補足】親テストプロセスから渡される設定。値が欠けている・count が 1 以上の整数でない場合は
// 即座に例外で終了し、テスト側でプロセス失敗として検出させる。

const runtimeDir = process.env['AGENT_LOCK_RUNTIME_DIR'];
const projectRoot = process.env['AGENT_LOCK_PROJECT_ROOT'];
const tag = process.env['AGENT_LOCK_TAG'];
const count = Number(process.env['AGENT_LOCK_COUNT']);
if (
  !runtimeDir ||
  !projectRoot ||
  !tag ||
  !Number.isInteger(count) ||
  count < 1
) {
  throw new Error('Invalid workspace lock worker environment.');
}

// 【補足】名簿ファイルの保存先（ランタイムディレクトリ）をテスト用一時ディレクトリへ切り替える。
Storage.setRuntimeBaseDir(runtimeDir);
const added: string[] = [];
for (let index = 0; index < count; index += 1) {
  const name = `${tag}-${index}`;
  // A read-modify-write of the whole roster: without the cross-process lock,
  // the other worker's append in between would be lost.
  //
  // 日本語
  // 名簿全体を読み、変更して保存します。プロセスをまたぐロックがなければ、
  // その間に別のワーカーが追加した項目が失われます。
  await updateWorkspaceAgents(projectRoot, (agents) => [
    ...agents,
    { id: generateAgentId(), name, createdAt: Date.now() },
  ]);
  added.push(name);
}
process.stdout.write(JSON.stringify(added));
