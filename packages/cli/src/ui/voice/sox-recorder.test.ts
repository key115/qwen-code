/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// 【補足】このファイルの役割: sox-recorder.ts（外部コマンド SoX `sox` を子プロセスで起動して録音する録音器）のテスト。
// voice-recorder.ts の createVoiceRecorder() で、ネイティブ録音が使えないときのフォールバックとして使われる。
// 録音器は一時ディレクトリに WAV ファイルを書かせ、停止時（SIGINT 送信 → プロセス終了）にそのファイルを読んで返す。
// 子プロセス生成（node:child_process の spawn）とファイル操作（node:fs/promises）をモックし、
// 実際に sox を起動せずに引数・終了コード・エラーメッセージ・一時ディレクトリの後始末を検証する。

// 【補足】vi.mock() のファクトリは import より先に実行されるため、参照するモックは vi.hoisted() で先に作る。
// ESM ではモジュールの default エクスポートと名前付きエクスポートの両方から参照され得るので、両方にモックを入れている。
const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  mkdtemp: vi.fn(),
  readFile: vi.fn(),
  rm: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  default: { spawn: mocks.spawn },
  spawn: mocks.spawn,
}));

vi.mock('node:fs/promises', () => ({
  default: {
    mkdtemp: mocks.mkdtemp,
    readFile: mocks.readFile,
    rm: mocks.rm,
  },
  mkdtemp: mocks.mkdtemp,
  readFile: mocks.readFile,
  rm: mocks.rm,
}));

import { createSoxRecorder } from './sox-recorder.js';

// 【補足】ChildProcess の代わりに使う偽オブジェクト。EventEmitter を継承しているので、
// テストから emit('spawn') / emit('close', code) / emit('error', err) でプロセスのイベントを再現できる。
class FakeChildProcess extends EventEmitter {
  stderr = new EventEmitter();
  kill = vi.fn();
}

// 【補足】録音開始ヘルパー。start() は内部で一時ディレクトリ作成（await）→ spawn → 'spawn' イベント待ちを行う。
// 1. start() を呼ぶ（Promise.resolve で同期/非同期どちらの戻り値でも Promise に揃える）
// 2. マイクロタスクを 1 回進めて、mkdtemp の後の spawn まで実行させる
// 3. spawn が返した偽プロセス（mock.results の最後）に 'spawn' を発火し、起動成功を伝える
// 4. start() の完了を待ってから偽プロセスを返す
async function startRecorder(recorder: ReturnType<typeof createSoxRecorder>) {
  const startPromise = Promise.resolve(recorder.start());
  await Promise.resolve();
  const child = mocks.spawn.mock.results.at(-1)?.value as FakeChildProcess;
  child.emit('spawn');
  await startPromise;
  return child;
}

describe('createSoxRecorder', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】sox を `-d`（既定の入力デバイス）・16kHz・モノラル・16bit で起動し、停止時に SIGINT を送ること、
  // プロセス終了後に WAV ファイルの中身を返し、一時ディレクトリを削除することを確認する。
  it('records mono 16k wav audio with sox and returns the file bytes', async () => {
    const child = new FakeChildProcess();
    mocks.spawn.mockReturnValue(child);
    mocks.mkdtemp.mockResolvedValue('/tmp/qwen-voice-abc');
    mocks.readFile.mockResolvedValue(Buffer.from([1, 2, 3]));

    const recorder = createSoxRecorder();
    await startRecorder(recorder);

    expect(mocks.spawn).toHaveBeenCalledWith('sox', [
      '-d',
      '-r',
      '16000',
      '-c',
      '1',
      '-b',
      '16',
      path.join('/tmp/qwen-voice-abc', 'recording.wav'),
    ]);
    const stopPromise = recorder.stop();
    expect(child.kill).toHaveBeenCalledWith('SIGINT');
    child.emit('close', 0);

    await expect(stopPromise).resolves.toEqual({
      data: Buffer.from([1, 2, 3]),
      mimeType: 'audio/wav',
    });
    expect(mocks.rm).toHaveBeenCalledWith('/tmp/qwen-voice-abc', {
      recursive: true,
      force: true,
    });
  });

  // 【補足】stop() を呼ぶ前に sox が異常終了していた場合、stop() が永遠に待たずにすぐ reject することを確認する。
  // Promise.race で setTimeout(0) の 'pending' と競わせ、即座に 'rejected:...' になるかを判定している。
  it('rejects promptly when sox closed before stop is requested', async () => {
    const child = new FakeChildProcess();
    mocks.spawn.mockReturnValue(child);
    mocks.mkdtemp.mockResolvedValue('/tmp/qwen-voice-abc');

    const recorder = createSoxRecorder();
    await startRecorder(recorder);
    child.emit('close', 1);

    const stopResult = Promise.race([
      recorder.stop().then(
        () => 'resolved',
        (error: unknown) =>
          error instanceof Error ? `rejected:${error.message}` : 'rejected',
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 0)),
    ]);

    await expect(stopResult).resolves.toMatch(/^rejected:/);
    expect(mocks.rm).toHaveBeenCalledWith('/tmp/qwen-voice-abc', {
      recursive: true,
      force: true,
    });
  });

  it('includes sox stderr when recording fails', async () => {
    const child = new FakeChildProcess();
    mocks.spawn.mockReturnValue(child);
    mocks.mkdtemp.mockResolvedValue('/tmp/qwen-voice-abc');

    const recorder = createSoxRecorder();
    await startRecorder(recorder);
    child.stderr.emit('data', Buffer.from('permission denied\n'));
    child.emit('close', 2);

    await expect(recorder.stop()).rejects.toThrow(
      'Voice recorder failed with exit code 2: permission denied.',
    );
  });

  // 【補足】stderr を無制限にためるとメモリやエラー表示が肥大化するため、4096 文字で打ち切ることを確認する。
  it('caps captured sox stderr used in failure messages', async () => {
    const child = new FakeChildProcess();
    mocks.spawn.mockReturnValue(child);
    mocks.mkdtemp.mockResolvedValue('/tmp/qwen-voice-abc');

    const recorder = createSoxRecorder();
    await startRecorder(recorder);
    child.stderr.emit('data', Buffer.from('x'.repeat(5000)));
    child.emit('close', 2);

    await expect(recorder.stop()).rejects.toThrow(
      `Voice recorder failed with exit code 2: ${'x'.repeat(4096)}.`,
    );
  });

  // 【補足】sox が未インストール（spawn が ENOENT エラー）の場合は、インストールを促す分かりやすい
  // メッセージで start() が失敗し、一時ディレクトリも削除されることを確認する。
  it('explains how to fix a missing sox executable', async () => {
    const child = new FakeChildProcess();
    mocks.spawn.mockReturnValue(child);
    mocks.mkdtemp.mockResolvedValue('/tmp/qwen-voice-abc');

    const recorder = createSoxRecorder();
    const startPromise = Promise.resolve(recorder.start());
    const startResult = startPromise.then(
      () => 'resolved',
      (error: unknown) =>
        error instanceof Error ? `rejected:${error.message}` : 'rejected',
    );
    await Promise.resolve();
    const error = Object.assign(new Error('spawn sox ENOENT'), {
      code: 'ENOENT',
    });
    child.emit('error', error);

    await expect(startResult).resolves.toBe(
      'rejected:SoX is not installed or not on PATH. Install SoX and try again.',
    );
    expect(mocks.rm).toHaveBeenCalledWith('/tmp/qwen-voice-abc', {
      recursive: true,
      force: true,
    });
  });
});
