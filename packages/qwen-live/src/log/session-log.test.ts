/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionLog } from './session-log.js';

// 【補足】このファイルの役割: SessionLog（log/session-log.ts）のテスト。
// SessionLog は 1 回の Live 通話（セッション）中のイベントを JSON Lines 形式（1 行 1 JSON）で
// <directory>/<liveSessionId>.jsonl に追記するロガー。ここでは行の形式、権限、サイズ超過時のローテーション、
// close 後や書き込み失敗後でも例外を投げないこと（通話本体を落とさないため）を検証する。
// 実ディスクの一時ディレクトリを使い、afterEach でまとめて削除する。

// 【補足】ログ 1 行の形。ts=時刻、seq=通し番号（単調増加）、type=イベント種別、payload=任意のデータ。
interface LoggedLine {
  ts: number;
  seq: number;
  type: string;
  payload: Record<string, unknown>;
}

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'qwen-live-log-'));
  temporaryDirectories.push(directory);
  return directory;
}

// 【補足】.jsonl ファイルを読み、空行を除いた各行を JSON として解析して返すヘルパー。
async function readLines(path: string): Promise<LoggedLine[]> {
  const raw = await readFile(path, 'utf8');
  return raw
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as LoggedLine);
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('SessionLog', () => {
  // 【補足】now を注入して時刻を固定し、各イベントが 1 行ずつ {ts, seq, type, payload} で書かれること、
  // seq が 1 から単調増加すること、ファイル名が <liveSessionId>.jsonl であることを確認する。
  // close() はバッファを書き出し終えるまで待つ Promise なので、await してから読む。
  it('writes one JSON line per event with ts, monotonic seq, type, and payload', async () => {
    const base = await temporaryDirectory();
    let tick = 100;
    const log = new SessionLog({
      directory: join(base, 'logs'),
      liveSessionId: 'live_test',
      now: () => tick,
    });

    log.write('session.start', { liveSessionId: 'live_test' });
    tick = 250;
    log.write('tool.call', { name: 'start_job' });
    tick = 400;
    log.write('session.end', {});
    await log.close();

    expect(log.filePath).toBe(join(base, 'logs', 'live_test.jsonl'));
    const lines = await readLines(log.filePath);
    expect(lines).toEqual([
      {
        ts: 100,
        seq: 1,
        type: 'session.start',
        payload: { liveSessionId: 'live_test' },
      },
      { ts: 250, seq: 2, type: 'tool.call', payload: { name: 'start_job' } },
      { ts: 400, seq: 3, type: 'session.end', payload: {} },
    ]);
    const sequences = lines.map((line) => line.seq);
    expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
  });

  // 【補足】ログには会話内容が含まれるため、ディレクトリは 0700、ファイルは 0600（所有者のみ）で作ることを確認する。
  // 存在しない入れ子ディレクトリ（nested/logs）も自動作成される。Windows では権限ビットを確認しない。
  it('creates a 0700 directory and a 0600 log file', async () => {
    const base = await temporaryDirectory();
    const directory = join(base, 'nested', 'logs');
    const log = new SessionLog({ directory, liveSessionId: 'live_modes' });

    log.write('session.start', {});
    await log.close();

    if (process.platform !== 'win32') {
      expect((await stat(directory)).mode & 0o777).toBe(0o700);
      expect((await stat(log.filePath)).mode & 0o777).toBe(0o600);
    }
    await expect(readFile(log.filePath, 'utf8')).resolves.toContain(
      'session.start',
    );
  });

  // 【補足】ファイルが maxBytes を超えそうになったら、現在のファイルを .1 にリネームし、新しいファイルに書き続ける
  // （ローテーション）。ログが無制限に肥大化しないための仕組み。seq はファイルをまたいでも通し番号のまま（3）。
  it('rotates to a .1 file past maxBytes and keeps writing to a fresh file', async () => {
    const base = await temporaryDirectory();
    const log = new SessionLog({
      directory: base,
      liveSessionId: 'live_rotate',
      maxBytes: 250,
      now: () => 1,
    });

    // Two ~100-byte lines fit; the third overflows and triggers rotation.
    // 約 100 バイトの行は 2 行までは収まり、3 行目で上限（250 バイト）を超えてローテーションが起きる。
    log.write('backend.event', { marker: 'first', filler: 'x'.repeat(20) });
    log.write('backend.event', { marker: 'second', filler: 'x'.repeat(20) });
    log.write('backend.event', { marker: 'third', filler: 'x'.repeat(20) });
    await log.close();

    const rotatedPath = `${log.filePath}.1`;
    // The rotated-out stream flushes its remaining buffer asynchronously
    // after the rename; poll until both files hold their final content.
    //
    // 日本語
    // ローテーションで切り離された古いストリームは、リネーム後に残りのバッファを非同期で書き出す。
    // そのため、両ファイルが最終的な内容になるまでポーリングして待つ。
    // 【補足】vi.waitFor はコールバックが例外を投げなくなるまで（またはタイムアウトまで）繰り返し実行する。
    await vi.waitFor(async () => {
      const rotated = await readLines(rotatedPath);
      expect(rotated.map((line) => line.payload['marker'])).toEqual([
        'first',
        'second',
      ]);
      const current = await readLines(log.filePath);
      expect(current.map((line) => line.payload['marker'])).toEqual(['third']);
      expect(current[0]?.seq).toBe(3);
    });
  });

  // 【補足】close() 後に write() されても例外を投げず、何もしない（no-op）ことを確認する。
  // 通話終了処理の順序次第で遅れてイベントが届くことがあるため。
  it('does not throw when written after close', async () => {
    const base = await temporaryDirectory();
    const log = new SessionLog({ directory: base, liveSessionId: 'live_late' });

    log.write('session.start', {});
    await log.close();

    // close() is terminal: a late write must not silently reopen a stream
    // whose buffer would be lost at process.exit. Deleting the file first
    // proves the write was a no-op rather than a reopen.
    //
    // 日本語
    // close() は終端状態。遅れて来た write でストリームを黙って開き直してはいけない
    // （開き直したストリームのバッファは process.exit 時に失われるため）。
    // 先にファイルを削除しておくことで、write が開き直しではなく no-op だったことを証明する
    // （開き直していればファイルが再作成され ENOENT にならない）。
    await rm(log.filePath);
    expect(() => {
      log.write('session.end', {});
    }).not.toThrow();
    await expect(stat(log.filePath)).rejects.toMatchObject({ code: 'ENOENT' });
    await log.close();
  });

  // 【補足】書き込みに 1 度でも失敗したら、以後は黙ってすべてを捨てるモードに切り替わることを確認する。
  // ログ機能の不具合で通話本体を止めないための設計。ここでは循環参照オブジェクトで JSON.stringify を失敗させる。
  it('flips to silent no-op mode after a write failure', async () => {
    const base = await temporaryDirectory();
    const log = new SessionLog({
      directory: base,
      liveSessionId: 'live_fail',
    });
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;

    // JSON.stringify throws on the circular payload; the log must swallow it.
    // 循環参照を含む payload では JSON.stringify が例外を投げるが、ログ側で握りつぶさなければならない。
    expect(() => {
      log.write('error', circular);
    }).not.toThrow();
    // Every later write is silently dropped.
    // 以降の書き込みはすべて黙って捨てられる（そのためファイル自体が作られず、最後の stat は失敗する）。
    expect(() => {
      log.write('session.start', {});
    }).not.toThrow();
    await log.close();

    await expect(stat(log.filePath)).rejects.toThrow();
  });
});
