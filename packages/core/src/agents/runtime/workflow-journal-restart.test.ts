/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: src/agents/runtime/workflow-journal.ts の WorkflowJournal について、
// ジャーナル（ワークフローの各ステップの開始・結果を記録する JSONL ファイル。再開時の再生 = replay に使う）を
// 書き換える最中にプロセスが強制終了されても、ファイルが壊れないこと（原子性: atomicity）を検証する。
// retainReplayPrefix(keys) は、指定したキーの結果だけを残してジャーナルを書き直す処理で、
// 一時ファイルに書いてから rename で置き換える（rename は同一ファイルシステム内なら原子的に行われる）。
// 本体の利用元: src/agents/runtime/workflow-runner.ts、workflow-orchestrator.ts、src/agents/workflow-checkpoint.ts。
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkflowJournal } from './workflow-journal.js';

// 【補足】import.meta.url はこのテストファイル自身の URL（ESM の機能。CommonJS の __dirname に相当する情報源）。
// 子プロセスから本体の TypeScript ソースを直接 import するために、その file:// URL を作っている。
const sourceUrl = new URL('./workflow-journal.ts', import.meta.url).href;

describe('WorkflowJournal interrupted replacement', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-journal-restart-'));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it.each(['before', 'after'] as const)(
    // 【補足】it.each で stage = 'before'（rename の直前で停止）と 'after'（rename の直後で停止）の 2 通りを試す。手順:
    //   1. 4 件のレコードを持つジャーナルを用意する。
    //   2. 子プロセス（node --import tsx）で retainReplayPrefix(['a']) を実行する。fs.rename を差し替え、
    //      指定のタイミングで親へ IPC メッセージを送ったあと永遠に待機させる。
    //   3. 親はメッセージを受け取ったら SIGKILL で子を強制終了する（10 秒でタイムアウト）。
    //   4. ジャーナルを読み直し、'before' なら元の内容のまま、'after' なら key 'b' の結果だけが消えた新しい内容になっていて、
    //      どちらの場合も読み込みに成功する（中途半端な状態が無い）ことを確認する。
    // finally では、テストが途中で失敗しても子プロセスを確実に終了させ、プロセスを残さないようにしている。
    'loads a complete journal after the writer is killed %s rename',
    async (stage) => {
      const journalPath = path.join(dir, 'journal.jsonl');
      const records = [
        { type: 'launched', version: 1 },
        { type: 'result', key: 'a', agentId: '1', result: 'prefix' },
        { type: 'started', key: 'b', agentId: '2' },
        { type: 'result', key: 'b', agentId: '2', result: 'old suffix' },
      ];
      await fs.writeFile(
        journalPath,
        records.map((record) => JSON.stringify(record) + '\n').join(''),
      );
      // 【補足】子プロセスで実行する ES モジュールのソース（テンプレートリテラル）。値は JSON.stringify で埋め込み、
      // 引用符やバックスラッシュを含むパスでも正しい JS リテラルになるようにしている。
      // 'message' ハンドラーの登録は IPC チャネルを開いたままにするため【推測】。
      const script = `
        import { promises as fs } from 'node:fs';
        import { WorkflowJournal } from ${JSON.stringify(sourceUrl)};
        process.on('message', () => {});
        const rename = fs.rename.bind(fs);
        fs.rename = async (...args) => {
          if (${JSON.stringify(stage)} === 'after') await rename(...args);
          process.send(${JSON.stringify(stage)});
          await new Promise(() => {});
        };
        await new WorkflowJournal(${JSON.stringify(journalPath)}, ${JSON.stringify(dir)})
          .retainReplayPrefix(new Set(['a']));
      `;
      // 【補足】stdio の 4 番目に 'ipc' を指定すると、親子間で process.send / 'message' イベントによる通信ができる。
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', script],
        { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
      );
      let stderr = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      const exited = once(child, 'exit');
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          timeout = setTimeout(
            () => reject(new Error(`Writer did not reach ${stage}: ${stderr}`)),
            10_000,
          );
          child.once('error', reject);
          child.once('exit', (code, signal) => {
            reject(
              new Error(`Writer exited early (${code}/${signal}): ${stderr}`),
            );
          });
          child.once('message', (message) => {
            if (message === stage) resolve();
            else reject(new Error(`Unexpected writer message: ${message}`));
          });
        });
        clearTimeout(timeout);
        child.kill('SIGKILL');
        const [code, signal] = await exited;
        expect(code).toBeNull();
        expect(signal).toBe('SIGKILL');

        const loaded = await new WorkflowJournal(journalPath, dir).load();
        expect(loaded.kind).toBe('loaded');
        if (loaded.kind !== 'loaded')
          throw new Error('Journal was not readable');
        expect(loaded.replay.results.get('a')?.result).toBe('prefix');
        expect(loaded.replay.results.has('b')).toBe(stage === 'before');
        expect(loaded.replay.started.get('b')).toHaveLength(1);
        const retained = (await fs.readFile(journalPath, 'utf8'))
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        expect(retained).toEqual(
          stage === 'before'
            ? records
            : records.filter(
                (record) => record.type !== 'result' || record.key === 'a',
              ),
        );
      } finally {
        clearTimeout(timeout);
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await exited;
        }
      }
    },
  );
});
