/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, spawnSync } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { HookRunner } from './hookRunner.js';
import { HookEventName, HooksConfigSource, HookType } from './types.js';
import type { HookInput } from './types.js';

// 【補足】このファイルの役割: hookRunner.ts の HookRunner.executeHook() でコマンドフックを実際のプロセスとして実行し、
// プロセスツリーの扱いを検証する結合テスト（Windows ではスキップ）。主な検証内容:
// - $CLAUDE_PROJECT_DIR / $QWEN_PROJECT_DIR が空白を含むプロジェクトパスでも正しく展開されること。
// - コマンドフックの小さい timeout 値（1000 未満）は秒として解釈されること。
// - 中断（AbortSignal）時や親プロセス（CLI 本体）の終了時に、SIGTERM を無視する子孫まで含めてプロセスツリーを確実に終了させること。
// - MessageDisplay / StopFailure / SessionDelete の「生き残りフック（surviving hook）」は、親が終了しても
//   detached なスーパーバイザー配下で最後まで実行され、出力を書き終えられること。タイムアウト・中断・入力の受け渡しも正しく行われること。
// fixture（テスト用スクリプト）を一時ディレクトリに書き出し、PID をファイル経由で受け取ってプロセスの生死を外から確認する。

// The tests here spawn real processes — `node --import=tsx/esm` where the
// fixture imports HookRunner's TypeScript source, plain node over `node:`
// builtins otherwise — and then wait on a wall-clock deadline. Process
// startup is not something a smarter wait can speed up, so on a shared
// runner these deadlines are a coin flip rather than a signal: size them for
// the busiest host, not the median one. The budgets below are sized for the
// tsx path, which pays seconds of loader startup the plain-node fixtures do
// not, so they are generous rather than tight for those.
// A genuine hang still fails, just later. The per-test timeouts below are
// widened to match; they stay numeric literals so the call shape, and the
// diff, stay unchanged.
//
// 日本語
// ここのテストは実際のプロセスを起動する（fixture が HookRunner の TypeScript ソースを import する場合は `node --import=tsx/esm`、
// それ以外は `node:` 組み込みモジュールだけを使う素の node）。そして実時間の期限で待つ。プロセスの起動は待ち方を工夫しても速くならないので、
// 共有ランナーではこれらの期限は信号ではなく運任せになる: 中央値のホストではなく、最も混んだホストに合わせて決めること。
// 下の予算は tsx 経由の起動（素の node の fixture には無い、数秒のローダー起動時間がかかる）に合わせてあるので、
// 素の node の場合にはきつめではなく余裕がある。本当にハングした場合も、遅くはなるが失敗はする。テストごとのタイムアウトも
// それに合わせて広げてある。呼び出しの形と差分が変わらないよう、それらは数値リテラルのままにしている。
// 【補足】PROCESS_STARTUP_TIMEOUT_MS: fixture の起動待ち、PROCESS_REAP_TIMEOUT_MS: プロセスが消えるまでの待ち、
// HOOK_GROUP_TIMEOUT_MS: フックに設定するタイムアウト（5000 は 1000 以上なので旧来のミリ秒として解釈され 5 秒になる）。
const PROCESS_STARTUP_TIMEOUT_MS = 30_000;
const PROCESS_REAP_TIMEOUT_MS = 15_000;
const HOOK_GROUP_TIMEOUT_MS = 5000;

// 【補足】条件が真になるまで 25ms 間隔でポーリングし、timeoutMs を過ぎたら例外を投げるヘルパー。
const waitFor = async (
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) {
      throw new Error(`Condition not met within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

// 【補足】fixture が書き出した PID ファイルを読む。まだ無い・不正な値なら undefined。
const readPid = async (path: string): Promise<number | undefined> => {
  try {
    const pid = Number.parseInt(await readFile(path, 'utf8'), 10);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
};

// 【補足】プロセスが生きているかを判定する。手順:
// 1. kill(pid, 0) が ESRCH（存在しない）なら false。権限エラー等なら安全側で true。
// 2. 存在する場合は ps で状態を確認し、'Z'（ゾンビ＝終了済みで親の回収待ち）なら「もう動いていない」とみなす。
// ps が使えない・異常終了なら安全側で true、status 1（該当プロセス無し）なら false。
const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
      return false;
    }
    return true;
  }

  const ps = process.platform === 'linux' ? '/usr/bin/ps' : '/bin/ps';
  let result: ReturnType<typeof spawnSync>;
  try {
    result = spawnSync(ps, ['-o', 'stat=', '-p', pid.toString()], {
      encoding: 'utf8',
    });
  } catch {
    return true;
  }
  if (result.error || typeof result.stdout !== 'string') {
    return true;
  }
  if (result.status === 1) {
    return false;
  }
  if (result.status !== 0) {
    return true;
  }
  return !result.stdout.trim().startsWith('Z');
};

// 【補足】フックのコマンドで "$CLAUDE_PROJECT_DIR/..." / "$QWEN_PROJECT_DIR/..." と書いた場合に、
// 空白を含むプロジェクトパスでも 1 つの引数として正しく展開されてスクリプトが実行されることを確認する（Claude Code 互換の変数名も対象）。
describe.skipIf(process.platform === 'win32')(
  'HookRunner project directory variables',
  () => {
    it.each(['CLAUDE_PROJECT_DIR', 'QWEN_PROJECT_DIR'])(
      'runs a double-quoted "$%s/..." script in a project path with a space',
      async (variable) => {
        const projectDir = await mkdtemp(join(tmpdir(), 'qwen hook project-'));
        try {
          const hooksDir = join(projectDir, '.qwen', 'hooks');
          await mkdir(hooksDir, { recursive: true });
          const scriptPath = join(hooksDir, 'check.sh');
          await writeFile(scriptPath, '#!/bin/sh\necho project-dir-hook-ran\n');
          await chmod(scriptPath, 0o755);

          const result = await new HookRunner().executeHook(
            {
              type: HookType.Command,
              command: `"$${variable}/.qwen/hooks/check.sh"`,
              source: HooksConfigSource.Project,
            },
            HookEventName.PreToolUse,
            {
              session_id: 'project-dir-test',
              transcript_path: join(projectDir, 'transcript.jsonl'),
              cwd: projectDir,
              hook_event_name: HookEventName.PreToolUse,
              timestamp: new Date().toISOString(),
            },
          );

          expect(result.stderr).toBe('');
          expect(result.success).toBe(true);
          expect(result.stdout).toContain('project-dir-hook-ran');
        } finally {
          await rm(projectDir, { recursive: true, force: true });
        }
      },
      30_000,
    );
  },
);

// 【補足】プロセスツリーの終了（タイムアウト・中断・親の終了）と、生き残りフックの監督に関するテスト群。
describe.skipIf(process.platform === 'win32')(
  'HookRunner process tree cancellation',
  () => {
    // 【補足】コマンドフックの timeout: 1 は 1 秒として解釈される（1000 未満は秒、1000 以上は旧来のミリ秒）。
    // 実プロセスで約 1 秒後に timeout になることを、経過時間の下限・上限で確認する。
    it('reads a small command hook timeout as seconds for a real process', async () => {
      const tempDir = await mkdtemp(join(tmpdir(), 'qwen-hook-seconds-'));
      try {
        const runner = new HookRunner();
        const input: HookInput = {
          session_id: 'seconds-timeout-test',
          transcript_path: join(tempDir, 'transcript.jsonl'),
          cwd: tempDir,
          hook_event_name: HookEventName.PreToolUse,
          timestamp: new Date().toISOString(),
        };
        const startedAt = Date.now();
        const result = await runner.executeHook(
          {
            type: HookType.Command,
            command: `exec ${JSON.stringify(process.execPath)} -e "setInterval(() => {}, 1000)"`,
            source: HooksConfigSource.Project,
            shell: 'bash',
            timeout: 1,
          },
          HookEventName.PreToolUse,
          input,
        );
        const elapsedMs = Date.now() - startedAt;

        expect(result).toMatchObject({
          success: false,
          outcome: 'timeout',
          error: { message: 'Hook timed out after 1s' },
        });
        // One second, not one millisecond and not a thousand seconds.
        // 1 秒であって、1 ミリ秒でも 1000 秒でもない。
        expect(elapsedMs).toBeGreaterThanOrEqual(900);
        expect(elapsedMs).toBeLessThan(PROCESS_REAP_TIMEOUT_MS);
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    }, 30_000);

    // 【補足】フックのルートプロセスが SIGTERM を無視する子孫を起動している状態で中断すると、
    // 子孫にも SIGTERM が届き（descendant.term に記録）、最終的に SIGKILL でルートも子孫も消えてから結果が返ることを確認する。
    // finally では、テスト失敗時にプロセスが残らないよう、プロセスグループごと（-pid 指定）SIGKILL する。
    it('reaps a descendant that ignores SIGTERM before returning', async () => {
      const tempDir = await mkdtemp(join(tmpdir(), 'qwen-hook-tree-'));
      const fixturePath = join(tempDir, 'hook-tree.mjs');
      const descendantFixturePath = join(tempDir, 'descendant.mjs');
      const rootPidPath = join(tempDir, 'root.pid');
      const descendantPidPath = join(tempDir, 'descendant.pid');
      const descendantReadyPath = join(tempDir, 'descendant.ready');
      const descendantTermPath = join(tempDir, 'descendant.term');
      const controller = new AbortController();
      let rootPid: number | undefined;
      let descendantPid: number | undefined;

      try {
        await writeFile(
          fixturePath,
          `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

writeFileSync(process.argv[2], String(process.pid));
const descendant = spawn(process.execPath, [process.argv[4], process.argv[5], process.argv[6]], { stdio: 'ignore' });
writeFileSync(process.argv[3], String(descendant.pid));
setInterval(() => {}, 1000);
`,
        );
        await writeFile(
          descendantFixturePath,
          `import { writeFileSync } from 'node:fs';

process.on('SIGTERM', () => writeFileSync(process.argv[3], 'received'));
writeFileSync(process.argv[2], 'ready');
setInterval(() => {}, 1000);
`,
        );

        const runner = new HookRunner();
        const input: HookInput = {
          session_id: 'process-tree-test',
          transcript_path: join(tempDir, 'transcript.jsonl'),
          cwd: tempDir,
          hook_event_name: HookEventName.PreToolUse,
          timestamp: new Date().toISOString(),
        };
        const command = `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(fixturePath)} ${JSON.stringify(rootPidPath)} ${JSON.stringify(descendantPidPath)} ${JSON.stringify(descendantFixturePath)} ${JSON.stringify(descendantReadyPath)} ${JSON.stringify(descendantTermPath)}`;

        const resultPromise = runner.executeHook(
          {
            type: HookType.Command,
            command,
            source: HooksConfigSource.Project,
            shell: 'bash',
            timeout: 10_000,
          },
          HookEventName.PreToolUse,
          input,
          controller.signal,
        );

        await waitFor(async () => {
          rootPid = await readPid(rootPidPath);
          descendantPid = await readPid(descendantPidPath);
          return (
            rootPid !== undefined &&
            descendantPid !== undefined &&
            (await readFile(descendantReadyPath, 'utf8').catch(() => '')) ===
              'ready'
          );
        }, PROCESS_STARTUP_TIMEOUT_MS);

        controller.abort();
        const result = await resultPromise;

        expect(result.error?.message).toBe(
          'Hook execution cancelled (aborted)',
        );
        expect(await readFile(descendantTermPath, 'utf8')).toBe('received');
        await waitFor(
          () =>
            !isRunning(rootPid as number) &&
            !isRunning(descendantPid as number),
          3000,
        );
      } finally {
        controller.abort();
        const rootStillRunning = rootPid ? isRunning(rootPid) : false;
        const descendantStillRunning = descendantPid
          ? isRunning(descendantPid)
          : false;
        if (rootPid && (rootStillRunning || descendantStillRunning)) {
          try {
            process.kill(-rootPid, 'SIGKILL');
          } catch {
            // Already gone.
            // 既に終了している（kill の失敗は無視してよい）。
          }
        }
        if (descendantPid && descendantStillRunning) {
          try {
            process.kill(descendantPid, 'SIGKILL');
          } catch {
            // Already gone.
            // 既に終了している（kill の失敗は無視してよい）。
          }
        }
        await rm(tempDir, { recursive: true, force: true });
      }
    }, 90_000);

    // 【補足】親プロセス（driver.mjs が HookRunner を使う CLI 本体役）が終了したとき、実行中のフックのプロセスツリーが確実に回収されることを、
    // 終了の仕方ごとに確認する: process.exit()、SIGTERM による終了、SIGTERM をハンドルしてフック完了を待ってから exit(77)、非同期フック。
    // 子孫は SIGTERM と SIGHUP を無視するので、SIGKILL まで確実にエスカレーションされる必要がある。
    // driver は tsx 経由で hookRunner.ts のソースを直接 import して実行する。
    it.each([
      ['synchronous', 'process-exit', false],
      ['synchronous', 'signal-exit', false],
      ['synchronous', 'handled-signal-exit', false],
      ['async', 'process-exit', true],
    ] as const)(
      'reaps an active %s hook tree on parent %s',
      async (_, exitMode, isAsync) => {
        const tempDir = await mkdtemp(join(tmpdir(), 'qwen-hook-exit-'));
        const driverPath = join(tempDir, 'driver.mjs');
        const fixturePath = join(tempDir, 'hook-tree.mjs');
        const descendantFixturePath = join(tempDir, 'descendant.mjs');
        const rootPidPath = join(tempDir, 'root.pid');
        const descendantPidPath = join(tempDir, 'descendant.pid');
        const descendantReadyPath = join(tempDir, 'descendant.ready');
        const driverReadyPath = join(tempDir, 'driver.ready');
        const upperCompletedPath = join(tempDir, 'upper.completed');
        let driverPid: number | undefined;
        let rootPid: number | undefined;
        let descendantPid: number | undefined;

        try {
          await writeFile(
            driverPath,
            `import { readFileSync, writeFileSync } from 'node:fs';

const { HookRunner } = await import(process.argv[2]);
const [tempDir, fixturePath, rootPidPath, descendantPidPath, descendantFixturePath, descendantReadyPath, driverReadyPath, upperCompletedPath, exitMode, isAsync] = process.argv.slice(3);
const runner = new HookRunner();
const controller = new AbortController();
if (exitMode === 'handled-signal-exit') {
  process.once('SIGTERM', async () => {
    await resultPromise;
    writeFileSync(upperCompletedPath, 'completed');
    process.exit(77);
  });
}
const resultPromise = runner.executeHook(
  { type: 'command', command: \`exec \${JSON.stringify(process.execPath)} \${JSON.stringify(fixturePath)} \${JSON.stringify(rootPidPath)} \${JSON.stringify(descendantPidPath)} \${JSON.stringify(descendantFixturePath)} \${JSON.stringify(descendantReadyPath)}\`, source: 'project', shell: 'bash', timeout: 60_000, async: isAsync === 'true' },
  'PreToolUse',
  { session_id: 'parent-exit-test', transcript_path: \`\${tempDir}/transcript.jsonl\`, cwd: tempDir, hook_event_name: 'PreToolUse', timestamp: new Date().toISOString() },
  controller.signal,
);
while (true) {
  try {
    if (readFileSync(descendantReadyPath, 'utf8') === 'ready') break;
  } catch {}
  await new Promise((resolve) => setTimeout(resolve, 25));
}
writeFileSync(driverReadyPath, 'ready');
if (exitMode === 'process-exit') process.exit(0);
setInterval(() => {}, 1000);
`,
          );
          await writeFile(
            fixturePath,
            `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

writeFileSync(process.argv[2], String(process.pid));
const descendant = spawn(process.execPath, [process.argv[4], process.argv[5]], { stdio: 'ignore' });
writeFileSync(process.argv[3], String(descendant.pid));
setInterval(() => {}, 1000);
`,
          );
          await writeFile(
            descendantFixturePath,
            `import { writeFileSync } from 'node:fs';

process.on('SIGTERM', () => {});
process.on('SIGHUP', () => {});
writeFileSync(process.argv[2], 'ready');
setInterval(() => {}, 1000);
`,
          );

          const driver = spawn(
            process.execPath,
            [
              '--import=tsx/esm',
              driverPath,
              new URL('./hookRunner.ts', import.meta.url).href,
              tempDir,
              fixturePath,
              rootPidPath,
              descendantPidPath,
              descendantFixturePath,
              descendantReadyPath,
              driverReadyPath,
              upperCompletedPath,
              exitMode,
              String(isAsync),
            ],
            {
              cwd: fileURLToPath(new URL('../../../../', import.meta.url)),
              stdio: 'ignore',
            },
          );
          driverPid = driver.pid;
          const driverExit = new Promise<{
            code: number | null;
            signal: NodeJS.Signals | null;
          }>((resolve, reject) => {
            driver.on('error', reject);
            driver.on('exit', (code, signal) => resolve({ code, signal }));
          });

          await waitFor(async () => {
            rootPid = await readPid(rootPidPath);
            descendantPid = await readPid(descendantPidPath);
            return (
              rootPid !== undefined &&
              descendantPid !== undefined &&
              (await readFile(driverReadyPath, 'utf8').catch(() => '')) ===
                'ready'
            );
          }, PROCESS_STARTUP_TIMEOUT_MS);
          if (exitMode !== 'process-exit') {
            process.kill(driverPid as number, 'SIGTERM');
          }

          const exit = await driverExit;
          expect(exit).toEqual(
            exitMode === 'process-exit'
              ? { code: 0, signal: null }
              : exitMode === 'signal-exit'
                ? { code: null, signal: 'SIGTERM' }
                : { code: 77, signal: null },
          );
          if (exitMode === 'handled-signal-exit') {
            expect(await readFile(upperCompletedPath, 'utf8')).toBe(
              'completed',
            );
          }
          await waitFor(
            () =>
              !isRunning(rootPid as number) &&
              !isRunning(descendantPid as number),
            PROCESS_REAP_TIMEOUT_MS,
          );
        } finally {
          if (driverPid && isRunning(driverPid)) {
            try {
              process.kill(driverPid, 'SIGKILL');
            } catch {
              // Already gone.
              // 既に終了している（kill の失敗は無視してよい）。
            }
          }
          if (rootPid && isRunning(rootPid)) {
            try {
              process.kill(-rootPid, 'SIGKILL');
            } catch {
              // Already gone.
              // 既に終了している（kill の失敗は無視してよい）。
            }
          }
          if (descendantPid && isRunning(descendantPid)) {
            try {
              process.kill(descendantPid, 'SIGKILL');
            } catch {
              // Already gone.
              // 既に終了している（kill の失敗は無視してよい）。
            }
          }
          await rm(tempDir, { recursive: true, force: true });
        }
      },
      90_000,
    );

    // 【補足】生き残りフック（MessageDisplay / StopFailure / SessionDelete）は、親が明示的に process.exit() しても、
    // 自然終了（イベントループが空になる）しても、最後まで実行されて stdout/stderr を書き終えられることを確認する。
    // 自然終了の場合、実行中のフックが親の終了を引き止めない（1 秒以内に終了する）ことも確認する。
    it.each([
      [
        'a MessageDisplay hook after explicit parent exit',
        HookEventName.MessageDisplay,
        false,
        'explicit',
      ],
      [
        'a StopFailure hook after explicit parent exit',
        HookEventName.StopFailure,
        false,
        'explicit',
      ],
      [
        'a SessionDelete hook after explicit parent exit',
        HookEventName.SessionDelete,
        false,
        'explicit',
      ],
      [
        'an async MessageDisplay hook after explicit parent exit',
        HookEventName.MessageDisplay,
        true,
        'explicit',
      ],
      [
        'a MessageDisplay hook after natural parent exit',
        HookEventName.MessageDisplay,
        false,
        'natural',
      ],
      [
        'a StopFailure hook after natural parent exit',
        HookEventName.StopFailure,
        false,
        'natural',
      ],
      [
        'a SessionDelete hook after natural parent exit',
        HookEventName.SessionDelete,
        false,
        'natural',
      ],
    ] as const)(
      'lets %s write output and finish',
      async (_, eventName, isAsync, exitMode) => {
        const tempDir = await mkdtemp(join(tmpdir(), 'qwen-hook-survive-'));
        const driverPath = join(tempDir, 'driver.mjs');
        const fixturePath = join(tempDir, 'hook.mjs');
        const readyPath = join(tempDir, 'hook.ready');
        const completedPath = join(tempDir, 'hook.completed');
        const pidPath = join(tempDir, 'hook.pid');
        const releasePath = join(tempDir, 'hook.release');
        let driverPid: number | undefined;
        let hookPid: number | undefined;

        try {
          await writeFile(
            driverPath,
            `import { readFileSync } from 'node:fs';

const { HookRunner } = await import(process.argv[2]);
const [tempDir, fixturePath, readyPath, completedPath, pidPath, releasePath, eventName, isAsync, exitMode] = process.argv.slice(3);
const runner = new HookRunner();
void runner.executeHook(
  { type: 'command', command: \`exec \${JSON.stringify(process.execPath)} \${JSON.stringify(fixturePath)} \${JSON.stringify(readyPath)} \${JSON.stringify(completedPath)} \${JSON.stringify(pidPath)} \${JSON.stringify(releasePath)}\`, source: 'project', shell: 'bash', timeout: 60_000, async: isAsync === 'true' },
  eventName,
  { session_id: 'parent-exit-survival-test', transcript_path: \`\${tempDir}/transcript.jsonl\`, cwd: tempDir, hook_event_name: eventName, timestamp: new Date().toISOString() },
);
while (true) {
  try {
    if (readFileSync(readyPath, 'utf8') === 'ready') break;
  } catch {}
  await new Promise((resolve) => setTimeout(resolve, 25));
}
if (exitMode === 'explicit') process.exit(0);
`,
          );
          await writeFile(
            fixturePath,
            `import { readFileSync, writeFileSync } from 'node:fs';

const write = (stream, text) =>
  new Promise((resolve, reject) =>
    stream.write(text, (error) => (error ? reject(error) : resolve())),
  );
writeFileSync(process.argv[4], String(process.pid));
writeFileSync(process.argv[2], 'ready');
while (true) {
  try {
    if (readFileSync(process.argv[5], 'utf8') === 'continue') break;
  } catch {}
  await new Promise((resolve) => setTimeout(resolve, 25));
}
await write(process.stdout, 'late stdout\\n');
await write(process.stderr, 'late stderr\\n');
writeFileSync(process.argv[3], 'completed');
`,
          );

          const driver = spawn(
            process.execPath,
            [
              '--import=tsx/esm',
              driverPath,
              new URL('./hookRunner.ts', import.meta.url).href,
              tempDir,
              fixturePath,
              readyPath,
              completedPath,
              pidPath,
              releasePath,
              eventName,
              String(isAsync),
              exitMode,
            ],
            {
              cwd: fileURLToPath(new URL('../../../../', import.meta.url)),
              stdio: 'ignore',
            },
          );
          driverPid = driver.pid;
          const driverExit = new Promise<{
            code: number | null;
            signal: NodeJS.Signals | null;
          }>((resolve, reject) => {
            driver.on('error', reject);
            driver.on('exit', (code, signal) => resolve({ code, signal }));
          });

          await waitFor(async () => {
            hookPid = await readPid(pidPath);
            return (
              hookPid !== undefined &&
              (await readFile(readyPath, 'utf8').catch(() => '')) === 'ready'
            );
          }, PROCESS_STARTUP_TIMEOUT_MS);
          const readyAt = Date.now();
          expect(await driverExit).toEqual({ code: 0, signal: null });
          expect(await readFile(completedPath, 'utf8').catch(() => '')).toBe(
            '',
          );
          if (exitMode === 'natural') {
            expect(Date.now() - readyAt).toBeLessThan(1000);
          }
          await writeFile(releasePath, 'continue');
          await waitFor(
            async () =>
              (await readFile(completedPath, 'utf8').catch(() => '')) ===
              'completed',
            3000,
          );
        } finally {
          if (driverPid && isRunning(driverPid)) {
            try {
              process.kill(driverPid, 'SIGKILL');
            } catch {
              // Already gone.
              // 既に終了している（kill の失敗は無視してよい）。
            }
          }
          if (hookPid && isRunning(hookPid)) {
            try {
              process.kill(-hookPid, 'SIGKILL');
            } catch {
              // Already gone.
              // 既に終了している（kill の失敗は無視してよい）。
            }
          }
          await rm(tempDir, { recursive: true, force: true });
        }
      },
      90_000,
    );

    // 【補足】親が終了した後も、生き残りフックのタイムアウト（ここでは 5 秒）はスーパーバイザーによって強制され、
    // SIGTERM を無視するフックも最終的に終了させられることを確認する。
    it('enforces a surviving hook timeout after the parent exits', async () => {
      const tempDir = await mkdtemp(join(tmpdir(), 'qwen-hook-deadline-'));
      const driverPath = join(tempDir, 'driver.mjs');
      const fixturePath = join(tempDir, 'hook.mjs');
      const readyPath = join(tempDir, 'hook.ready');
      const pidPath = join(tempDir, 'hook.pid');
      let hookPid: number | undefined;

      try {
        await writeFile(
          driverPath,
          `import { readFileSync } from 'node:fs';

const { HookRunner } = await import(process.argv[2]);
const [tempDir, fixturePath, readyPath, pidPath] = process.argv.slice(3);
const runner = new HookRunner();
void runner.executeHook(
  { type: 'command', command: \`exec \${JSON.stringify(process.execPath)} \${JSON.stringify(fixturePath)} \${JSON.stringify(readyPath)} \${JSON.stringify(pidPath)}\`, source: 'project', shell: 'bash', timeout: ${HOOK_GROUP_TIMEOUT_MS} },
  'StopFailure',
  { session_id: 'surviving-timeout-test', transcript_path: \`\${tempDir}/transcript.jsonl\`, cwd: tempDir, hook_event_name: 'StopFailure', timestamp: new Date().toISOString() },
);
while (true) {
  try {
    if (readFileSync(readyPath, 'utf8') === 'ready') break;
  } catch {}
  await new Promise((resolve) => setTimeout(resolve, 25));
}
process.exit(0);
`,
        );
        await writeFile(
          fixturePath,
          `import { writeFileSync } from 'node:fs';

process.on('SIGTERM', () => {});
writeFileSync(process.argv[3], String(process.pid));
writeFileSync(process.argv[2], 'ready');
setInterval(() => {}, 1000);
`,
        );

        const driver = spawn(
          process.execPath,
          [
            '--import=tsx/esm',
            driverPath,
            new URL('./hookRunner.ts', import.meta.url).href,
            tempDir,
            fixturePath,
            readyPath,
            pidPath,
          ],
          {
            cwd: fileURLToPath(new URL('../../../../', import.meta.url)),
            stdio: 'ignore',
          },
        );
        const exit = await new Promise<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>((resolve, reject) => {
          driver.on('error', reject);
          driver.on('exit', (code, signal) => resolve({ code, signal }));
        });

        expect(exit).toEqual({ code: 0, signal: null });
        hookPid = await readPid(pidPath);
        expect(hookPid).toBeDefined();
        expect(isRunning(hookPid as number)).toBe(true);
        await waitFor(
          () => !isRunning(hookPid as number),
          PROCESS_REAP_TIMEOUT_MS,
        );
      } finally {
        if (hookPid && isRunning(hookPid)) {
          try {
            process.kill(-hookPid, 'SIGKILL');
          } catch {
            // Already gone.
            // 既に終了している（kill の失敗は無視してよい）。
          }
        }
        await rm(tempDir, { recursive: true, force: true });
      }
    }, 90_000);

    // 【補足】124 はスーパーバイザーがタイムアウトを表すのに使う終了コードだが、フック自身が期限前に exit 124 した場合は
    // タイムアウトと誤認せず、通常の終了コード 124（error なし）として扱うことを確認する。
    it('preserves a surviving hook exit code 124 before its deadline', async () => {
      const runner = new HookRunner();
      const result = await runner.executeHook(
        {
          type: HookType.Command,
          command: 'exit 124',
          source: HooksConfigSource.Project,
          shell: 'bash',
          timeout: 10_000,
        },
        HookEventName.SessionDelete,
        {
          session_id: 'surviving-exit-124-test',
          transcript_path: '/tmp/transcript.jsonl',
          cwd: tmpdir(),
          hook_event_name: HookEventName.SessionDelete,
          timestamp: new Date().toISOString(),
        },
      );

      expect(result).toMatchObject({ success: false, exitCode: 124 });
      expect(result.error).toBeUndefined();
    }, 90_000);

    // 【補足】フックは期限前にすぐ exit 124 するが、親のイベントループをビジーループで 1.3 秒止め、通知の受け取りを期限後まで遅らせる。
    // それでもタイムアウト扱いにせず、終了コード 124 のまま返すことを確認する（判定は受け取り時刻ではなくスーパーバイザーの報告に基づく）。
    it('preserves a prompt exit 124 when the parent event loop is delayed past the deadline', async () => {
      const tempDir = await mkdtemp(join(tmpdir(), 'qwen-hook-exit-124-'));
      const markerPath = join(tempDir, 'hook.done');

      try {
        const runner = new HookRunner();
        const resultPromise = runner.executeHook(
          {
            type: HookType.Command,
            command: `: > ${JSON.stringify(markerPath)}; sleep 0.05; exit 124`,
            source: HooksConfigSource.Project,
            shell: 'bash',
            timeout: 1000,
          },
          HookEventName.SessionDelete,
          {
            session_id: 'surviving-delayed-exit-124-test',
            transcript_path: join(tempDir, 'transcript.jsonl'),
            cwd: tempDir,
            hook_event_name: HookEventName.SessionDelete,
            timestamp: new Date().toISOString(),
          },
        );

        await waitFor(
          async () =>
            (await readFile(markerPath, 'utf8').catch(() => undefined)) !==
            undefined,
          5000,
        );
        const blockedUntil = Date.now() + 1300;
        while (Date.now() < blockedUntil) {
          // Delay delivery of the supervisor status and close events.
          // スーパーバイザーの状態通知と close イベントの配送を遅らせる（同期ビジーループでイベントループを止める）。
        }

        const result = await resultPromise;
        expect(result).toMatchObject({ success: false, exitCode: 124 });
        expect(result.error).toBeUndefined();
        expect(result.duration).toBeGreaterThan(1000);
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    }, 90_000);

    // 【補足】フック設定の env で NODE_OPTIONS（ここでは process.exit(42) する preload）を指定しても、スーパーバイザー自身には適用されず
    // （適用されるとスーパーバイザーが即死する）、フックのコマンドにだけ元の値が渡ることを確認する。
    it('isolates the supervisor from hook NODE_OPTIONS', async () => {
      const tempDir = await mkdtemp(join(tmpdir(), 'qwen-hook-node-options-'));
      const preloadPath = join(tempDir, 'preload.cjs');
      const markerPath = join(tempDir, 'hook-node-options.txt');
      const nodeOptions = `--require=${preloadPath}`;

      try {
        await writeFile(preloadPath, 'process.exit(42);\n');
        const runner = new HookRunner();
        const result = await runner.executeHook(
          {
            type: HookType.Command,
            command: `printf '%s' "$NODE_OPTIONS" > ${JSON.stringify(markerPath)}`,
            source: HooksConfigSource.Project,
            shell: 'bash',
            timeout: 1000,
            env: { NODE_OPTIONS: nodeOptions },
          },
          HookEventName.StopFailure,
          {
            session_id: 'surviving-node-options-test',
            transcript_path: join(tempDir, 'transcript.jsonl'),
            cwd: tempDir,
            hook_event_name: HookEventName.StopFailure,
            timestamp: new Date().toISOString(),
          },
        );

        expect(result.success).toBe(true);
        expect(await readFile(markerPath, 'utf8')).toBe(nodeOptions);
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    }, 90_000);

    // 【補足】生き残りフックでも、呼び出し元の中断がスーパーバイザー経由でフックに伝わり、SIGTERM を無視するフックも終了させられる。
    it('forwards abort through a surviving hook supervisor', async () => {
      const tempDir = await mkdtemp(join(tmpdir(), 'qwen-hook-abort-'));
      const fixturePath = join(tempDir, 'hook.mjs');
      const readyPath = join(tempDir, 'hook.ready');
      const pidPath = join(tempDir, 'hook.pid');
      const controller = new AbortController();
      let hookPid: number | undefined;

      try {
        await writeFile(
          fixturePath,
          `import { writeFileSync } from 'node:fs';

process.on('SIGTERM', () => {});
writeFileSync(process.argv[3], String(process.pid));
writeFileSync(process.argv[2], 'ready');
setInterval(() => {}, 1000);
`,
        );
        const runner = new HookRunner();
        const input: HookInput = {
          session_id: 'surviving-abort-test',
          transcript_path: join(tempDir, 'transcript.jsonl'),
          cwd: tempDir,
          hook_event_name: HookEventName.MessageDisplay,
          timestamp: new Date().toISOString(),
        };
        const resultPromise = runner.executeHook(
          {
            type: HookType.Command,
            command: `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(fixturePath)} ${JSON.stringify(readyPath)} ${JSON.stringify(pidPath)}`,
            source: HooksConfigSource.Project,
            shell: 'bash',
            timeout: 60_000,
          },
          HookEventName.MessageDisplay,
          input,
          controller.signal,
        );

        await waitFor(async () => {
          hookPid = await readPid(pidPath);
          return (
            hookPid !== undefined &&
            (await readFile(readyPath, 'utf8').catch(() => '')) === 'ready'
          );
        }, PROCESS_STARTUP_TIMEOUT_MS);
        controller.abort();
        const result = await resultPromise;

        expect(result.error?.message).toBe(
          'Hook execution cancelled (aborted)',
        );
        await waitFor(
          () => !isRunning(hookPid as number),
          PROCESS_REAP_TIMEOUT_MS,
        );
      } finally {
        controller.abort();
        if (hookPid && isRunning(hookPid)) {
          try {
            process.kill(-hookPid, 'SIGKILL');
          } catch {
            // Already gone.
            // 既に終了している（kill の失敗は無視してよい）。
          }
        }
        await rm(tempDir, { recursive: true, force: true });
      }
    }, 90_000);

    // 【補足】スーパーバイザーを SIGSTOP で一時停止させた（応答できない）状態で中断しても、HookRunner 側がスーパーバイザーと
    // フックの両方を直接終了させることを確認する。
    it('reaps a surviving hook when its supervisor is stopped before abort', async () => {
      const tempDir = await mkdtemp(join(tmpdir(), 'qwen-hook-stopped-'));
      const fixturePath = join(tempDir, 'hook.mjs');
      const readyPath = join(tempDir, 'hook.ready');
      const hookPidPath = join(tempDir, 'hook.pid');
      const supervisorPidPath = join(tempDir, 'supervisor.pid');
      const controller = new AbortController();
      let hookPid: number | undefined;
      let supervisorPid: number | undefined;

      try {
        await writeFile(
          fixturePath,
          `import { writeFileSync } from 'node:fs';

process.on('SIGTERM', () => {});
writeFileSync(process.argv[2], String(process.pid));
writeFileSync(process.argv[3], String(process.ppid));
writeFileSync(process.argv[4], 'ready');
setInterval(() => {}, 1000);
`,
        );
        const runner = new HookRunner();
        const resultPromise = runner.executeHook(
          {
            type: HookType.Command,
            command: `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(fixturePath)} ${JSON.stringify(hookPidPath)} ${JSON.stringify(supervisorPidPath)} ${JSON.stringify(readyPath)}`,
            source: HooksConfigSource.Project,
            shell: 'bash',
            timeout: 60_000,
          },
          HookEventName.MessageDisplay,
          {
            session_id: 'surviving-stopped-supervisor-test',
            transcript_path: join(tempDir, 'transcript.jsonl'),
            cwd: tempDir,
            hook_event_name: HookEventName.MessageDisplay,
            timestamp: new Date().toISOString(),
          },
          controller.signal,
        );

        await waitFor(async () => {
          hookPid = await readPid(hookPidPath);
          supervisorPid = await readPid(supervisorPidPath);
          return (
            hookPid !== undefined &&
            supervisorPid !== undefined &&
            (await readFile(readyPath, 'utf8').catch(() => '')) === 'ready'
          );
        }, PROCESS_STARTUP_TIMEOUT_MS);

        process.kill(supervisorPid as number, 'SIGSTOP');
        controller.abort();
        const result = await resultPromise;

        expect(result.error?.message).toBe(
          'Hook execution cancelled (aborted)',
        );
        expect(isRunning(supervisorPid as number)).toBe(false);
        // The result promise settles with the runner's abort bookkeeping;
        // the descendant's death lands one scheduling hop later. Same
        // convergence point as the sibling case above: budget the reap
        // instead of racing a bare boolean (#13356).
        // 結果の Promise はランナーの中断処理の記録と同時に解決するが、子孫の死はスケジューリング 1 回分遅れて起きる。
        // 上の兄弟ケースと同じ収束点: 真偽値を即座に比べて競合させるのではなく、回収に待ち時間の予算を割り当てる（#13356）。
        await waitFor(
          () => !isRunning(hookPid as number),
          PROCESS_REAP_TIMEOUT_MS,
        );
      } finally {
        controller.abort();
        if (supervisorPid && isRunning(supervisorPid)) {
          try {
            process.kill(-supervisorPid, 'SIGKILL');
          } catch {
            // Already gone.
            // 既に終了している（kill の失敗は無視してよい）。
          }
        }
        if (hookPid && isRunning(hookPid)) {
          try {
            process.kill(-hookPid, 'SIGKILL');
          } catch {
            // Already gone.
            // 既に終了している（kill の失敗は無視してよい）。
          }
        }
        await rm(tempDir, { recursive: true, force: true });
      }
    }, 90_000);

    // 【補足】フックのルートプロセスが子孫を残して先に終了しても、スーパーバイザーはプロセスグループの監視を続け、
    // 期限（5 秒）で子孫を含むグループを終了させ、結果はタイムアウトになることを確認する。
    it('keeps supervising a surviving hook group after its root exits', async () => {
      const tempDir = await mkdtemp(join(tmpdir(), 'qwen-hook-descendant-'));
      const rootPath = join(tempDir, 'root.mjs');
      const descendantPath = join(tempDir, 'descendant.mjs');
      const descendantPidPath = join(tempDir, 'descendant.pid');
      let descendantPid: number | undefined;

      try {
        await writeFile(
          rootPath,
          `import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

const descendant = spawn(process.execPath, [process.argv[2], process.argv[3]], { stdio: 'ignore' });
descendant.unref();
while (true) {
  try {
    if (readFileSync(process.argv[3], 'utf8')) break;
  } catch {}
  await new Promise((resolve) => setTimeout(resolve, 5));
}
`,
        );
        await writeFile(
          descendantPath,
          `import { writeFileSync } from 'node:fs';

writeFileSync(process.argv[2], String(process.pid));
setInterval(() => {}, 1000);
`,
        );
        const runner = new HookRunner();
        const input: HookInput = {
          session_id: 'surviving-descendant-test',
          transcript_path: join(tempDir, 'transcript.jsonl'),
          cwd: tempDir,
          hook_event_name: HookEventName.SessionDelete,
          timestamp: new Date().toISOString(),
        };
        const command = `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(rootPath)} ${JSON.stringify(descendantPath)} ${JSON.stringify(descendantPidPath)}`;

        const result = await runner.executeHook(
          {
            type: HookType.Command,
            command,
            source: HooksConfigSource.Project,
            shell: 'bash',
            // The root exits as soon as the descendant has written its pid;
            // the supervisor then keeps the surviving descendant on the
            // clock until this deadline and kills the group. That kill is
            // what ends the test, so the deadline must outlast a node
            // process starting on a loaded host — at 300ms the descendant
            // could be killed before it ever wrote the pid, and no amount
            // of waiting for the file afterwards could recover it.
            // ルートは子孫が PID を書いた時点で終了する。その後スーパーバイザーは生き残った子孫をこの期限まで計時し続け、グループを kill する。
            // その kill がテストを終わらせるので、期限は負荷の高いホストで node プロセスが起動するのにかかる時間より長くなければならない。
            // 300ms だと子孫が PID を書く前に殺されることがあり、その後いくらファイルを待っても回復できなかった。
            timeout: HOOK_GROUP_TIMEOUT_MS,
          },
          HookEventName.SessionDelete,
          input,
        );

        await waitFor(async () => {
          descendantPid = await readPid(descendantPidPath);
          return descendantPid !== undefined;
        }, PROCESS_STARTUP_TIMEOUT_MS);
        expect(descendantPid).toBeDefined();
        expect(result).toMatchObject({
          success: false,
          error: {
            message: `Hook timed out after ${HOOK_GROUP_TIMEOUT_MS / 1000}s`,
          },
        });
        await waitFor(
          () => !isRunning(descendantPid as number),
          PROCESS_REAP_TIMEOUT_MS,
        );
      } finally {
        if (descendantPid && isRunning(descendantPid)) {
          try {
            process.kill(descendantPid, 'SIGKILL');
          } catch {
            // Already gone.
            // 既に終了している（kill の失敗は無視してよい）。
          }
        }
        await rm(tempDir, { recursive: true, force: true });
      }
    }, 90_000);

    // 【補足】5MiB の displayed_text を含む大きな入力 JSON が、親の即時終了後でも欠けずにフックの stdin に届くことを確認する。
    // 生き残りフックの入力は一時ファイル経由で渡されるため、そのファイルの権限が 0o600（所有者のみ読み書き）であること、
    // 使用後に一時ファイル（qwen-hook-input-*）が削除されることも確認する。TMPDIR を tempDir に向けて一時ファイルの場所を観測している。
    it('delivers complete large input after the parent exits', async () => {
      const tempDir = await mkdtemp(join(tmpdir(), 'qwen-hook-input-'));
      const driverPath = join(tempDir, 'driver.mjs');
      const fixturePath = join(tempDir, 'hook.mjs');
      const resultPath = join(tempDir, 'input-result.json');
      const pidPath = join(tempDir, 'hook.pid');
      const displayedTextLength = 5 * 1024 * 1024;
      let hookPid: number | undefined;

      try {
        await writeFile(
          driverPath,
          `const { HookRunner } = await import(process.argv[2]);
const [tempDir, fixturePath, resultPath, pidPath, displayedTextLength] = process.argv.slice(3);
const runner = new HookRunner();
void runner.executeHook(
  { type: 'command', command: \`exec \${JSON.stringify(process.execPath)} \${JSON.stringify(fixturePath)} \${JSON.stringify(resultPath)} \${JSON.stringify(pidPath)}\`, source: 'project', shell: 'bash', timeout: 60_000 },
  'MessageDisplay',
  { session_id: 'large-input-test', transcript_path: \`\${tempDir}/transcript.jsonl\`, cwd: tempDir, hook_event_name: 'MessageDisplay', timestamp: '2026-01-01T00:00:00.000Z', message_id: 'message', displayed_text: 'x'.repeat(Number(displayedTextLength)), is_final: true },
);
process.exit(0);
`,
        );
        await writeFile(
          fixturePath,
          `import { fstatSync, readFileSync, writeFileSync } from 'node:fs';

writeFileSync(process.argv[3], String(process.pid));
const input = readFileSync(0, 'utf8');
let displayedLength;
try {
  displayedLength = JSON.parse(input).displayed_text.length;
} catch {}
writeFileSync(process.argv[2], JSON.stringify({ bytes: Buffer.byteLength(input), displayedLength, mode: fstatSync(0).mode & 0o777 }));
`,
        );

        const driverInput = {
          session_id: 'large-input-test',
          transcript_path: join(tempDir, 'transcript.jsonl'),
          cwd: tempDir,
          hook_event_name: HookEventName.MessageDisplay,
          timestamp: '2026-01-01T00:00:00.000Z',
          message_id: 'message',
          displayed_text: 'x'.repeat(displayedTextLength),
          is_final: true,
        };
        const driver = spawn(
          process.execPath,
          [
            '--import=tsx/esm',
            driverPath,
            new URL('./hookRunner.ts', import.meta.url).href,
            tempDir,
            fixturePath,
            resultPath,
            pidPath,
            String(displayedTextLength),
          ],
          {
            cwd: fileURLToPath(new URL('../../../../', import.meta.url)),
            env: { ...process.env, TMPDIR: tempDir },
            stdio: 'ignore',
          },
        );
        const exit = await new Promise<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>((resolve, reject) => {
          driver.on('error', reject);
          driver.on('exit', (code, signal) => resolve({ code, signal }));
        });

        expect(exit).toEqual({ code: 0, signal: null });
        await waitFor(
          async () =>
            (await readFile(resultPath, 'utf8').catch(() => '')).length > 0,
          5000,
        );
        hookPid = await readPid(pidPath);
        const received = JSON.parse(await readFile(resultPath, 'utf8')) as {
          bytes: number;
          displayedLength?: number;
          mode: number;
        };
        expect(received).toEqual({
          bytes: Buffer.byteLength(JSON.stringify(driverInput)),
          displayedLength: displayedTextLength,
          mode: 0o600,
        });
        await waitFor(
          async () =>
            !(await readdir(tempDir)).some((name) =>
              name.startsWith('qwen-hook-input-'),
            ),
          1000,
        );
      } finally {
        if (hookPid && isRunning(hookPid)) {
          try {
            process.kill(-hookPid, 'SIGKILL');
          } catch {
            // Already gone.
            // 既に終了している（kill の失敗は無視してよい）。
          }
        }
        await rm(tempDir, { recursive: true, force: true });
      }
    }, 90_000);
  },
);
