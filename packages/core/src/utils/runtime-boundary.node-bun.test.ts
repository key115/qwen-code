/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Same-fixture cross-runtime regression for the runtime boundary.
 *
 * One fixture script is spawned as a child under BOTH the Node interpreter
 * and Bun (when a `bun` binary is available), and the observable child
 * behaviour is asserted to match: stdio JSON framing, exit-code propagation,
 * SIGTERM handling, the Node IPC channel, and the interpreter flags the
 * entry/worker paths rely on (`--expose-gc`, `--input-type=commonjs --eval`).
 *
 * The suite itself runs under vitest/Node; the Bun leg simply spawns the
 * `bun` binary as a child, so no Bun test-runner migration is involved.
 * Without Bun on PATH (or with BUN_TEST_BIN pointing at nothing) the Bun leg
 * is skipped rather than failing — pinning the *shipped* Bun version belongs
 * to the standalone packaging acceptance, not this regression.
 *
 * 日本語
 * ランタイム境界（runtime boundary）に対する、同一フィクスチャを使ったランタイム横断の回帰テスト。
 *
 * 1 つのフィクスチャスクリプトを Node インタープリターと Bun（`bun` バイナリがある場合）の両方で
 * 子プロセスとして起動し、子の観測可能な振る舞いが一致することを検証する。対象は、stdio 上の
 * JSON のフレーミング（1 行 1 JSON）、終了コードの伝播、SIGTERM の処理、Node の IPC チャネル、
 * そしてエントリー/ワーカーの経路が依存するインタープリターのフラグ（`--expose-gc`、
 * `--input-type=commonjs --eval`）である。
 *
 * スイート自体は vitest/Node 上で動き、Bun 側は単に `bun` バイナリを子として起動するだけなので、
 * Bun のテストランナーへの移行は伴わない。PATH に Bun が無い（または BUN_TEST_BIN が何も指していない）
 * 場合、Bun 側は失敗ではなくスキップされる。*出荷する* Bun のバージョンの固定はスタンドアロン
 * パッケージングの受け入れテストの役割であり、この回帰テストの役割ではない。
 *
 * 【補足】このファイルの役割: Qwen Code は Node だけでなく Bun でビルドした単体バイナリとしても配布されうるため、
 * 子プロセスを起動する箇所（例: packages/cli/src/serve/managed-stdio-supervisor.ts の
 * `--input-type=commonjs --eval`、packages/cli/src/utils/processUtils.ts の `--expose-gc` 付き再起動）が
 * どちらのランタイムでも同じように動くことを保証する。Java でいえば「異なる JVM 実装で同じ挙動になるか」の互換テストに近い。
 */

import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// argv[2] contract: 'exit' (default) exits 0 after printing the identity
// line, 'exit:<code>' exits with that code, 'stay' keeps the event loop
// alive (for signal tests). A child with an IPC channel always stays alive.
//
// 日本語
// argv[2] の取り決め: 'exit'（既定）は識別情報の行を出力した後に 0 で終了し、'exit:<code>' はその
// コードで終了し、'stay' はイベントループを生かし続ける（シグナルのテスト用）。IPC チャネルを持つ子は常に生き続ける。
// 【補足】フィクスチャは文字列として一時ディレクトリの fixture.js に書き出され、node / bun で実行される。
// 出力する JSON 1 行（runtime・バージョン・process.send の有無・gc の型）が各テストの観測対象になる。
const fixtureSource = `
process.on('SIGTERM', () => {
  process.stdout.write(JSON.stringify({ got: 'SIGTERM' }) + '\\n');
  process.exit(0);
});
const runtime = process.isBun ? 'bun' : 'node';
process.stdout.write(
  JSON.stringify({
    runtime,
    bun: process.versions.bun ?? null,
    node: process.versions.node ?? null,
    hasSend: typeof process.send === 'function',
    gcType: typeof globalThis.gc,
  }) + '\\n',
);
if (typeof process.send === 'function') {
  process.on('message', (message) => {
    if (message && message.type === 'shutdown') process.exit(0);
    if (message && message.type === 'ping') {
      process.send({ type: 'pong', saw: message.type });
    }
  });
  process.send({ type: 'ready' });
}
const mode = process.argv[2] ?? 'exit';
if (mode === 'stay' || typeof process.send === 'function') {
  setInterval(() => {}, 1000);
} else {
  process.exit(Number(mode.replace('exit:', '')) || 0);
}
`;

// 【補足】`--eval` で直接評価させる 1 行スクリプト。ファイルを介さず実行できることの確認に使う。
const evalFixtureSource = `console.log(JSON.stringify({ eval: true, runtime: process.isBun ? 'bun' : 'node' }));`;

describe('runtime boundary: same fixture under node and bun', () => {
  let tempRoot: string;
  let fixturePath: string;
  // 【補足】bun が使えるかを describe 定義時に同期的に確認し、使える場合だけテスト対象ランタイムに 'bun' を加える。
  // runtimes 配列は下の it.each に渡され、ランタイムごとに同じテストが展開される。
  const bunBin = process.env['BUN_TEST_BIN'] ?? 'bun';
  const bunVersionResult = spawnSync(bunBin, ['--version'], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  const bunAvailable = bunVersionResult.status === 0;
  const bunVersion = bunVersionResult.stdout?.trim() ?? '';
  const runtimes: Array<'node' | 'bun'> = ['node'];
  if (bunAvailable) runtimes.push('bun');

  const interpreterFor = (runtime: 'node' | 'bun'): string =>
    runtime === 'bun'
      ? bunBin
      : (process.env['NODE_TEST_BIN'] ?? process.execPath);

  // 【補足】子プロセスの 'close' イベントを待つヘルパー。events.once() を AbortSignal.timeout で打ち切れるようにし、
  // 戻り値は [終了コード, シグナル名]。stdout/stderr のストリームエラーも child の 'error' に転送して、
  // once() が reject されるようにしている（転送しないとエラーが握りつぶされてタイムアウトまで待つことになる）。
  const waitForClose = (
    child: ReturnType<typeof spawn>,
    timeout = 5000,
  ): Promise<[number | null, string | null]> => {
    const onError = (error: Error) => child.emit('error', error);
    child.stdout?.on('error', onError);
    child.stderr?.on('error', onError);
    return once(child, 'close', { signal: AbortSignal.timeout(timeout) })
      .then(([code, signal]): [number | null, string | null] => [code, signal])
      .finally(() => {
        child.stdout?.off('error', onError);
        child.stderr?.off('error', onError);
      });
  };

  // 【補足】テスト後の後始末。まだ生きている子は SIGKILL で確実に止め、パイプと IPC チャネルを閉じる。
  // これが無いと子プロセスやハンドルが残り、vitest が終了しない・他テストに干渉するといった問題が起きる。
  const cleanupChild = async (
    child: ReturnType<typeof spawn>,
  ): Promise<void> => {
    try {
      if (
        child.pid !== undefined &&
        child.exitCode === null &&
        child.signalCode === null
      ) {
        const closed = waitForClose(child, 2000);
        child.kill('SIGKILL');
        await closed;
      }
    } finally {
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (child.connected) child.disconnect();
    }
  };

  // 【補足】子の stdout から改行区切りの行を集め、最初の完全な 1 行（識別情報の JSON）が揃った時点で resolve する。
  // チャンク（data イベント）は行の途中で切れることがあるため、末尾の未完成部分を pending に保持して次のチャンクと連結する。
  // 5 秒のタイムアウトや、行が出る前の close/エラーでは reject する。
  const collectIdentityLines = async (
    child: ReturnType<typeof spawn>,
  ): Promise<string[]> => {
    const lines: string[] = [];
    let pending = '';
    child.stdout!.setEncoding('utf8');
    return new Promise((resolve, reject) => {
      const done = (error?: Error) => {
        clearTimeout(timer);
        child.off('error', onError);
        child.stdout!.off('error', onError);
        child.stderr!.off('error', onError);
        child.stdout!.off('close', onClose);
        if (error) reject(error);
        else resolve(lines);
      };
      const onError = (error: Error) => done(error);
      const onClose = () =>
        done(new Error('Child closed before identity line'));
      const timer = setTimeout(
        () => done(new Error('Timed out waiting for child identity')),
        5000,
      );
      child.on('error', onError);
      child.stdout!.on('error', onError);
      child.stderr!.on('error', onError);
      child.stdout!.once('close', onClose);
      child.stdout!.on('data', (chunk: string) => {
        const complete = (pending + chunk).split('\n');
        pending = complete.pop() ?? '';
        for (const line of complete) {
          if (line.length > 0) lines.push(line);
        }
        if (lines.length > 0) done();
      });
    });
  };

  // 【補足】テストごとに一時ディレクトリを作ってフィクスチャを書き出し、終了後に削除する。
  beforeEach(() => {
    tempRoot = mkdtempSync(path.join(tmpdir(), 'runtime-boundary-test-'));
    fixturePath = path.join(tempRoot, 'fixture.js');
    writeFileSync(fixturePath, fixtureSource);
  });

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  // 【補足】it.each(runtimes) は配列の要素ごとに同じテストを生成する（'%s' がランタイム名に置換される）。
  // ここでは子が stdout に出す JSON から、実際に意図したランタイムで動いたことを確認する。
  it.each(runtimes)(
    '%s: reports runtime identity over the stdio protocol',
    { timeout: 30_000 },
    (runtime) => {
      const result = spawnSync(interpreterFor(runtime), [fixturePath], {
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(result.status).toBe(0);
      const parsed = JSON.parse(result.stdout.trim()) as {
        runtime: string;
        bun: string | null;
      };
      expect(parsed.runtime).toBe(runtime);
      if (runtime === 'bun') expect(parsed.bun).toBeTypeOf('string');
    },
  );

  it.each(runtimes)(
    '%s: propagates child exit codes',
    { timeout: 30_000 },
    (runtime) => {
      const result = spawnSync(
        interpreterFor(runtime),
        [fixturePath, 'exit:7'],
        { encoding: 'utf8', timeout: 30_000 },
      );
      expect(result.status).toBe(7);
    },
  );

  // 【補足】SIGTERM を送ると子のハンドラーが動き、{ got: 'SIGTERM' } を出力して正常終了（コード 0、シグナルなし）
  // することを確認する。Windows には POSIX シグナルが無いためスキップする。
  it.each(runtimes)(
    '%s: delivers SIGTERM to a handler and exits gracefully',
    { skip: process.platform === 'win32', timeout: 30_000 },
    async (runtime) => {
      const child = spawn(interpreterFor(runtime), [fixturePath, 'stay'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      try {
        const lines = await collectIdentityLines(child);
        const closed = waitForClose(child);
        child.kill('SIGTERM');
        const [exitCode, signal] = await closed;
        const termLine = lines.find((line) => line.includes('SIGTERM'));
        expect(termLine).toBeDefined();
        expect(JSON.parse(termLine!)).toEqual({ got: 'SIGTERM' });
        expect(exitCode).toBe(0);
        expect(signal).toBeNull();
      } finally {
        await cleanupChild(child);
      }
    },
  );

  // 【補足】stdio に 'ipc' を加えると親子間で child.send()/process.send() によるメッセージ通信ができる。
  // 子 'ready' → 親 'ping' → 子 'pong' → 親 'shutdown' → 子終了、という往復が Bun でも同じに動くかを確認する。
  it.each(runtimes)(
    '%s: round-trips messages over the Node IPC channel',
    { timeout: 30_000 },
    async (runtime) => {
      const child = spawn(interpreterFor(runtime), [fixturePath, 'stay'], {
        stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      });
      try {
        const types: string[] = [];
        const closed = waitForClose(child);
        child.on('message', (message) => {
          const type = (message as { type?: string }).type ?? '';
          types.push(type);
          if (type === 'ready') child.send({ type: 'ping' });
          if (type === 'pong') child.send({ type: 'shutdown' });
        });
        const [exitCode, signal] = await closed;
        expect(types).toEqual(['ready', 'pong']);
        expect(exitCode).toBe(0);
        expect(signal).toBeNull();
      } finally {
        await cleanupChild(child);
      }
    },
  );

  // 【補足】--expose-gc を付けると globalThis.gc が関数として使える。CLI のエントリーは
  // メモリ管理のためにこのフラグ付きで子を再起動するので、その前提が成り立つことを確認する。
  it.each(runtimes)(
    '%s: exposes gc under --expose-gc (entry child contract)',
    { timeout: 30_000 },
    (runtime) => {
      const result = spawnSync(
        interpreterFor(runtime),
        ['--expose-gc', fixturePath],
        { encoding: 'utf8', timeout: 30_000 },
      );
      expect(result.status).toBe(0);
      const identity = JSON.parse(result.stdout.trim()) as { gcType: string };
      expect(identity.gcType).toBe('function');
    },
  );

  // 【補足】フックのスーパーバイザーなどが使う「CommonJS としてスクリプト文字列を直接評価する」起動方法の確認。
  it.each(runtimes)(
    '%s: runs --input-type=commonjs --eval (hook supervisor contract)',
    { timeout: 30_000 },
    (runtime) => {
      const result = spawnSync(
        interpreterFor(runtime),
        ['--input-type=commonjs', '--eval', evalFixtureSource],
        { encoding: 'utf8', timeout: 30_000 },
      );
      expect(result.status).toBe(0);
      const parsed = JSON.parse(result.stdout.trim()) as {
        eval: boolean;
        runtime: string;
      };
      expect(parsed).toEqual({ eval: true, runtime });
    },
  );

  // 【補足】Bun 側が実際に実行されたことと、そのバージョンをログに残すためのテスト（Bun が無ければスキップ）。
  it.skipIf(!bunAvailable)(
    `bun leg records interpreter version: ${bunVersion || 'unavailable'}`,
    { timeout: 30_000 },
    () => {
      expect(bunVersion).toMatch(/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/);
      process.stdout.write(
        `[runtime-boundary] bun leg ran with bun ${bunVersion}\n`,
      );
    },
  );
});
