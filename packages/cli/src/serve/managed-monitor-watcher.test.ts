/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-monitor-watcher.ts の ManagedMonitorWatcher
// （Managed Runtime ワーカー上で Monitor の監視コマンドを起動し、stdout を行単位の「観測」に変換する層）のテスト。
// 実際のプロセス起動を担う ManagedChildRunSupervisor をモック（rig() 内の supervisor）に差し替え、
// supervisor に渡された起動仕様（ChildRunSpawnSpec）の onOutput を直接呼んで出力を流し込むことで、
// 行分割・マルチバイト文字の扱い・終了通知・停止処理を検証する。

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import type {
  ChildRunSpawnSpec,
  ManagedChildRunProcess,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-supervisor.js';
import { getShellConfiguration } from '@qwen-code/qwen-code-core/utils/shell-utils.js';
import { ManagedMonitorWatcher } from './managed-monitor-watcher.js';

// 【補足】supervisor.start() が返す偽プロセス。pid を固定値 7373 にし、terminate() に渡された
// 猶予時間（graceMs）を terminateCalls に記録して、停止時の引数を後で検証できるようにする。
// 戻り値型の `A & { ... }` は交差型（両方のメンバーを持つ型）で、テスト用の追加プロパティを足している。
function fakeProcess(unitName: string): ManagedChildRunProcess & {
  child: ChildProcess;
  terminateCalls: Array<number | undefined>;
} {
  const child = new EventEmitter() as ChildProcess;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  child.stdout = stdout as ChildProcess['stdout'];
  child.stderr = stderr as ChildProcess['stderr'];
  (child as unknown as { pid: number }).pid = 7373;
  const terminateCalls: Array<number | undefined> = [];
  const process = {
    unitName,
    child,
    terminateCalls,
    async terminate(graceMs?: number) {
      terminateCalls.push(graceMs);
      return { exitCode: 0, exitSignal: null };
    },
  };
  return process as unknown as ManagedChildRunProcess & {
    child: ChildProcess;
    terminateCalls: Array<number | undefined>;
  };
}

// 【補足】テストの共通セットアップ（rig＝仕掛け一式）。
// - supervisor.start は vi.fn() のスパイで、受け取った起動仕様を spec.given に保存する
// - supervisor.failure をセットすると start() がその例外で失敗する（起動失敗の再現用）
// - lines / exits は watcher のコールバックが受け取った行と終了通知（failed フラグ）を貯める配列
// `as unknown as never` はモックを本物の型に無理やり合わせるためのキャスト（テスト専用の手法）。
function rig() {
  const spec: { given?: ChildRunSpawnSpec } = {};
  const process = fakeProcess('qwen-mon-unit');
  const supervisor = {
    spec,
    process,
    failure: undefined as Error | undefined,
    start: vi.fn(async (given: ChildRunSpawnSpec) => {
      spec.given = given;
      if (supervisor.failure !== undefined) throw supervisor.failure;
      return supervisor.process;
    }),
  };
  const watcher = new ManagedMonitorWatcher(supervisor as unknown as never);
  const lines: string[] = [];
  const exits: boolean[] = [];
  return { supervisor, process, watcher, lines, exits };
}

describe('ManagedMonitorWatcher', () => {
  // 【補足】command が無い監視要求は起動前に拒否されることを検証する。
  it('refuses a watch without a command', async () => {
    const { watcher } = rig();
    await expect(
      watcher.start(
        {},
        () => {},
        () => {},
      ),
    ).rejects.toThrow('watch names no command');
  });

  // 【補足】指定したユニット名・作業ディレクトリで、OS 既定のシェル（getShellConfiguration() の
  // 実行ファイルと引数接頭辞。例: bash -c）経由でコマンドを起動するよう supervisor に依頼すること、
  // 返されるハンドルの receipt（起動の受領証）に pid などが入ることを検証する。
  it('spawns under the identity unit through the supervisor', async () => {
    const { supervisor, watcher, lines, exits } = rig();
    const handle = await watcher.start(
      { command: 'tail -f build.log' },
      (line) => lines.push(line),
      (failed) => exits.push(failed),
      { unitName: 'qwen-mon-watch-1', cwd: '/workspace' },
    );
    const shell = getShellConfiguration();
    expect(supervisor.spec.given).toMatchObject({
      unitName: 'qwen-mon-watch-1',
      executable: shell.executable,
      args: [...shell.argsPrefix, 'tail -f build.log'],
      cwd: '/workspace',
    });
    expect(handle.receipt).toMatchObject({
      unitName: 'qwen-mon-watch-1',
      pid: 7373,
      started: true,
    });
    expect(exits).toEqual([]);
  });

  // 【補足】出力チャンクは行の途中で切れて届くことがある。チャンクをまたいだ行を正しく連結し、
  // 改行で区切った行だけを通知し、終了時に残った末尾（改行なし）も 1 行として吐き出すことを検証する。
  // stderr は観測行にならない。exits の [false] は「正常な終了（失敗ではない）」を意味する。
  it('splits observations on line boundaries and flushes the tail at exit', async () => {
    const { supervisor, process, watcher, lines, exits } = rig();
    await watcher.start(
      { command: 'du -sh .' },
      (line) => lines.push(line),
      (failed) => exits.push(failed),
    );
    const onOutput = supervisor.spec.given!.onOutput;
    onOutput('stdout', Buffer.from('first par'));
    onOutput('stdout', Buffer.from('tial\nsecond\nthird-partial'));
    onOutput('stderr', Buffer.from('never an observation\n'));
    expect(lines).toEqual(['first partial', 'second']);
    process.child.emit('exit', 0, null);
    expect(lines).toEqual(['first partial', 'second', 'third-partial']);
    expect(exits).toEqual([false]);
  });

  // 【補足】UTF-8 で 3 バイトの文字「中」を 2 バイト + 1 バイトに分割して送り、
  // 文字化けせずに 1 文字として復元されること（rune＝1 文字を壊さない）を検証する。
  // 併せて onChunk（永続キャプチャ用の生データ受け口）には stdout/stderr とも
  // 加工なしのバイト列がそのまま届くことを確認する。
  it('keeps a rune intact across chunk ends and the capture byte-exact', async () => {
    const { supervisor, process, watcher, lines, exits } = rig();
    const chunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    await watcher.start(
      { command: 'du -sh .' },
      (line) => lines.push(line),
      (failed) => exits.push(failed),
      {
        unitName: 'qwen-mon-watch-1',
        onChunk: (stream, chunk) => {
          if (stream === 'stdout') chunks.push(chunk);
          else stderrChunks.push(chunk);
        },
      },
    );
    const onOutput = supervisor.spec.given!.onOutput;
    const cjk = Buffer.from('中');
    onOutput(
      'stdout',
      Buffer.concat([Buffer.from('first\n\n'), cjk.subarray(0, 2)]),
    );
    onOutput('stdout', Buffer.concat([cjk.subarray(2), Buffer.from('\nlast')]));
    onOutput('stderr', Buffer.from('du: cannot read\n'));
    process.child.emit('exit', 0, null);
    // Observation lines drop blanks like the Legacy emit path does; the
    // raw-hunk stream reproduces the command's stdout byte for byte, and
    // the durable capture keeps stderr too rather than sealing a discard.
    //
    // 日本語
    // 観測行は Legacy の通知経路と同様に空行を落とす。一方、生チャンク（raw hunk）のストリームは
    // コマンドの stdout をバイト単位でそのまま再現し、永続キャプチャは stderr も
    // 捨てずに保持する（「破棄した」状態で確定させない）。
    expect(lines).toEqual(['first', '中', 'last']);
    expect(Buffer.concat(chunks).toString()).toBe('first\n\n中\nlast');
    expect(Buffer.concat(stderrChunks).toString()).toBe('du: cannot read\n');
    expect(exits).toEqual([false]);
  });

  // 【補足】リスナー登録より前にプロセスが既に終了していた（child.exitCode が設定済み）場合でも、
  // 'exit' イベントを待ち続けて監視が終わらない、ということにならないことを検証する。
  // setImmediate を 1 回待つのは、終了処理が次のイベントループで非同期に走るため。
  // 最後に exitCode を null に戻しているのは後片付け。
  it('still ends a watch that exited before its listeners attached', async () => {
    const { supervisor, process, watcher, lines, exits } = rig();
    (process.child as unknown as { exitCode: number | null }).exitCode = 0;
    await watcher.start(
      { command: 'echo before; exit 7' },
      (line) => lines.push(line),
      (failed) => exits.push(failed),
    );
    supervisor.spec.given!.onOutput('stdout', Buffer.from('before'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(lines).toEqual(['before']);
    expect(exits).toEqual([false]);
    (process.child as unknown as { exitCode: number | null }).exitCode = null;
  });

  // 【補足】改行のない 4097 バイトの出力（上限 4096 を超える不完全行）は観測行として通知されず
  // 破棄されることを検証する。巨大な 1 行でメモリを使い切るのを防ぐための上限。
  it('drops a partial line beyond the Legacy cap', async () => {
    const { supervisor, process, watcher, lines, exits } = rig();
    await watcher.start(
      { command: 'du -sh .' },
      (line) => lines.push(line),
      (failed) => exits.push(failed),
    );
    const onOutput = supervisor.spec.given!.onOutput;
    onOutput('stdout', Buffer.alloc(4097, 0x61));
    process.child.emit('exit', 0, null);
    expect(lines).toEqual([]);
    expect(exits).toEqual([false]);
  });

  // 【補足】子プロセスの 'error' イベント（起動失敗など）は failed=true の終了として通知されることを検証する。
  it('reports a spawn-level error as a failed watch', async () => {
    const { process, watcher, exits } = rig();
    await watcher.start(
      { command: 'du -sh .' },
      () => {},
      (failed) => exits.push(failed),
    );
    process.child.emit('error', new Error('spawn blew up'));
    expect(exits).toEqual([true]);
  });

  // 【補足】supervisor がユニット（cgroup への所属）を証明できず start() が失敗した場合、
  // watcher.start() もその例外で失敗し、onExit は呼ばれない（起動していないので終了もない）ことを検証する。
  it('rejects the start when the supervisor cannot prove the unit', async () => {
    const { supervisor, watcher, exits } = rig();
    supervisor.failure = new Error('could not prove membership');
    await expect(
      watcher.start(
        { command: 'du -sh .' },
        () => {},
        (failed) => exits.push(failed),
      ),
    ).rejects.toThrow('could not prove membership');
    expect(exits).toEqual([]);
  });

  // 【補足】ハンドルの terminate() は supervisor 側の terminate() に 5 秒（5_000ms）の猶予付きで委譲する
  // ことを検証する。終了の証拠判定は supervisor のルールに任せるため、自前で kill しない。
  // 5_000 の _ は数値の桁区切り（Java の 5_000 と同じ）。
  it('terminates through the supervisor evidence rules', async () => {
    const { process, watcher } = rig();
    const handle = await watcher.start(
      { command: 'du -sh .' },
      () => {},
      () => {},
    );
    await handle.terminate();
    expect(process.terminateCalls).toEqual([5_000]);
  });
});
