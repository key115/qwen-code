/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークスペースのエージェント名簿 (store.ts の updateWorkspaceAgents) が使う
// プロセス間ロックの結合テスト。2 つの子プロセスを同時に起動し、それぞれが名簿へ 8 件ずつ
// 読み取り→変更→書き込み (read-modify-write) で追記する。ロックが無ければ、一方の書き込みが
// もう一方の更新を上書きして消してしまう（更新の喪失, lost update）。全 16 件が残ることで排他を確認する。
// 子プロセスの実体は同じディレクトリの workspace-lock-worker.ts。
// 同一プロセス内の非同期ロックだけでは検証できないため、あえて実プロセスを起動している。
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Storage } from '../../config/storage.js';
import { readWorkspaceAgents } from './store.js';

// 【補足】名簿を識別するためのプロジェクトルート（実在のディレクトリでなくてよい）。
const PROJECT_ROOT = '/agent-workspace-lock-test';

// 【補足】ワーカースクリプトを子プロセスとして起動し、追加した名前の配列（標準出力の JSON）を返すヘルパー。
// - `new URL('./x.ts', import.meta.url)` は ESM で「このファイルからの相対パス」を得る定番の書き方
//   （CommonJS の __dirname に相当するものが ESM には無いため）。
// - `process.execPath` は現在の node 実行ファイル。`--import tsx` で TypeScript を直接実行させる。
// - 設定は環境変数 AGENT_LOCK_* で渡す。終了コードが 0 以外なら stderr を含めて reject する。
// コールバック形式のイベント (data / error / close) を Promise に包んで await できるようにしている。
function runWorker(
  runtimeDir: string,
  tag: string,
  count: number,
): Promise<string[]> {
  const worker = fileURLToPath(
    new URL('./workspace-lock-worker.ts', import.meta.url),
  );
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', worker], {
      env: {
        ...process.env,
        AGENT_LOCK_RUNTIME_DIR: runtimeDir,
        AGENT_LOCK_PROJECT_ROOT: PROJECT_ROOT,
        AGENT_LOCK_TAG: tag,
        AGENT_LOCK_COUNT: String(count),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`workspace lock worker exited ${code}: ${stderr}`));
        return;
      }
      resolve(JSON.parse(stdout) as string[]);
    });
  });
}

describe('agent workspace lock', () => {
  let runtimeDir: string;

  // 【補足】テストごとに一時ディレクトリを作る。子プロセスにはこのパスを環境変数で渡す。
  beforeEach(async () => {
    runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-lock-test-'));
  });

  afterEach(async () => {
    await fs.rm(runtimeDir, { recursive: true, force: true });
  });

  // 【補足】検証内容: 2 プロセス (a, b) を Promise.all で同時に走らせ、各プロセスが 8 件追加を報告し、
  // 最終的な名簿の名前集合が両者の報告の和集合と一致すること（1 件も失われていない）。
  // 読み取り時だけ Storage の基準ディレクトリを切り替え、finally で必ず元に戻している。
  it('loses no roster update when two processes write at once', async () => {
    const count = 8;
    const [first, second] = await Promise.all([
      runWorker(runtimeDir, 'a', count),
      runWorker(runtimeDir, 'b', count),
    ]);

    expect(first).toHaveLength(count);
    expect(second).toHaveLength(count);
    Storage.setRuntimeBaseDir(runtimeDir);
    try {
      const names = (await readWorkspaceAgents(PROJECT_ROOT)).map(
        (agent) => agent.name,
      );
      expect(names.sort()).toEqual([...first, ...second].sort());
    } finally {
      Storage.setRuntimeBaseDir(null);
    }
  });
});
