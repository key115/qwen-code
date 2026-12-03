/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RUNTIME_STATUS_SCHEMA_VERSION,
  clearRuntimeStatus,
  readRuntimeStatus,
  writeRuntimeStatus,
} from './runtimeStatus.js';
import { readProcStartToken } from './process-liveness.js';
import * as processLiveness from './process-liveness.js';

// 【補足】このファイルの役割: runtimeStatus.ts（runtime.json サイドカーの書き込み・読み込み・削除）の単体テスト。
// runtime.json は「このセッションを今どのプロセス（pid、プロセス開始トークン proc_start、ホスト名など）が
// 動かしているか」を外部へ知らせるファイルで、対話 UI 起動時や Config.startNewSession() から書かれ、
// `qwen sessions` 系のコマンドなどが生存確認に読む。Config 経由の結合テストは runtimeStatus.config.test.ts にある。
// 検証の観点:
//   1. writeRuntimeStatus: 期待するフィールド（snake_case）で原子的（atomic）に書くこと、.tmp を残さないこと
//   2. readRuntimeStatus: 壊れた・型が違う・未知のスキーマのファイルは例外ではなく null を返すこと
//   3. clearRuntimeStatus: 何度呼んでもエラーにならない（冪等）こと

// 【補足】node:fs/promises の readFile だけをスパイ可能なモックに差し替える。
// 中身は本物の readFile をそのまま呼ぶ（mockImplementation(actual.readFile)）ので動作は変わらず、
// 「どんな引数で呼ばれたか」だけを検証できる（下の 'passes the caller signal to the file read' で使用）。
// vi.mock のファクトリーはファイル先頭に巻き上げ（hoist）られて import より先に実行されるため、
// そこから参照する変数は vi.hoisted() で作っておく必要がある。
const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn<typeof import('node:fs/promises').readFile>(),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  fsMocks.readFile.mockImplementation(actual.readFile);
  return { ...actual, readFile: fsMocks.readFile };
});

let tmpDir: string;

beforeEach(async () => {
  fsMocks.readFile.mockClear();
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'qwen-runtime-status-'));
});

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

const targetPath = () => path.join(tmpDir, 'runtime.json');

describe('writeRuntimeStatus', () => {
  it('writes the expected fields', async () => {
    const written = await writeRuntimeStatus(targetPath(), {
      sessionId: '11111111-2222-3333-4444-555555555555',
      workDir: '/work/dir',
      pid: 4242,
      qwenVersion: '0.15.3',
    });
    expect(written).toBe(targetPath());

    const data = JSON.parse(await readFile(targetPath(), 'utf-8'));
    expect(data.pid).toBe(4242);
    expect(data.session_id).toBe('11111111-2222-3333-4444-555555555555');
    expect(data.work_dir).toBe('/work/dir');
    expect(data.schema_version).toBe(RUNTIME_STATUS_SCHEMA_VERSION);
    expect(typeof data.hostname).toBe('string');
    expect(data.hostname.length).toBeGreaterThan(0);
    expect(typeof data.started_at).toBe('number');
    expect(data.qwen_version).toBe('0.15.3');
  });

  // 【補足】pid を省略すると現在のプロセスの pid と、その開始トークン（pid 再利用を見分けるための値）が書かれることを確認する。
  it('defaults pid to process.pid and qwen_version to null', async () => {
    await writeRuntimeStatus(targetPath(), {
      sessionId: 'abc',
      workDir: '/w',
    });
    const data = JSON.parse(await readFile(targetPath(), 'utf-8'));
    expect(data.pid).toBe(process.pid);
    expect(data.proc_start).toBe(readProcStartToken(process.pid));
    expect(data.qwen_version).toBeNull();
  });

  // 【補足】Linux では /proc から開始トークンを読むが、一時的に失敗することがあるため 1 回だけ再試行する仕様。
  // spyOn で 1 回目は null、2 回目は値を返すようにして、再試行後の値が書かれることを確認する。
  it.skipIf(process.platform !== 'linux')(
    'retries the process start token once when the first read fails',
    async () => {
      const spy = vi
        .spyOn(processLiveness, 'readProcStartToken')
        .mockReturnValueOnce(null)
        .mockReturnValueOnce('deadbeef:9999');
      try {
        await writeRuntimeStatus(targetPath(), {
          sessionId: 'abc',
          workDir: '/w',
          pid: 4242,
        });

        const data = JSON.parse(await readFile(targetPath(), 'utf-8'));
        expect(data.proc_start).toBe('deadbeef:9999');
        expect(spy).toHaveBeenCalledTimes(2);
      } finally {
        spy.mockRestore();
      }
    },
  );

  it('round-trips an explicit process start token', async () => {
    await writeRuntimeStatus(targetPath(), {
      sessionId: 'abc',
      workDir: '/w',
      pid: 4242,
      procStart: 'boot-id:1234',
    });

    const status = await readRuntimeStatus(targetPath());
    expect(status?.procStart).toBe('boot-id:1234');
  });

  // 【補足】書き込みは「一時ファイル（.tmp）に書いてから rename」で原子的に行うため、成功後に .tmp が残らないことを確認する。
  // これにより読み手が書きかけの JSON を読んでしまうことを防ぐ。
  it('leaves no .tmp leftovers on success', async () => {
    await writeRuntimeStatus(targetPath(), {
      sessionId: 'abc',
      workDir: '/w',
      pid: 1,
    });
    const entries = await readdir(tmpDir);
    expect(entries.filter((e) => e.endsWith('.tmp'))).toEqual([]);
  });

  it('creates the parent directory on demand', async () => {
    const nested = path.join(tmpDir, 'a', 'b', 'runtime.json');
    await writeRuntimeStatus(nested, { sessionId: 'abc', workDir: '/w' });
    const data = JSON.parse(await readFile(nested, 'utf-8'));
    expect(data.session_id).toBe('abc');
  });

  // 【補足】/resume などで同じセッションを別プロセスが引き継いだ場合、pid が上書きされることを確認する。
  it('atomically overwrites the previous PID on resume', async () => {
    await writeRuntimeStatus(targetPath(), {
      sessionId: 'abc',
      workDir: '/w',
      pid: 1000,
    });
    const first = await readRuntimeStatus(targetPath());
    expect(first?.pid).toBe(1000);

    await writeRuntimeStatus(targetPath(), {
      sessionId: 'abc',
      workDir: '/w',
      pid: 2000,
    });
    const second = await readRuntimeStatus(targetPath());
    expect(second?.pid).toBe(2000);
  });

  // 【補足】中国語などの非 ASCII 文字を含むパスやセッション ID が UTF-8 のまま保存・復元されることを確認する
  // （\uXXXX にエスケープされず生のバイトで書かれることも検証している）。
  it('preserves non-ASCII characters in path components and session ids', async () => {
    await writeRuntimeStatus(targetPath(), {
      sessionId: '中文-uuid-aaa',
      workDir: 'D:/项目/我的-app',
      pid: 7777,
    });
    const status = await readRuntimeStatus(targetPath());
    expect(status?.sessionId).toBe('中文-uuid-aaa');
    expect(status?.workDir).toBe('D:/项目/我的-app');
    const rawBytes = await readFile(targetPath());
    expect(rawBytes.includes(Buffer.from('中文', 'utf-8'))).toBe(true);
  });
});

// 【補足】読み込み側のテスト。外部プロセスが書いたファイルを読むため、壊れたデータに対して頑健（null を返す）であることが重要。
describe('readRuntimeStatus', () => {
  // 【補足】すでに中断済みの AbortSignal を渡すと、null ではなく中断理由（reason）そのもので reject されることを確認する。
  // 「ファイルが無い」と「呼び出し側がキャンセルした」を区別できるようにするため。
  it('propagates the caller abort reason', async () => {
    const controller = new AbortController();
    const reason = new Error('runtime status read cancelled');
    controller.abort(reason);

    await expect(
      readRuntimeStatus(targetPath(), { signal: controller.signal }),
    ).rejects.toBe(reason);
  });

  // 【補足】AbortSignal が実際の readFile 呼び出しまで渡されることを、上で用意した fsMocks で確認する。
  it('passes the caller signal to the file read', async () => {
    await writeRuntimeStatus(targetPath(), {
      sessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      workDir: '/some/where',
      pid: 99,
    });
    const controller = new AbortController();

    await readRuntimeStatus(targetPath(), { signal: controller.signal });

    expect(fsMocks.readFile).toHaveBeenLastCalledWith(targetPath(), {
      encoding: 'utf-8',
      signal: controller.signal,
    });
  });

  it('round-trips a written record', async () => {
    await writeRuntimeStatus(targetPath(), {
      sessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      workDir: '/some/where',
      pid: 99,
      procStart: 'boot-id:test',
      qwenVersion: '0.15.3',
    });
    const status = await readRuntimeStatus(targetPath());
    expect(status).not.toBeNull();
    expect(status!.pid).toBe(99);
    expect(status!.procStart).toBe('boot-id:test');
    expect(status!.sessionId).toBe('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    expect(status!.workDir).toBe('/some/where');
    expect(status!.schemaVersion).toBe(RUNTIME_STATUS_SCHEMA_VERSION);
    expect(status!.qwenVersion).toBe('0.15.3');
  });

  // 【補足】以下は「ファイルが無い・JSON でない・スキーマバージョンが未知・各フィールドの型が違う」場合に
  // 例外を投げず null を返すことの確認。ファイル上のキーは snake_case（session_id など）、戻り値は camelCase になる。
  it('returns null when the file is missing', async () => {
    expect(await readRuntimeStatus(targetPath())).toBeNull();
  });

  it('returns null on malformed JSON', async () => {
    await writeFile(targetPath(), 'not-json', 'utf-8');
    expect(await readRuntimeStatus(targetPath())).toBeNull();
  });

  it('returns null on an unknown schema version', async () => {
    await writeFile(
      targetPath(),
      JSON.stringify({
        schema_version: RUNTIME_STATUS_SCHEMA_VERSION + 99,
        pid: 1,
        session_id: 'x',
        work_dir: '/w',
        hostname: 'h',
        started_at: 0,
        qwen_version: null,
      }),
      'utf-8',
    );
    expect(await readRuntimeStatus(targetPath())).toBeNull();
  });

  it('returns null when session_id has the wrong type', async () => {
    await writeFile(
      targetPath(),
      JSON.stringify({
        schema_version: RUNTIME_STATUS_SCHEMA_VERSION,
        pid: 1,
        session_id: null,
        work_dir: '/w',
        hostname: 'h',
        started_at: 0,
        qwen_version: null,
      }),
      'utf-8',
    );
    expect(await readRuntimeStatus(targetPath())).toBeNull();
  });

  it('returns null when pid is a string', async () => {
    await writeFile(
      targetPath(),
      JSON.stringify({
        schema_version: RUNTIME_STATUS_SCHEMA_VERSION,
        pid: '1234',
        session_id: 'abc',
        work_dir: '/w',
        hostname: 'h',
        started_at: 0,
        qwen_version: null,
      }),
      'utf-8',
    );
    expect(await readRuntimeStatus(targetPath())).toBeNull();
  });

  it('returns null when proc_start has the wrong type', async () => {
    await writeFile(
      targetPath(),
      JSON.stringify({
        schema_version: RUNTIME_STATUS_SCHEMA_VERSION,
        pid: 1,
        proc_start: 42,
        session_id: 'abc',
        work_dir: '/w',
        hostname: 'h',
        started_at: 0,
        qwen_version: null,
      }),
      'utf-8',
    );
    expect(await readRuntimeStatus(targetPath())).toBeNull();
  });

  it('returns null when work_dir is an array', async () => {
    await writeFile(
      targetPath(),
      JSON.stringify({
        schema_version: RUNTIME_STATUS_SCHEMA_VERSION,
        pid: 1,
        session_id: 'abc',
        work_dir: ['/', 'w'],
        hostname: 'h',
        started_at: 0,
        qwen_version: null,
      }),
      'utf-8',
    );
    expect(await readRuntimeStatus(targetPath())).toBeNull();
  });

  it('returns null on an array root payload', async () => {
    await writeFile(targetPath(), JSON.stringify([1, 2, 3]), 'utf-8');
    expect(await readRuntimeStatus(targetPath())).toBeNull();
  });

  // 【補足】古いバージョンが書いた proc_start の無いファイルも、null 扱いで読めること（後方互換）を確認する。
  it('reads a legacy record without proc_start', async () => {
    await writeFile(
      targetPath(),
      JSON.stringify({
        schema_version: RUNTIME_STATUS_SCHEMA_VERSION,
        pid: 1,
        session_id: 'abc',
        work_dir: '/w',
        hostname: 'h',
        started_at: 0,
        qwen_version: null,
      }),
      'utf-8',
    );

    await expect(readRuntimeStatus(targetPath())).resolves.toMatchObject({
      pid: 1,
      procStart: null,
      sessionId: 'abc',
    });
  });

  // 【補足】pid_ns は PID 名前空間（コンテナごとに pid 番号が独立する Linux の仕組み）の識別子。
  // 別コンテナの同じ pid 番号を同一プロセスと誤認しないために記録する【推測】。
  it('round-trips the pid_ns field', async () => {
    await writeRuntimeStatus(targetPath(), {
      sessionId: 'abc',
      workDir: '/w',
      pid: 99,
      procStart: 'boot-id:test',
      pidNs: 4026531836,
    });
    const status = await readRuntimeStatus(targetPath());
    expect(status!.pidNs).toBe(4026531836);
  });

  it('reads a legacy record without pid_ns as null', async () => {
    await writeFile(
      targetPath(),
      JSON.stringify({
        schema_version: RUNTIME_STATUS_SCHEMA_VERSION,
        pid: 1,
        proc_start: 'boot-id:test',
        session_id: 'abc',
        work_dir: '/w',
        hostname: 'h',
        started_at: 0,
        qwen_version: null,
      }),
      'utf-8',
    );
    await expect(readRuntimeStatus(targetPath())).resolves.toMatchObject({
      pidNs: null,
    });
  });

  it('returns null when pid_ns has the wrong type', async () => {
    await writeFile(
      targetPath(),
      JSON.stringify({
        schema_version: RUNTIME_STATUS_SCHEMA_VERSION,
        pid: 1,
        pid_ns: '4026531836',
        session_id: 'abc',
        work_dir: '/w',
        hostname: 'h',
        started_at: 0,
        qwen_version: null,
      }),
      'utf-8',
    );
    expect(await readRuntimeStatus(targetPath())).toBeNull();
  });

  it('returns null when proc_start is an empty string', async () => {
    // An empty token would always mismatch the current token and judge a live
    // session dead; it must be rejected as malformed instead.
    //
    // 日本語
    // 空のトークンは現在のトークンと常に一致せず、生きているセッションを死んでいると判定してしまう。
    // そのため、代わりに不正な形式として拒否しなければならない。
    await writeFile(
      targetPath(),
      JSON.stringify({
        schema_version: RUNTIME_STATUS_SCHEMA_VERSION,
        pid: 1,
        proc_start: '',
        session_id: 'abc',
        work_dir: '/w',
        hostname: 'h',
        started_at: 0,
        qwen_version: null,
      }),
      'utf-8',
    );
    expect(await readRuntimeStatus(targetPath())).toBeNull();
  });

  it('returns null on invalid UTF-8 bytes', async () => {
    // Truncated multi-byte sequence
    // 途中で切れたマルチバイト文字列（不正な UTF-8）
    await writeFile(targetPath(), Buffer.from([0xff, 0xfe, 0x20, 0x67]));
    expect(await readRuntimeStatus(targetPath())).toBeNull();
  });
});

// 【補足】削除側のテスト。ファイルやディレクトリが無くてもエラーにならない（冪等）ことを確認する。
// 終了処理やセッション切り替えで何度呼ばれても安全である必要があるため。
describe('clearRuntimeStatus', () => {
  it('removes an existing file', async () => {
    await writeRuntimeStatus(targetPath(), {
      sessionId: 'abc',
      workDir: '/w',
      pid: 1,
    });
    await clearRuntimeStatus(targetPath());
    expect(await readRuntimeStatus(targetPath())).toBeNull();
  });

  it('is idempotent on a missing file', async () => {
    await clearRuntimeStatus(targetPath());
    await writeRuntimeStatus(targetPath(), {
      sessionId: 'abc',
      workDir: '/w',
      pid: 1,
    });
    await clearRuntimeStatus(targetPath());
    await clearRuntimeStatus(targetPath());
  });

  it('does not throw on a non-existent directory', async () => {
    await clearRuntimeStatus(path.join(tmpDir, 'does-not-exist', 'r.json'));
  });
});

describe('same-PID session swap', () => {
  // Models the /clear, /reset, /new and /resume flow: same PID transitions
  // from session A to session B. The old sidecar must be removed before the
  // new one is written so external observers can't double-claim the PID.
  //
  // 日本語
  // /clear、/reset、/new、/resume の流れを模す: 同じ PID がセッション A からセッション B へ移る。
  // 外部の観測者が同じ PID を 2 つのセッションに二重に割り当てて見てしまわないよう、
  // 新しいサイドカーを書く前に古いサイドカーを削除しなければならない。
  it('clears the old sidecar before writing the new one', async () => {
    const oldPath = path.join(tmpDir, 'session-a.runtime.json');
    const newPath = path.join(tmpDir, 'session-b.runtime.json');
    await writeRuntimeStatus(oldPath, {
      sessionId: 'session-a',
      workDir: '/w',
      pid: 4242,
      qwenVersion: '0.0.0-test',
    });
    expect(await readRuntimeStatus(oldPath)).not.toBeNull();

    await clearRuntimeStatus(oldPath);
    await writeRuntimeStatus(newPath, {
      sessionId: 'session-b',
      workDir: '/w',
      pid: 4242,
      qwenVersion: '0.0.0-test',
    });

    expect(await readRuntimeStatus(oldPath)).toBeNull();
    const after = await readRuntimeStatus(newPath);
    expect(after?.sessionId).toBe('session-b');
    expect(after?.pid).toBe(4242);
  });
});
