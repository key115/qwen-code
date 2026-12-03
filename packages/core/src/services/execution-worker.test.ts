/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: execution-worker.ts（実行ワーカープロセス本体）の単体テスト。
// 実行ワーカーは、コンテナ等の隔離環境の中で動き、ホスト（container-execution-environment.ts）から
// stdin に 1 行 1 JSON で届くツール実行要求を処理して stdout に 1 行 1 JSON で返す。
// 前半のテストは createExecutionWorkerEnvironment() で作った実物の環境で実際のツール
// （write_file / glob / shell / read_file）を動かし、ホストから渡した設定がワーカー側で正しく反映されるかを検証する。
// 最後のテストは runExecutionWorker() の通信プロトコル（並行要求、途中経過の送信、id 指定の取り消し、
// 入力終了時の後始末）を、モックの環境と PassThrough ストリームで検証する。
import { PassThrough } from 'node:stream';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type {
  ExecutionEnvironment,
  ExecutionWorkerMessage,
  ExecutionWorkerReply,
  ExecutionWorkerOptions,
} from './execution-environment.js';
import {
  createExecutionWorkerEnvironment,
  runExecutionWorker,
} from './execution-worker.js';
import { ToolNames } from '../tools/tool-names.js';

/** Prepares one tool call and executes it under the same signal. （1 つのツール呼び出しを準備（prepare）し、同じ中断シグナルで実行（execute）するヘルパー） */
async function run(
  environment: ExecutionEnvironment,
  id: string,
  toolName: string,
  params: Record<string, unknown>,
) {
  const signal = new AbortController().signal;
  await environment.prepare({ id, toolName, params }, signal);
  return environment.execute(id, signal);
}

// 【補足】it.each の各テストは「ホスト側の設定がワーカー内でも同じ意味で効くこと」を確認する。
// ワーカーは別プロセスで最小構成の Config を組み立て直すため、設定の受け渡し漏れが起きやすい。
describe('execution worker protocol', () => {
  // 【補足】ワーカーではアーティファクト登録（record_as_artifact）を主張しないこと。旧来の有効化用
  // 環境変数 QWEN_CODE_ENABLE_ARTIFACT が設定されていても、結果に「アーティファクトとして記録した」と
  // 書かず artifacts も返さない（ワーカー側には登録先が無いため、LLM に誤った報告をしないように）。
  // また、ワーカーが process.env を書き換えて副作用を残さないことも確認する。vi.stubEnv で環境変数を一時的に差し替えている。
  it.each([undefined, '1'])(
    'does not claim artifact registration with legacy enable override %s',
    async (enableOverride) => {
      vi.stubEnv('QWEN_CODE_ENABLE_ARTIFACT', enableOverride);
      vi.stubEnv('QWEN_CODE_DISABLE_ARTIFACT', undefined);
      const workspace = await mkdtemp(join(tmpdir(), 'execution-artifact-'));
      const environment = createExecutionWorkerEnvironment({
        workspace,
        sessionId: 'artifact-test',
        truncateToolOutputLines: 100,
        fileReadCacheDisabled: false,
      });
      const file = join(workspace, 'report.html');
      const content = '<h1>Report</h1>';
      try {
        const result = await run(environment, 'write', ToolNames.WRITE_FILE, {
          file_path: file,
          content,
          record_as_artifact: true,
        });
        expect(result.error).toBeUndefined();
        expect(result.llmContent).toContain('Successfully created');
        expect(result.llmContent).not.toContain(
          'automatically recorded as a workspace artifact',
        );
        expect(result.artifacts).toBeUndefined();
        expect(await readFile(file, 'utf8')).toBe(content);
        expect(process.env['QWEN_CODE_ENABLE_ARTIFACT']).toBe(enableOverride);
        expect(process.env['QWEN_CODE_DISABLE_ARTIFACT']).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
        await environment.dispose();
        await rm(workspace, { recursive: true, force: true });
      }
    },
  );

  // 【補足】ホストから渡したファイルフィルタ設定（customIgnoreFiles）と既定のファイルエンコーディング
  // （utf-8-bom）がワーカー内のツールに反映されること。glob で hidden.txt が除外され、
  // 新規ファイルの先頭に BOM（EF BB BF）が付くことで確認する。
  it('preserves custom ignore rules and the encoding of newly written files', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'execution-config-'));
    const environment = createExecutionWorkerEnvironment({
      workspace,
      sessionId: 'config-test',
      truncateToolOutputLines: 100,
      fileReadCacheDisabled: false,
      fileFiltering: {
        respectGitIgnore: true,
        respectQwenIgnore: true,
        customIgnoreFiles: ['.customignore'],
      },
      defaultFileEncoding: 'utf-8-bom',
    });
    try {
      await writeFile(join(workspace, '.customignore'), 'hidden.txt\n');
      await writeFile(join(workspace, 'hidden.txt'), 'hidden');
      await writeFile(join(workspace, 'visible.txt'), 'visible');
      const glob = await run(environment, 'glob', ToolNames.GLOB, {
        pattern: '*.txt',
        path: workspace,
      });
      expect(glob.error).toBeUndefined();
      expect(glob.llmContent).toContain('visible.txt');
      expect(glob.llmContent).not.toContain('hidden.txt');
      const file = join(workspace, 'new.txt');
      const write = await run(environment, 'write', ToolNames.WRITE_FILE, {
        file_path: file,
        content: 'new content',
      });
      expect(write.error).toBeUndefined();
      expect((await readFile(file)).subarray(0, 3).toString('hex')).toBe(
        'efbbbf',
      );
    } finally {
      await environment.dispose();
      await rm(workspace, { recursive: true, force: true });
    }
  });

  // 【補足】シェル出力の切り詰め閾値の 3 パターン:
  //   - undefined: 既定の閾値が効き、35,000 文字の出力はファイルに退避（persistedOutputFiles）される
  //   - 0: 切り詰め無効なので全文が llmContent に入る
  //   - 40000: 明示的な閾値を超えないので全文が入る
  // JSON.parse(JSON.stringify(...)) で一度シリアライズするのは、プロセス間で JSON として渡される実際の
  // 経路を模すため（undefined のプロパティは JSON 化で消える）。
  it.each([undefined, 0, 40000])(
    'preserves default, disabled and explicit shell truncation (threshold=%s)',
    async (threshold) => {
      const workspace = await mkdtemp(join(tmpdir(), 'execution-truncation-'));
      const options: ExecutionWorkerOptions = {
        workspace,
        outputDirectory: workspace,
        sessionId: 'truncation-test',
        truncateToolOutputLines: 0,
        truncateToolOutputThreshold: threshold,
        fileReadCacheDisabled: false,
      };
      const environment = createExecutionWorkerEnvironment(
        JSON.parse(JSON.stringify(options)),
      );
      try {
        const result = await run(environment, 'output', ToolNames.SHELL, {
          command: `node -e "process.stdout.write('x'.repeat(35000))"`,
          is_background: false,
        });
        expect(result.error).toBeUndefined();
        if (threshold === undefined) {
          expect(result.persistedOutputFiles).toHaveLength(1);
          expect(
            await readFile(result.persistedOutputFiles![0], 'utf8'),
          ).toContain('x'.repeat(35000));
        } else {
          expect(result.llmContent).toContain('x'.repeat(35000));
          expect(result.persistedOutputFiles ?? []).toHaveLength(0);
        }
      } finally {
        await environment.dispose();
        await rm(workspace, { recursive: true, force: true });
      }
    },
  );

  // 【補足】インストール用ワーカー（別セッション）が出力ディレクトリへ退避したログファイルを、
  // そのワーカーが終了（dispose）した後でも、主ワーカーの read_file で読めること。
  // 退避ファイルがワーカー終了時に消されたり、主ワーカーから読めない場所に置かれたりしないことの確認。
  it('keeps installation output readable by the primary worker after installation exits', async () => {
    const root = await mkdtemp(join(tmpdir(), 'execution-output-'));
    const workspace = join(root, 'workspace');
    const outputDirectory = join(root, 'output');
    await mkdir(workspace);
    await mkdir(outputDirectory);
    const options = {
      workspace,
      outputDirectory,
      sessionId: 'output-test',
      truncateToolOutputLines: 100,
      truncateToolOutputThreshold: 1000,
      fileReadCacheDisabled: false,
    };
    const primary = createExecutionWorkerEnvironment(options);
    const install = createExecutionWorkerEnvironment({
      ...options,
      sessionId: 'install-test',
    });
    try {
      const result = await run(install, 'install-log', ToolNames.SHELL, {
        command: `node -e "process.stdout.write('log-entry\\n'.repeat(6000))"`,
        is_background: false,
      });
      const outputFile = result.persistedOutputFiles?.[0];
      expect(outputFile).toBeDefined();
      expect(outputFile).toMatch(outputDirectory);
      await install.dispose();
      expect(await readFile(outputFile!, 'utf8')).toContain(
        'log-entry\n'.repeat(6000),
      );
      const read = await run(primary, 'read-log', ToolNames.READ_FILE, {
        file_path: outputFile,
      });
      expect(read.error).toBeUndefined();
      expect(read.llmContent).toContain('log-entry');
    } finally {
      await primary.dispose();
      await install.dispose();
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  // 【補足】runExecutionWorker のプロトコル検証。ExecutionEnvironment はすべて vi.fn() のモックで、
  // execute だけが id に応じて振る舞いを変える（long: abort されるまで待つ / short: 成功 / bad: 例外）。
  // 手順:
  //   1. 3 つの要求 a/b/c を同時に送る（応答を待たずに並行処理されることの確認）
  //   2. a の途中経過（update）を受け取ったら `{ cancel: 'a' }` を送り、a だけが取り消されることを確認
  //   3. b は成功結果、c はエラー文字列として返ること（要求同士が干渉しない）
  //   4. input.end() で入力を閉じると runExecutionWorker が終わり、dispose が 1 回呼ばれること
  it('keeps requests isolated, streams output, cancels by request ID, and disposes on EOF', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const environment: ExecutionEnvironment = {
      prepare: vi.fn(),
      permission: vi.fn(),
      confirmation: vi.fn(),
      confirm: vi.fn(),
      modificationContent: vi.fn(),
      release: vi.fn(),
      invalidateReadCache: vi.fn(),
      dispose: vi.fn().mockResolvedValue(undefined),
      execute: vi.fn(async (id, signal, update) => {
        update?.(`started:${id}`);
        if (id === 'long') {
          await new Promise<void>((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => reject(new Error('cancelled long')),
              { once: true },
            );
          });
        }
        if (id === 'bad') throw new Error('tool failed');
        return { llmContent: `done:${id}`, returnDisplay: `done:${id}` };
      }),
    };
    // 【補足】waiting は要求 id → 応答待ちの resolve 関数。output に届いた行を JSON として解析し、
    // update を含む行は途中経過として集め、それ以外は最終応答として対応する Promise を解決する。
    const waiting = new Map<string, (reply: ExecutionWorkerReply) => void>();
    const updates: ExecutionWorkerReply[] = [];
    let buffered = '';
    output.on('data', (chunk: Buffer) => {
      buffered += chunk.toString();
      let newline: number;
      while ((newline = buffered.indexOf('\n')) !== -1) {
        const reply: ExecutionWorkerReply = JSON.parse(
          buffered.slice(0, newline),
        );
        buffered = buffered.slice(newline + 1);
        if ('update' in reply) {
          updates.push(reply);
          if (reply.id === 'a')
            input.write(`${JSON.stringify({ cancel: 'a' })}\n`);
        } else {
          waiting.get(reply.id)?.(reply);
        }
      }
    });
    const running = runExecutionWorker(environment, input, output);
    const send = (message: Extract<ExecutionWorkerMessage, { id: string }>) =>
      new Promise<ExecutionWorkerReply>((resolve) => {
        waiting.set(message.id, resolve);
        input.write(`${JSON.stringify(message)}\n`);
      });
    const [cancelled, success, failure] = await Promise.all([
      send({ id: 'a', request: { method: 'execute', invocationId: 'long' } }),
      send({ id: 'b', request: { method: 'execute', invocationId: 'short' } }),
      send({ id: 'c', request: { method: 'execute', invocationId: 'bad' } }),
    ]);
    expect(cancelled).toEqual({ id: 'a', error: 'cancelled long' });
    expect(success).toEqual({
      id: 'b',
      result: { llmContent: 'done:short', returnDisplay: 'done:short' },
    });
    expect(failure).toEqual({ id: 'c', error: 'tool failed' });
    expect(updates).toContainEqual({ id: 'a', update: 'started:long' });
    expect(updates).toContainEqual({ id: 'b', update: 'started:short' });
    input.end();
    await running;
    expect(environment.dispose).toHaveBeenCalledOnce();
  });
});
