/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Entry } from '../../protocol/transcript/entry.js';
import {
  AppendChannel,
  nodeTranscriptFileSystem,
  type TranscriptCommitEntry,
  type TranscriptFileSystem,
} from './append-channel.js';

// 【補足】このファイルの役割: AppendChannel（append-channel.ts）の単体テスト。
// AppendChannel は「1 つの transcript ファイル（JSONL）への追記を、受け付け順どおりに直列化して書く」低レベル部品。
// セッション管理や重複排除は持たず、上位の WriterCoordinator（append-coordinator.ts）/ TranscriptStore（store.ts）から使われる。
// 主な仕組み:
//   - append(): エントリを待ち行列に積み、flushIntervalMs ごと（0 なら即時）にまとめて（バッチで）書く
//   - barrier(): それまでに受け付けた追記がすべて完了するまで待つ
//   - withExclusiveRead(): 追記の順番の中に「読み取り検証」を割り込ませる（resume 時の最終確認用）
//   - 書き込み失敗時は、途中まで書いたバイトを truncate で巻き戻し（rollback）、次の追記をきれいにやり直せるようにする
//   - commitObserver: 物理書き込みが成功したエントリだけを通知する（ミラー出力などに使う）
// テストでは実ファイルシステム（一時ディレクトリ）を使い、fileSystem オプションで appendFile/open/mkdir を差し替えて
// ディスクフル（ENOSPC）や権限エラーなどの障害を注入する。
//
// 【補足】テストごとに作る一時ディレクトリ。afterEach でまとめて削除する。
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

// 【補足】一時ディレクトリ配下の nested/session.jsonl のパスを返す。nested ディレクトリは未作成のままにして、
// AppendChannel が親ディレクトリを自動作成（mkdir）することも併せて確認できるようにしている。
async function createFilePath(): Promise<string> {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), 'transcript-append-channel-'),
  );
  tempDirs.push(directory);
  return path.join(directory, 'nested', 'session.jsonl');
}

// 【補足】最小のエントリ（セッションのカスタムタイトル）を作るヘルパー。値だけ変えて順序確認の目印に使う。
function title(value: string): Entry {
  return {
    type: 'custom-title',
    sessionId: 'session-1',
    customTitle: value,
  };
}

// 【補足】ファイルを読んで JSONL を Entry 配列に戻す検証用ヘルパー（空行は除外）。
async function readEntries(filePath: string): Promise<Entry[]> {
  const content = await fs.readFile(filePath, 'utf8');
  return content
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Entry);
}

describe('AppendChannel', () => {
  // 【補足】withExclusiveRead の順序保証: 先に受け付けた 'before' の書き込み完了後に検証コールバックが走り、
  // コールバック実行中は後から受け付けた 'after' が書かれないことを確認する。
  // gate（手動で resolve する Promise）でコールバックを途中で止め、その間のファイル内容を観察するのがポイント。
  // flushIntervalMs を 60 秒にしてタイマーによる自動フラッシュを起こさず、順序を明示的に制御している。
  it('orders final resume validation after prior appends and before later appends', async () => {
    const filePath = await createFilePath();
    const channel = new AppendChannel({ filePath, flushIntervalMs: 60_000 });
    const before = channel.append([title('before')]);
    let releaseValidation!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseValidation = resolve;
    });
    const validation = channel.withExclusiveRead(async () => {
      expect(await readEntries(filePath)).toEqual([title('before')]);
      started();
      await gate;
      return 'accepted';
    });
    const after = channel.append([title('after')]);
    const barrier = channel.barrier();
    await entered;
    expect(await readEntries(filePath)).toEqual([title('before')]);
    releaseValidation();
    expect(await validation).toBe('accepted');
    await Promise.all([before, after, barrier]);
    expect(await readEntries(filePath)).toEqual([
      title('before'),
      title('after'),
    ]);
    await channel.close();
  });

  // 【補足】先行する追記が失敗した場合、検証コールバックはそれを飛び越えて実行されず、同じエラーで reject される
  // （失敗した書き込みを無視して resume を成立させると、履歴が欠けたまま再開してしまうため）。
  // ただしチャネル自体は壊れたままにならず、障害が解消すれば後続の追記は成功することも確認する。
  it('does not accept resume past a failed prior append and permits later writes', async () => {
    const filePath = await createFilePath();
    const failure = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    let denyAppend = true;
    const channel = new AppendChannel({
      filePath,
      flushIntervalMs: 60_000,
      fileSystem: {
        ...nodeTranscriptFileSystem,
        appendFile: async (...args) => {
          if (denyAppend) throw failure;
          await nodeTranscriptFileSystem.appendFile(...args);
        },
      },
    });
    const before = channel.append([title('before')]);
    let accepted = false;
    const validation = channel.withExclusiveRead(async () => {
      accepted = true;
    });
    await expect(before).rejects.toBe(failure);
    await expect(validation).rejects.toBe(failure);
    expect(accepted).toBe(false);
    denyAppend = false;
    const retry = channel.append([title('retry')]);
    await channel.barrier();
    await retry;
    await channel.close();
    expect(await readEntries(filePath)).toEqual([title('retry')]);
  });

  // 【補足】検証コールバック側が失敗しても、チャネルは「失敗状態（poisoned）」にならず、前後の追記は普通に書けることを確認する。
  it('does not poison the append domain when final resume validation fails', async () => {
    const filePath = await createFilePath();
    const channel = new AppendChannel({ filePath, flushIntervalMs: 60_000 });
    const before = channel.append([title('before')]);
    const failure = new Error('snapshot changed');
    await expect(
      channel.withExclusiveRead(async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    await before;
    const after = channel.append([title('after')]);
    await channel.barrier();
    await after;
    expect(await readEntries(filePath)).toEqual([
      title('before'),
      title('after'),
    ]);
    await channel.close();
  });

  // 【補足】複数回の append がまとめて書かれても、受け付け順（first → second → third）が保たれることを確認する。
  it('batches accepted entries and preserves submission order', async () => {
    const filePath = await createFilePath();
    const channel = new AppendChannel({ filePath, flushIntervalMs: 60_000 });

    const first = channel.append([title('first')]);
    const second = channel.append([title('second'), title('third')]);
    await channel.barrier();
    await Promise.all([first, second]);

    expect(await readEntries(filePath)).toMatchObject([
      { customTitle: 'first' },
      { customTitle: 'second' },
      { customTitle: 'third' },
    ]);
  });

  // 【補足】既存ファイルの最終行に改行が無い場合、追記前に改行を補い、2 つのレコードが 1 行に連結されないことを確認する。
  it('repairs a missing LF before appending a new complete record', async () => {
    const filePath = await createFilePath();
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, JSON.stringify(title('existing')), 'utf8');
    const channel = new AppendChannel({ filePath, flushIntervalMs: 0 });

    await channel.append([title('appended')]);
    await channel.close();

    expect(await readEntries(filePath)).toMatchObject([
      { customTitle: 'existing' },
      { customTitle: 'appended' },
    ]);
  });

  // 【補足】mkdir 直後に（他プロセスなどで）ディレクトリが消える競合を模擬する。
  // 初回作成時の ENOENT は 1 回だけ再試行して成功すること（mkdir が 2 回呼ばれる）を確認する。
  it('retries first creation once when the directory disappears after mkdir', async () => {
    const filePath = await createFilePath();
    let mkdirCalls = 0;
    const channel = new AppendChannel({
      filePath,
      flushIntervalMs: 0,
      fileSystem: {
        ...nodeTranscriptFileSystem,
        mkdir: async (directoryPath, options) => {
          await nodeTranscriptFileSystem.mkdir(directoryPath, options);
          if (++mkdirCalls === 1) {
            await fs.rm(directoryPath, { recursive: true });
          }
        },
      },
    });

    await channel.append([title('first')]);
    await channel.close();

    expect(mkdirCalls).toBe(2);
    expect(await readEntries(filePath)).toEqual([title('first')]);
  });

  // 【補足】ディレクトリが毎回消える場合、再試行は上限（2 回）で打ち切って ENOENT で失敗させる（無限ループ防止）。
  // その後、状況が回復すれば同じチャネルで新しい追記ができることも確認する。
  it('bounds first-creation ENOENT retries and permits a later submission', async () => {
    const filePath = await createFilePath();
    let removeDirectory = true;
    let mkdirCalls = 0;
    const channel = new AppendChannel({
      filePath,
      flushIntervalMs: 60_000,
      fileSystem: {
        ...nodeTranscriptFileSystem,
        mkdir: async (directoryPath, options) => {
          mkdirCalls++;
          await nodeTranscriptFileSystem.mkdir(directoryPath, options);
          if (removeDirectory) {
            await fs.rm(directoryPath, { recursive: true });
          }
        },
      },
    });

    const failedAppend = channel.append([title('failed')]);
    const failedBarrier = channel.barrier();
    await expect(failedAppend).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(failedBarrier).rejects.toMatchObject({ code: 'ENOENT' });
    expect(mkdirCalls).toBe(2);

    removeDirectory = false;
    const retry = channel.append([title('retry')]);
    await channel.barrier();
    await retry;
    await channel.close();
    expect(await readEntries(filePath)).toEqual([title('retry')]);
  });

  // 【補足】書き込み途中でディレクトリが一時的にリネーム（退避）されたケース。
  // 失敗中に勝手にディレクトリを作り直して空のファイルを作ってはいけない（既存履歴が別の場所に残っているため）。
  // ディレクトリが戻った後は、既存の履歴の続きに追記されることを確認する。
  it('preserves history and submission order after the original directory is restored', async () => {
    const filePath = await createFilePath();
    const channel = new AppendChannel({ filePath, flushIntervalMs: 60_000 });
    const first = channel.append([title('existing')]);
    await channel.barrier();
    await first;

    const directoryPath = path.dirname(filePath);
    const backupPath = `${directoryPath}-backup`;
    await fs.rename(directoryPath, backupPath);
    const failedAppend = channel.append([title('failed')]);
    const failedBarrier = channel.barrier();
    await expect(failedAppend).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(failedBarrier).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(directoryPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });

    await fs.rename(backupPath, directoryPath);
    const second = channel.append([title('second')]);
    const third = channel.append([title('third')]);
    await channel.barrier();
    await Promise.all([second, third]);
    await channel.close();

    expect(await readEntries(filePath)).toEqual([
      title('existing'),
      title('second'),
      title('third'),
    ]);
  });

  // 【補足】ファイル自体が削除された場合は、新しく追記したレコードだけで作り直す（ディレクトリは存在するので再作成してよい）。
  it('recreates a missing transcript with only newly appended records', async () => {
    const filePath = await createFilePath();
    const channel = new AppendChannel({ filePath, flushIntervalMs: 0 });
    await channel.append([title('existing')]);
    await fs.unlink(filePath);

    await channel.append([title('continued')]);
    await channel.append([title('next')]);
    await channel.close();
    expect(await readEntries(filePath)).toEqual([
      title('continued'),
      title('next'),
    ]);
  });

  // 【補足】ファイルを open した後、追記直前にファイルが消えた場合はそのバッチを ENOENT で失敗させ、
  // commitObserver にも通知しない（実際に永続化されていないため）。次の追記では作り直されて成功する。
  it('rejects a batch if its transcript disappears after opening and permits a later append', async () => {
    const filePath = await createFilePath();
    let removeBeforeAppend = false;
    const committed: TranscriptCommitEntry[] = [];
    const channel = new AppendChannel({
      filePath,
      flushIntervalMs: 0,
      fileSystem: {
        ...nodeTranscriptFileSystem,
        appendFile: async (...args) => {
          if (removeBeforeAppend) {
            removeBeforeAppend = false;
            await fs.unlink(args[0]);
          }
          await nodeTranscriptFileSystem.appendFile(...args);
        },
      },
      commitObserver: (_committedPath, entries) => {
        committed.push(...entries);
      },
    });
    await channel.append([title('existing')]);
    removeBeforeAppend = true;

    await expect(channel.append([title('failed')])).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(committed).toEqual([title('existing')]);
    await expect(fs.access(filePath)).rejects.toMatchObject({ code: 'ENOENT' });

    await channel.append([title('retry')]);
    await channel.close();
    expect(await readEntries(filePath)).toEqual([title('retry')]);
    expect(committed).toEqual([title('existing'), title('retry')]);
  });

  // 【補足】maxBatchBytes（1 回の書き込みのサイズ上限）より大きい 1 エントリ（3MB の summary）も分割せず
  // 単独のバッチとして丸ごと書く。1 行の JSON を途中で分割すると壊れたレコードになるため。
  it('writes an entry larger than maxBatchBytes as its own complete batch', async () => {
    const filePath = await createFilePath();
    const channel = new AppendChannel({
      filePath,
      flushIntervalMs: 0,
      maxBatchBytes: 128,
    });
    const largeSummary: Entry = {
      type: 'summary',
      leafUuid: 'leaf-1',
      summary: 'x'.repeat(3 * 1024 * 1024),
    };

    await channel.append([title('before'), largeSummary, title('after')]);
    await channel.close();

    const entries = await readEntries(filePath);
    expect(entries).toHaveLength(3);
    expect(entries[1]).toEqual(largeSummary);
  });

  // 【補足】maxBatchBytes=1 で 1 エントリごとに物理書き込みが分かれても、commitObserver への通知は
  // 1 回の append 呼び出し単位（全チャンク成功後にまとめて 1 回）であることを確認する。
  it('publishes the whole append batch only after every chunk succeeds', async () => {
    const filePath = await createFilePath();
    const commits: Array<{
      filePath: string;
      entries: readonly TranscriptCommitEntry[];
    }> = [];
    const channel = new AppendChannel({
      filePath,
      flushIntervalMs: 0,
      maxBatchBytes: 1,
      commitObserver: (committedPath, entries) => {
        commits.push({ filePath: committedPath, entries });
      },
    });
    const entries = [title('first'), title('second'), title('third')];

    await channel.append(entries);
    await channel.close();

    expect(commits).toEqual([{ filePath, entries }]);
  });

  // 【補足】3 エントリの append のうち 2 回目の物理書き込みで失敗した場合、1 つ目（書けていた分）も含めて
  // バッチ全体を巻き戻す（all-or-nothing）。ファイルは空、commitObserver も未通知のまま。
  // 呼び出し元は同じ 3 件で再試行でき、重複なく書けることを確認する。
  it('rolls back the entire failed batch and permits a clean retry', async () => {
    const filePath = await createFilePath();
    let appendCalls = 0;
    const committed: TranscriptCommitEntry[] = [];
    const injectedFailure = Object.assign(new Error('disk full'), {
      code: 'ENOSPC',
    });
    const fileSystem: TranscriptFileSystem = {
      ...nodeTranscriptFileSystem,
      appendFile: async (targetPath, data, options) => {
        appendCalls++;
        if (appendCalls === 2) {
          throw injectedFailure;
        }
        await nodeTranscriptFileSystem.appendFile(targetPath, data, options);
      },
    };
    const channel = new AppendChannel({
      filePath,
      flushIntervalMs: 60_000,
      maxBatchBytes: 1,
      fileSystem,
      commitObserver: (_committedPath, entries) => {
        committed.push(...entries);
      },
    });

    const append = channel.append([
      title('durable'),
      title('failed'),
      title('not-attempted'),
    ]);
    const barrier = channel.barrier();

    await expect(append).rejects.toBe(injectedFailure);
    await expect(barrier).rejects.toBe(injectedFailure);
    expect(await readEntries(filePath)).toEqual([]);
    expect(committed).toEqual([]);
    const retry = channel.append([
      title('durable'),
      title('failed'),
      title('not-attempted'),
    ]);
    await channel.barrier();
    await retry;
    expect(await readEntries(filePath)).toEqual([
      title('durable'),
      title('failed'),
      title('not-attempted'),
    ]);
    await channel.close();
  });

  it.each([
    'ENOSPC',
    'EDQUOT',
    'EACCES',
    'EPERM',
    'EROFS',
    'EBUSY',
    'ETXTBSY',
    'EBADF',
  ])(
    // 【補足】it.each: 配列の各エラーコードごとに同じテストを繰り返す（%s にコードが入る）。
    // 容量不足・権限・ビジー系の「回復可能なストレージ障害」で、末尾 9 バイトを欠いた中途半端な書き込みが起きた場合に、
    // その部分を truncate で消して元の内容に戻すこと、2 回連続で失敗しても既存履歴が壊れないこと、
    // 回復後は正しく追記・通知されることを確認する。
    'removes a partially written batch on %s and preserves prior history',
    async (code) => {
      const filePath = await createFilePath();
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const original = `${JSON.stringify(title('original'))}\n`;
      await fs.writeFile(filePath, original);
      const committed: TranscriptCommitEntry[] = [];
      let full = true;
      const failure = Object.assign(new Error(`${code}: write failed`), {
        code,
        syscall: 'write',
      });
      const channel = new AppendChannel({
        filePath,
        flushIntervalMs: 0,
        fileSystem: {
          ...nodeTranscriptFileSystem,
          appendFile: async (target, bytes, options) => {
            if (full) {
              await fs.appendFile(target, bytes.subarray(0, bytes.length - 9));
              throw failure;
            }
            await fs.appendFile(target, bytes, options);
          },
        },
        commitObserver: (_committedPath, entries) => {
          committed.push(...entries);
        },
      });
      for (let i = 0; i < 2; i++) {
        await expect(channel.append([title('retry')])).rejects.toBe(failure);
        expect(await fs.readFile(filePath, 'utf8')).toBe(original);
        expect(committed).toEqual([]);
      }
      full = false;
      await channel.append([title('retry')]);
      await channel.append([title('next')]);
      await channel.close();
      expect(await readEntries(filePath)).toEqual([
        title('original'),
        title('retry'),
        title('next'),
      ]);
      expect(committed).toEqual([title('retry'), title('next')]);
    },
  );

  // 【補足】（テスト名の訳）EBADF でファイルクローズが失敗した後も同じチャネルで再試行でき、履歴を保持し、バッチを二重に確定しない。
  // データ自体は書けたがクローズで失敗するケース。Proxy でファイルハンドルの close だけを差し替えて失敗を注入している
  // （Proxy は Java の動的プロキシに近く、プロパティ取得 get を横取りできる）。
  // 失敗した append は reject され commitObserver にも通知されないが、ファイルには 'retry' が既に残る。
  // 再試行した 'retry' は重複して書かれず、このとき初めて通知されることを確認する。
  it('EBADF 关闭失败后允许同通道重试，保留历史且不重复确认批次', async () => {
    const filePath = await createFilePath();
    const committed: TranscriptCommitEntry[] = [];
    const failure = Object.assign(
      new Error('EBADF: bad file descriptor, close'),
      {
        code: 'EBADF',
        syscall: 'close',
      },
    );
    let failClose = false;
    const channel = new AppendChannel({
      filePath,
      flushIntervalMs: 0,
      fileSystem: {
        ...nodeTranscriptFileSystem,
        open: async (...args) => {
          const handle = await nodeTranscriptFileSystem.open(...args);
          return new Proxy(handle, {
            get(target, property) {
              if (property === 'close') {
                return async () => {
                  await target.close();
                  if (failClose) {
                    failClose = false;
                    throw failure;
                  }
                };
              }
              const value = Reflect.get(target, property, target);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
        },
      },
      commitObserver: (_committedPath, entries) => {
        committed.push(...entries);
      },
    });
    await channel.append([title('original')]);
    failClose = true;
    await expect(channel.append([title('retry')])).rejects.toBe(failure);
    expect(await readEntries(filePath)).toEqual([
      title('original'),
      title('retry'),
    ]);
    expect(committed).toEqual([title('original')]);

    await channel.append([title('retry')]);
    await channel.close();
    expect(await readEntries(filePath)).toEqual([
      title('original'),
      title('retry'),
    ]);
    expect(committed).toEqual([title('original'), title('retry')]);
  });

  it.each(['ENOSPC', 'EPERM', 'EBUSY', 'ETXTBSY'])(
    // 【補足】書き込み失敗後の巻き戻し（ftruncate）自体も失敗したケース。巻き戻し未完了のまま次の書き込みをすると
    // 壊れた行の後ろに追記してしまうため、次の append はまず巻き戻しを再試行し、それも失敗すれば新しい書き込みをせず
    // 巻き戻しのエラーで reject する（appendCalls が 1 のまま）。障害解消後は巻き戻し → 追記の順で回復する。
    'retries a %s rollback failure before new writes or commit notifications',
    async (code) => {
      const filePath = await createFilePath();
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const original = `${JSON.stringify(title('original'))}\n`;
      await fs.writeFile(filePath, original);
      let blocked = true;
      let appendCalls = 0;
      const committed: TranscriptCommitEntry[] = [];
      const failure = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      const rollbackFailure = Object.assign(new Error('truncate failed'), {
        code,
        syscall: 'ftruncate',
      });
      const channel = new AppendChannel({
        filePath,
        flushIntervalMs: 0,
        fileSystem: {
          ...nodeTranscriptFileSystem,
          open: async (...args) => {
            const handle = await nodeTranscriptFileSystem.open(...args);
            return new Proxy(handle, {
              get(target, property) {
                if (property === 'truncate')
                  return async (length: number) => {
                    if (blocked) throw rollbackFailure;
                    await target.truncate(length);
                  };
                const value = Reflect.get(target, property, target);
                return typeof value === 'function' ? value.bind(target) : value;
              },
            });
          },
          appendFile: async (target, bytes, options) => {
            appendCalls++;
            if (blocked) {
              await fs.appendFile(target, bytes.subarray(0, 13));
              throw failure;
            }
            expect(await fs.readFile(target, 'utf8')).toBe(original);
            await fs.appendFile(target, bytes, options);
          },
        },
        commitObserver: (_committedPath, entries) => {
          committed.push(...entries);
        },
      });
      await expect(channel.append([title('retry')])).rejects.toBe(failure);
      const partial = await fs.readFile(filePath, 'utf8');
      expect(partial).toBe(
        original + JSON.stringify(title('retry')).slice(0, 13),
      );
      await expect(channel.append([title('still blocked')])).rejects.toBe(
        rollbackFailure,
      );
      expect(await fs.readFile(filePath, 'utf8')).toBe(partial);
      expect(appendCalls).toBe(1);
      expect(committed).toEqual([]);
      blocked = false;
      await channel.append([title('retry')]);
      await channel.close();
      expect(await readEntries(filePath)).toEqual([
        title('original'),
        title('retry'),
      ]);
      expect(committed).toEqual([title('retry')]);
    },
  );

  // 【補足】前回のプロセスが途中で落ちて、最終行が不完全（JSON が閉じていない・UTF-8 の多バイト文字が途中で切れている）な
  // ファイルを開き直した場合、完全な行（original）は残し、不完全な末尾だけを削ってから追記することを確認する。
  it('repairs only an incomplete final record after reopening', async () => {
    const filePath = await createFilePath();
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const original = `${JSON.stringify(title('original'))}\n`;
    // Include a multi-byte character split halfway through its encoding.
    // 多バイト文字（'中' は UTF-8 で 3 バイト）をエンコードの途中で切った状態を含める。
    await fs.writeFile(
      filePath,
      Buffer.concat([
        Buffer.from(original + '{"customTitle":"'),
        Buffer.from('中').subarray(0, 2),
      ]),
    );
    const channel = new AppendChannel({ filePath, flushIntervalMs: 0 });
    await channel.append([title('next')]);
    await channel.close();
    expect(await fs.readFile(filePath, 'utf8')).toBe(
      original + JSON.stringify(title('next')) + '\n',
    );
  });

  it.each(['{"customTitle":"partial', '\u0000\u0000'])(
    // 【補足】Windows では追記モード（O_APPEND）で開いたハンドルは truncate できない（EPERM）。
    // その制約を Proxy で再現し、不完全な末尾（途中までの JSON や NUL バイト）がある場合でも、
    // 別の方法（書き込み可能なハンドルを開き直す等）で修復して追記できることを確認する。%j は値を JSON 形式でテスト名に埋め込む書式。
    'recovers an incomplete tail with Windows append-handle permissions (%j)',
    async (suffix) => {
      const filePath = await createFilePath();
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const original = `${JSON.stringify(title('original'))}\n`;
      await fs.writeFile(filePath, original + suffix);
      const channel = new AppendChannel({
        filePath,
        flushIntervalMs: 0,
        fileSystem: {
          ...nodeTranscriptFileSystem,
          open: async (targetPath, flags, mode) => {
            const handle = await nodeTranscriptFileSystem.open(
              targetPath,
              flags,
              mode,
            );
            // Windows append handles lack FILE_WRITE_DATA, even with read access.
            // Windows の追記ハンドルは、読み取り権限があっても FILE_WRITE_DATA 権限を持たない（＝truncate できない）。
            const appendOnly =
              typeof flags === 'number'
                ? (flags & fsConstants.O_APPEND) !== 0
                : flags.startsWith('a');
            return new Proxy(handle, {
              get(target, property) {
                if (property === 'truncate' && appendOnly) {
                  return async () => {
                    throw Object.assign(
                      new Error('EPERM: operation not permitted, ftruncate'),
                      {
                        code: 'EPERM',
                        errno: -4048,
                        syscall: 'ftruncate',
                      },
                    );
                  };
                }
                const value = Reflect.get(target, property, target);
                return typeof value === 'function' ? value.bind(target) : value;
              },
            });
          },
        },
      });

      try {
        await channel.append([title('recovered')]);
        await channel.append([title('continued')]);
        expect(await readEntries(filePath)).toEqual([
          title('original'),
          title('recovered'),
          title('continued'),
        ]);
      } finally {
        await channel.close().catch(() => undefined);
      }
    },
  );

  // 【補足】失敗した書き込みの間に別の書き手（他プロセス）がデータを追記していた場合、巻き戻しでそれを消してはいけない。
  // 「自分が書こうとした分」と一致しないので巻き戻しを拒否し、'refusing to discard unrelated data' エラーで次の追記を止める。
  it('does not roll back bytes appended by another writer', async () => {
    const filePath = await createFilePath();
    const foreign = `${JSON.stringify(title('other writer'))}\n`;
    const failure = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    const channel = new AppendChannel({
      filePath,
      flushIntervalMs: 0,
      fileSystem: {
        ...nodeTranscriptFileSystem,
        appendFile: async (target) => {
          await fs.appendFile(target, foreign);
          throw failure;
        },
      },
    });
    await expect(channel.append([title('ours')])).rejects.toBe(failure);
    await expect(channel.append([title('next')])).rejects.toThrow(
      'refusing to discard unrelated data',
    );
    expect(await fs.readFile(filePath, 'utf8')).toBe(foreign);
  });

  // 【補足】EIO（I/O エラー）のような回復不能な障害ではチャネルを失敗状態にし、以降の append は即座に（同期的に）throw する（fail-stop）。
  // 原因不明の障害で書き続けるとファイルを壊しかねないため。
  it('keeps non-storage failures fail-stop', async () => {
    const filePath = await createFilePath();
    const failure = Object.assign(new Error('I/O failure'), { code: 'EIO' });
    const channel = new AppendChannel({
      filePath,
      flushIntervalMs: 0,
      fileSystem: {
        ...nodeTranscriptFileSystem,
        appendFile: async () => {
          throw failure;
        },
      },
    });
    await expect(channel.append([title('failed')])).rejects.toBe(failure);
    expect(() => channel.append([title('next')])).toThrow(failure);
  });

  it.each(
    ['EACCES', 'EPERM', 'EROFS', 'EBUSY', 'ETXTBSY'].flatMap((code) =>
      [false, true].map((existing) => ({ code, existing })),
    ),
  )(
    // 【補足】ファイルを open する段階で権限・ビジー系のエラーが続いた場合のテスト。$code / $existing はオブジェクト引数の値がテスト名に入る書式。
    // flatMap でエラーコード × 既存ファイルの有無 の全組み合わせを生成している。
    // open で失敗した場合は何も書いていないので、既存ファイルは不変・新規ならファイルは作られないこと、
    // 連続で失敗しても同じチャネルで回復後に順序どおり書けることを確認する。
    'retries consecutive $code denials on the same channel (existing=$existing)',
    async ({ code, existing }) => {
      const filePath = await createFilePath();
      let deny = false;
      let deniedOpens = 0;
      const failure = Object.assign(new Error(`${code}: open denied`), {
        code,
        syscall: 'open',
        path: filePath,
      });
      const channel = new AppendChannel({
        filePath,
        flushIntervalMs: 60_000,
        fileSystem: {
          ...nodeTranscriptFileSystem,
          open: async (...args) => {
            if (deny) {
              deniedOpens++;
              throw failure;
            }
            return nodeTranscriptFileSystem.open(...args);
          },
        },
      });
      if (existing) {
        const initial = channel.append([title('existing')]);
        await channel.barrier();
        await initial;
      }
      const original = existing ? await fs.readFile(filePath) : undefined;
      deny = true;
      for (let i = 0; i < 2; i++) {
        const append = channel.append([title('blocked')]);
        const barrier = channel.barrier();
        await expect(append).rejects.toBe(failure);
        await expect(barrier).rejects.toBe(failure);
        if (original) {
          expect(await fs.readFile(filePath)).toEqual(original);
        } else {
          await expect(fs.access(filePath)).rejects.toMatchObject({
            code: 'ENOENT',
          });
        }
      }
      expect(deniedOpens).toBe(2);
      deny = false;
      const retry = channel.append([title('retry')]);
      const next = channel.append([title('next')]);
      await channel.barrier();
      await Promise.all([retry, next]);
      await channel.close();
      expect(await readEntries(filePath)).toEqual([
        ...(existing ? [title('existing')] : []),
        title('retry'),
        title('next'),
      ]);
    },
  );

  // 【補足】commitObserver（外部へのミラー出力など）が例外を投げても、ローカルのファイル書き込みは失敗扱いにしない。
  // 通知先の不具合で会話履歴の保存が止まるのを防ぐため。
  it('does not poison local writes when the observer fails', async () => {
    const filePath = await createFilePath();
    const observerFailure = new Error('mirror output closed');
    let observerCalls = 0;
    const channel = new AppendChannel({
      filePath,
      flushIntervalMs: 0,
      commitObserver: () => {
        observerCalls++;
        throw observerFailure;
      },
    });

    await channel.append([title('first')]);
    await channel.append([title('second')]);
    await channel.close();

    expect(observerCalls).toBe(2);
    expect(await readEntries(filePath)).toEqual([
      title('first'),
      title('second'),
    ]);
  });

  // 【補足】createExclusive（既存ファイルがあれば失敗する排他的新規作成。セッションの fork などで使う）でも、
  // 永続化が完了した後に commitObserver へ通知されることを確認する。
  it('notifies the observer after an exclusive transcript is durable', async () => {
    const filePath = await createFilePath();
    const commits: TranscriptCommitEntry[][] = [];
    const channel = new AppendChannel({
      filePath,
      commitObserver: (_committedPath, entries) => {
        commits.push([...entries]);
      },
    });
    const entries = [title('fork root'), title('fork leaf')];

    await channel.createExclusive(entries);
    await channel.close();

    expect(commits).toEqual([entries]);
    expect(await readEntries(filePath)).toEqual(entries);
  });

  // 【補足】排他作成でファイルは作れたが最初の書き込みに失敗した場合、空や半端なファイルを残さず削除する。
  // 失敗は createExclusive の呼び出し元だけに返し、barrier は成功する（チャネルは失敗状態にならない）。
  it('removes an exclusively created transcript when its first write fails', async () => {
    const filePath = await createFilePath();
    const writeError = Object.assign(new Error('no space left on device'), {
      code: 'ENOSPC',
    });
    const fileSystem: TranscriptFileSystem = {
      ...nodeTranscriptFileSystem,
      open: async (targetPath, flags, mode) => {
        const handle = await nodeTranscriptFileSystem.open(
          targetPath,
          flags,
          mode,
        );
        return new Proxy(handle, {
          get(target, property) {
            if (property === 'writeFile') {
              return async () => {
                throw writeError;
              };
            }
            const value = Reflect.get(target, property, target) as unknown;
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      },
    };
    const channel = new AppendChannel({ filePath, fileSystem });

    await expect(channel.createExclusive([title('fork')])).rejects.toBe(
      writeError,
    );
    await expect(fs.access(filePath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(channel.barrier()).resolves.toBeUndefined();
  });

  // 【補足】deleteFile は受け付け済みの追記を書き終えてからファイルを削除し、以降の append は 'AppendChannel is closed' で拒否する。
  it('orders delete after accepted appends and rejects later appends', async () => {
    const filePath = await createFilePath();
    const channel = new AppendChannel({
      filePath,
      flushIntervalMs: 60_000,
    });

    const append = channel.append([title('before delete')]);
    await channel.deleteFile();
    await append;

    await expect(fs.access(filePath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(() => channel.append([title('after delete')])).toThrow(
      'AppendChannel is closed',
    );
  });

  // 【補足】createExclusive が既存ファイルと衝突（EEXIST）しても、そのチャネルで barrier / deleteFile / close が普通に使えることを確認する。
  it('keeps barriers and terminal operations usable after an exclusive-create collision', async () => {
    const barrierPath = await createFilePath();
    await fs.mkdir(path.dirname(barrierPath), { recursive: true });
    await fs.writeFile(barrierPath, 'existing\n', 'utf8');
    const barrierChannel = new AppendChannel({ filePath: barrierPath });

    await expect(barrierChannel.createExclusive([])).rejects.toMatchObject({
      code: 'EEXIST',
    });
    await expect(barrierChannel.barrier()).resolves.toBeUndefined();
    await expect(barrierChannel.deleteFile()).resolves.toBeUndefined();
    await expect(fs.access(barrierPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });

    const closePath = await createFilePath();
    await fs.mkdir(path.dirname(closePath), { recursive: true });
    await fs.writeFile(closePath, 'existing\n', 'utf8');
    const closeChannel = new AppendChannel({ filePath: closePath });

    await expect(closeChannel.createExclusive([])).rejects.toMatchObject({
      code: 'EEXIST',
    });
    await expect(closeChannel.close()).resolves.toBeUndefined();
  });

  // 【補足】close 開始前に受け付けた追記は書き切るが、close 中（closing 状態）に来た追記は 'AppendChannel is closing' で拒否する。
  // appendGate で物理書き込みを止めて、close が「進行中」の状態を作っている。
  it('rejects appends accepted after close begins', async () => {
    const filePath = await createFilePath();
    let allowAppend: (() => void) | undefined;
    const appendGate = new Promise<void>((resolve) => {
      allowAppend = resolve;
    });
    const fileSystem: TranscriptFileSystem = {
      ...nodeTranscriptFileSystem,
      appendFile: async (targetPath, data, options) => {
        await appendGate;
        await nodeTranscriptFileSystem.appendFile(targetPath, data, options);
      },
    };
    const channel = new AppendChannel({
      filePath,
      flushIntervalMs: 60_000,
      fileSystem,
    });

    const accepted = channel.append([title('accepted before close')]);
    const close = channel.close();
    expect(() => channel.append([title('rejected during close')])).toThrow(
      'AppendChannel is closing',
    );
    allowAppend?.();

    await Promise.all([accepted, close]);
    expect(await readEntries(filePath)).toMatchObject([
      { customTitle: 'accepted before close' },
    ]);
  });
});
