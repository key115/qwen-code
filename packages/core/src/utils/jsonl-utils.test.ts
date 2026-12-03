/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import * as nodeConstants from 'node:constants';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { Storage } from '../config/storage.js';
import * as debugLogger from './debugLogger.js';
import {
  _getFileLockCountForTest,
  _recoverObjectsFromLine,
  _resetEnsuredDirsCacheForTest,
  countLines,
  exists,
  parseLineTolerant,
  read,
  readLines,
  readLinesWithIntegrity,
  write,
  writeLine,
  writeLineSync,
} from './jsonl-utils.js';

// 【補足】このファイルの役割: jsonl-utils.ts（JSONL = 1 行 1 JSON 形式のファイルの読み書きユーティリティ）のテスト。
// jsonl-utils.ts はセッションの会話記録（services/chatRecordingService.ts）やエージェントのトランスクリプト、
// 使用量履歴などの永続化に使われる共通基盤で、壊れたファイルでも可能な限り読み取り、書き込みは安全に直列化する。
// 主な検証グループ:
//   1. append lock lifetime: 同一ファイルへの追記をミューテックス（ファイル単位のロック）で直列化し、ロックを解放すること
//   2. _recoverObjectsFromLine / parseLineTolerant: `}{` で連結された壊れた行から JSON オブジェクトを救出すること
//   3. read / readLines / readLinesWithIntegrity: 不正な行を飛ばしつつ読み、救出が完全だったかを報告すること
//   4. 後半: 末尾の不完全な行（クラッシュ等で書きかけ）の検査、デバッグログへの警告、ストリームの確実なクローズなど
// 実ファイルを一時ディレクトリに作って入出力し、fs の一部関数だけをスパイで差し替えて異常系を再現している。

// 【補足】テスト全体で共有する一時ディレクトリ。beforeAll で作成し、afterAll で削除する。
// Windows ではファイルロックで削除が一時的に失敗することがあるため maxRetries / retryDelay を指定している。
let tmpRoot: string;

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonl-utils-test-'));
});

afterAll(() => {
  fs.rmSync(tmpRoot, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
});

afterEach(() => {
  // 【補足】実装は「作成済みディレクトリ」をキャッシュして mkdir を省略するので、テスト間でリセットする。
  _resetEnsuredDirsCacheForTest();
  // The cooldown cases fake only Date; a setup failure before their try block
  // must not leak that clock into later cases.
  // クールダウンのテストは Date だけを偽の時計にする。try ブロックに入る前のセットアップで失敗しても、
  // その偽の時計が後続のテストに漏れないよう、ここで必ず本物のタイマーに戻す。
  vi.useRealTimers();
});

// 【補足】衝突しないランダムなファイル名の一時パスを作る（例: <tmpRoot>/lock-lifetime-k3j9x.jsonl）。
const tmpPath = (prefix: string) =>
  path.join(tmpRoot, `${prefix}-${Math.random().toString(36).slice(2)}.jsonl`);

// 【補足】デバッグログをファイルに出力する設定（環境変数 QWEN_DEBUG_LOG_FILE）でコールバックを実行し、
// 終了後に環境変数・ログ状態・保存先ディレクトリを必ず元に戻すヘルパー。
// run にはそのセッションのデバッグログファイルのパスが渡され、警告が書かれたかを検証できる。
async function withDebugLog(
  sessionId: string,
  fileOutputEnabled: boolean,
  run: (logPath: string) => Promise<void>,
): Promise<void> {
  const previousDebugLogFile = process.env['QWEN_DEBUG_LOG_FILE'];
  process.env['QWEN_DEBUG_LOG_FILE'] = fileOutputEnabled ? '1' : '0';
  Storage.setRuntimeBaseDir(tmpRoot);
  debugLogger.resetDebugLoggingState();
  debugLogger.setDebugLogSession({ getSessionId: () => sessionId });
  try {
    await run(Storage.getDebugLogPath(sessionId));
  } finally {
    debugLogger.setDebugLogSession(null);
    debugLogger.resetDebugLoggingState();
    Storage.setRuntimeBaseDir(null);
    if (previousDebugLogFile === undefined) {
      delete process.env['QWEN_DEBUG_LOG_FILE'];
    } else {
      process.env['QWEN_DEBUG_LOG_FILE'] = previousDebugLogFile;
    }
  }
}

// 【補足】デバッグログから「JSONL 末尾を検査できない」警告行だけを抜き出す（filePath 指定時はそのファイルの分だけ）。
function tailWarnings(logPath: string, filePath?: string): string[] {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, 'utf8')
    .split('\n')
    .filter(
      (line) =>
        line.includes('Cannot inspect JSONL tail') &&
        (filePath === undefined || line.includes(filePath)),
    );
}

let debugMarkerSequence = 0;

// 【補足】デバッグログのファイル書き込みは非同期に行われる。一意なマーカー行を書き、それがファイルに
// 現れるまで vi.waitFor で待つことで、「それ以前に出された警告もすべて書き出し済み」と判断できるようにする。
// これにより「警告が出ていない」ことを、書き込み待ちによる偶然ではなく確実に検証できる。
async function flushDebugSink(
  logPath: string,
  label: string,
  sessionId?: string,
): Promise<void> {
  const marker = `debug sink marker ${label} ${++debugMarkerSequence}`;
  const logger = debugLogger.createDebugLogger('JSONL_TEST');
  if (sessionId === undefined) {
    logger.warn(marker);
  } else {
    debugLogger.runWithDebugLogSession({ getSessionId: () => sessionId }, () =>
      logger.warn(marker),
    );
  }
  await vi.waitFor(() => {
    expect(fs.existsSync(logPath)).toBe(true);
    expect(fs.readFileSync(logPath, 'utf8')).toContain(marker);
  });
}

// 【補足】writeLine はファイルパスごとのロック（Map に保持）で同じファイルへの追記を 1 つずつ実行する。
// ロックが書き込み後に Map から消えないと、多数のファイルに書くたびにメモリが増え続ける（リーク）。
describe('append lock lifetime', () => {
  // 【補足】64 個の別ファイルへ並行に書き込んだ後、ロックが 1 つも残っていないこと。
  it('releases locks after writing distinct files', async () => {
    await Promise.all(
      Array.from({ length: 64 }, (_, index) =>
        writeLine(tmpPath('lock-lifetime'), { index }),
      ),
    );
    expect(_getFileLockCountForTest()).toBe(0);
  });

  // 【補足】失敗した場合もロックが解放されること。1n（BigInt）は JSON.stringify できずシリアライズ失敗、
  // 親が通常ファイルのパスへの書き込みはディレクトリ作成に失敗する。
  it('releases locks after serialization and filesystem failures', async () => {
    await expect(writeLine(tmpPath('serialize-failure'), 1n)).rejects.toThrow();
    const parent = tmpPath('not-directory');
    fs.writeFileSync(parent, 'file');
    await expect(
      writeLine(path.join(parent, 'child.jsonl'), {}),
    ).rejects.toThrow();
    expect(_getFileLockCountForTest()).toBe(0);
  });

  // 【補足】同時に書き込みが来ても順番に 1 つずつ実行されることを確認する。手順:
  //   1. appendFile をスパイし、index 0 の書き込みは held が resolve されるまで止める
  //   2. 書き込み 0 の開始を待ってから 1, 2 を投入し、さらに 0 の完了後に 3 を投入する予約をする
  //   3. この時点でロックは 1 つ（同じファイルなので）
  //   4. 0 を解放 → 全完了後、同時実行数の最大値が 1、ファイル内容が 0,1,2,3 の順、ロックは 0 個
  // `let releaseFirst!: () => void;` の `!` は「後で必ず代入される」と型チェッカーに伝える明確な代入アサーション。
  it('keeps queued and newly arriving writers serialized', async () => {
    const file = tmpPath('queued-writers');
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const appendFile = fs.promises.appendFile.bind(fs.promises);
    let active = 0;
    let maximumActive = 0;
    const spy = vi
      .spyOn(fs.promises, 'appendFile')
      .mockImplementation(async (...args) => {
        active++;
        maximumActive = Math.max(maximumActive, active);
        try {
          if (String(args[1]).includes('"index":0')) {
            firstStarted();
            await held;
          }
          return await appendFile(...args);
        } finally {
          active--;
        }
      });
    try {
      const first = writeLine(file, { index: 0 });
      await started;
      const second = writeLine(file, { index: 1 });
      const third = writeLine(file, { index: 2 });
      const arriving = first.then(() => writeLine(file, { index: 3 }));
      expect(_getFileLockCountForTest()).toBe(1);
      releaseFirst();
      await Promise.all([first, second, third, arriving]);
      expect(maximumActive).toBe(1);
      expect(await read(file)).toEqual([
        { index: 0 },
        { index: 1 },
        { index: 2 },
        { index: 3 },
      ]);
      expect(_getFileLockCountForTest()).toBe(0);
    } finally {
      releaseFirst();
      spy.mockRestore();
    }
  });

  // 【補足】先行する書き込みが失敗しても、待ち行列の次の書き込みが巻き添えで失敗・停止しないこと。
  it('allows a queued write to complete after its predecessor fails', async () => {
    const file = tmpPath('failed-predecessor');
    const failed = writeLine(file, 1n);
    const queued = writeLine(file, { ok: true });
    await expect(failed).rejects.toThrow();
    await queued;
    expect(await read(file)).toEqual([{ ok: true }]);
    expect(_getFileLockCountForTest()).toBe(0);
  });
});

// 【補足】指定内容で一時ファイルを作り、そのパスを返す。
function tmpFile(content: string): string {
  const p = tmpPath('t');
  fs.writeFileSync(p, content, 'utf8');
  return p;
}

// 【補足】読み込みストリームが閉じられるまで最大 1 秒、10ms 間隔で待ち、閉じたことを検証する。
// ストリームのクローズは非同期なので、関数の完了直後にはまだ閉じていない場合がある。
async function waitForStreamClosed(
  getStream: () => fs.ReadStream | undefined,
): Promise<void> {
  const deadline = Date.now() + 1000;
  while (!getStream()?.closed && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(getStream()?.closed).toBe(true);
}

/** Spies on fs.createReadStream, passing through and keeping the last stream. （fs.createReadStream をスパイし、本物に処理を渡しつつ最後に作られたストリームを保持する） */
function spyOnReadStreams() {
  const originalCreateReadStream = fs.createReadStream.bind(fs);
  const captured: { stream?: fs.ReadStream } = {};
  const spy = vi
    .spyOn(fs, 'createReadStream')
    .mockImplementation((...args: Parameters<typeof fs.createReadStream>) => {
      captured.stream = originalCreateReadStream(...args);
      return captured.stream;
    });
  return { spy, captured };
}

// 【補足】一時ファイルに対して operation（読み込み処理）を実行し、その処理が開いた読み込みストリームが
// 最後に必ず閉じられたことまで検証するヘルパー。ファイルディスクリプタのリーク検出用。
async function withCapturedReadStream<T>(
  content: string,
  operation: (file: string) => Promise<T>,
): Promise<T> {
  const file = tmpFile(content);
  const { spy, captured } = spyOnReadStreams();
  try {
    const result = await operation(file);
    expect(captured.stream).toBeDefined();
    await waitForStreamClosed(() => captured.stream);
    return result;
  } finally {
    spy.mockRestore();
  }
}

// 【補足】_recoverObjectsFromLine: 1 行に複数の JSON オブジェクトが改行なしで連結された（`{...}{...}`）
// 壊れた行から、括弧の対応を数えて個々のオブジェクトを取り出す内部関数。
// 並行書き込みの競合などで改行が失われた記録ファイルを、後続データを失わずに読むために必要。
// 文字列中の `}{` やエスケープされた引用符を区切りと誤認しないこと、壊れた断片を挟んでも前後を救出できることを確認する。
describe('_recoverObjectsFromLine', () => {
  it('returns single object for a well-formed JSON line', () => {
    expect(_recoverObjectsFromLine<{ a: number }>('{"a":1}')).toEqual([
      { a: 1 },
    ]);
  });

  it('splits two concatenated objects with no separator', () => {
    expect(
      _recoverObjectsFromLine<{ a: number } | { b: number }>('{"a":1}{"b":2}'),
    ).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('does not split on `}{` that appears inside a string value', () => {
    const line = '{"text":"close-then-open: }{ here"}';
    expect(_recoverObjectsFromLine<{ text: string }>(line)).toEqual([
      { text: 'close-then-open: }{ here' },
    ]);
  });

  it('handles escaped quotes inside strings', () => {
    const line = '{"q":"he said \\"hi\\"","n":1}{"q":"x"}';
    expect(_recoverObjectsFromLine<{ q: string; n?: number }>(line)).toEqual([
      { q: 'he said "hi"', n: 1 },
      { q: 'x' },
    ]);
  });

  it('recovers objects around an unbalanced fragment', () => {
    // Middle `{"oops":}` fails JSON.parse, surrounding objects still parse.
    // 真ん中の `{"oops":}` は JSON.parse に失敗するが、その前後のオブジェクトは解析できる。
    expect(
      _recoverObjectsFromLine<{ a?: number; b?: number }>(
        '{"a":1}{"oops":}{"b":2}',
      ),
    ).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('returns empty array when nothing balanced can be parsed', () => {
    expect(_recoverObjectsFromLine('not json at all')).toEqual([]);
    expect(_recoverObjectsFromLine('{"unterminated":')).toEqual([]);
  });
});

// 【補足】parseLineTolerant: 1 行を寛容に（tolerant）解析し、オブジェクトの配列を返す公開関数。
// 正常な行 → 1 要素、連結行 → 複数要素、救出不能 → 空配列。さらに null・数値・文字列・配列といった
// 「JSON としては正しいがオブジェクトではない値」も除外する。
describe('parseLineTolerant', () => {
  const parse = (line: string) => parseLineTolerant(line, '/tmp/x.jsonl');

  it('returns the parsed object for a well-formed line', () => {
    expect(parse('{"a":1}')).toEqual([{ a: 1 }]);
  });

  it('recovers both records from a `}{`-glued line', () => {
    expect(parse('{"uuid":"a"}{"uuid":"b"}')).toEqual([
      { uuid: 'a' },
      { uuid: 'b' },
    ]);
  });

  it('returns [] when nothing balanced can be recovered', () => {
    expect(parse('not-json')).toEqual([]);
  });

  it('filters non-object JSON values (e.g. bare `null`) instead of forwarding them', () => {
    // Unfiltered, `record.type` callers crash on the scalar and outer catches
    // zero out whole counts.
    // 除外しないと、`record.type` を読む呼び出し側がスカラー値（null 等）で例外になり、
    // 外側の catch で集計全体がゼロ扱いになってしまう。
    expect(parse('null')).toEqual([]);
    expect(parse('42')).toEqual([]);
    expect(parse('"a string"')).toEqual([]);
  });

  it('filters bare JSON arrays (typeof [] === "object" trap)', () => {
    // Docstring promises only objects; arrays pass `typeof === 'object'` and
    // would force callers to add `Array.isArray` guards before `record.type`.
    // 関数のドキュメントはオブジェクトだけを返すと約束している。配列は `typeof === 'object'` を通過してしまうので、
    // 除外しないと呼び出し側が `record.type` の前に `Array.isArray` のチェックを足す羽目になる。
    expect(parse('[1,2,3]')).toEqual([]);
    expect(parse('[]')).toEqual([]);
  });
});

// 【補足】ファイル読み込み関数の、不正な行を含む場合の挙動:
//   - read(): 全件読み込み。救出できる行は救出し、ゴミ行は飛ばす。ファイルが無ければ []
//   - readLines(file, N): 先頭 N 件だけ読む（N は「レコード数」の上限）
//   - readLinesWithIntegrity(file, N): 先頭 N「行」を読み、救出が完全だったか（complete）も返す
// readIntegrity は readLinesWithIntegrity を一時ファイルで呼ぶための短縮形。
describe('read() / readLines() with malformed lines', () => {
  const readIntegrity = (content: string, count: number) =>
    readLinesWithIntegrity<{ i: number }>(tmpFile(content), count);

  it('reads a clean file unchanged', async () => {
    const file = tmpFile('{"a":1}\n{"a":2}\n{"a":3}\n');
    expect(await read<{ a: number }>(file)).toEqual([
      { a: 1 },
      { a: 2 },
      { a: 3 },
    ]);
  });

  it('recovers concatenated records without losing later lines', async () => {
    // The #3606 corruption shape: two records glued onto one physical line,
    // with valid records before and after.
    // #3606 で報告された破損の形: 2 つのレコードが 1 つの物理行にくっついており、その前後には正常なレコードがある。
    const file = tmpFile(
      '{"uuid":"a","i":1}\n{"uuid":"b","i":2}{"uuid":"c","i":3}\n{"uuid":"d","i":4}\n',
    );
    const out = await read<{ uuid: string; i: number }>(file);
    expect(out.map((r) => r.uuid)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('skips a fully-garbage line and keeps reading', async () => {
    const file = tmpFile('{"a":1}\nnot-json-at-all\n{"a":3}\n');
    expect(await read<{ a: number }>(file)).toEqual([{ a: 1 }, { a: 3 }]);
  });

  it('returns [] for a missing file', async () => {
    expect(await read(path.join(tmpRoot, 'does-not-exist.jsonl'))).toEqual([]);
  });

  // 【補足】既定では読み込みエラーも [] として握りつぶすが、throwOnNonEnoentError: true を指定すると
  // 「ファイルが無い（ENOENT）」以外のエラー（権限不足など）は呼び出し側へ投げ直す。
  // ユーザーに見せる処理では、権限エラーを「空の履歴」と誤表示しないために使う。
  it('can rethrow non-ENOENT read errors for user-visible callers', async () => {
    const file = tmpFile('{"a":1}\n');
    const error = Object.assign(new Error('permission denied'), {
      code: 'EACCES',
    });
    const spy = vi.spyOn(fs, 'createReadStream').mockImplementationOnce(() => {
      throw error;
    });

    try {
      await expect(read(file, { throwOnNonEnoentError: true })).rejects.toThrow(
        'permission denied',
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('still returns [] for missing files when rethrowing read errors', async () => {
    await expect(
      read(path.join(tmpRoot, 'does-not-exist.jsonl'), {
        throwOnNonEnoentError: true,
      }),
    ).resolves.toEqual([]);
  });

  it('readLines respects the limit when objects come from recovery', async () => {
    // Two clean lines, then a glued pair. Asking for 3 should yield 3.
    // 正常な 2 行の後に連結された 2 件の行がある。3 件を要求したら 3 件返すべき（救出分も件数に数える）。
    const file = tmpFile('{"i":1}\n{"i":2}\n{"i":3}{"i":4}\n{"i":5}\n');
    expect((await readLines<{ i: number }>(file, 3)).map((r) => r.i)).toEqual([
      1, 2, 3,
    ]);
  });

  it('readLines recovers when the malformed line is within the first N', async () => {
    const file = tmpFile('{"i":1}{"i":2}\n{"i":3}\n');
    expect((await readLines<{ i: number }>(file, 5)).map((r) => r.i)).toEqual([
      1, 2, 3,
    ]);
  });

  // 【補足】連結されていても全オブジェクトを過不足なく救出できた場合は complete: true。
  // 一方、途中で切れたレコード、末尾のゴミ、不正な中間断片、オブジェクトでない値があれば
  // 失われたデータがありうるので complete: false を報告する（下の it.each）。
  it('reports complete recovery for glued object records', async () => {
    await expect(
      readIntegrity('{"i":1}{"i":2}\n{"i":3}\n', 5),
    ).resolves.toEqual({
      records: [{ i: 1 }, { i: 2 }, { i: 3 }],
      complete: true,
    });
  });

  it.each([
    ['a truncated record', '{"i":1}{"i":\n{"i":3}\n'],
    ['trailing garbage', '{"i":1}garbage\n{"i":3}\n'],
    ['an invalid middle fragment', '{"i":1}{"invalid":}{"i":2}\n{"i":3}\n'],
    ['a non-object value', '{"i":1}\nnull\n{"i":3}\n'],
  ])('reports incomplete recovery for %s', async (_name, content) => {
    await expect(readIntegrity(content, 5)).resolves.toMatchObject({
      complete: false,
    });
  });

  it('measures completeness against a line budget, not a record budget', async () => {
    // Line 1 alone satisfies a 2-record budget; the corrupt line 2 must still
    // be scanned because the budget counts physical lines.
    // 1 行目だけで 2 件分を満たすが、上限は物理的な行数で数えるので、壊れた 2 行目も検査しなければならない。
    await expect(
      readIntegrity('{"i":1}{"i":2}\n{"i":\n', 2),
    ).resolves.toMatchObject({ complete: false });
  });

  // 【補足】行数上限 1 でも、その 1 行から救出した 2 件はすべて返す（行単位で切るので件数は上限を超えうる）。
  // また空白だけの行は行数に数えない。plain な readLines はレコード件数で上限を数える点との違いに注意。
  it('returns every record recovered from the scanned lines', async () => {
    await expect(
      readIntegrity('{"i":1}{"i":2}\n{"i":3}\n', 1),
    ).resolves.toEqual({ records: [{ i: 1 }, { i: 2 }], complete: true });
  });

  it('does not count blank lines toward the integrity-aware line budget', async () => {
    await expect(
      readIntegrity('\n \n{"i":1}{"i":2}\n\t\n{"i":\n{"i":3}\n', 2),
    ).resolves.toEqual({ records: [{ i: 1 }, { i: 2 }], complete: false });
  });

  it('keeps the plain reader on a record budget after zero-record lines', async () => {
    const file = tmpFile('{"i":\nnull\n{"i":1}\n{"i":2}\n');

    await expect(readLines<{ i: number }>(file, 2)).resolves.toEqual([
      { i: 1 },
      { i: 2 },
    ]);
  });

  it('skips blank lines', async () => {
    const file = tmpFile('{"a":1}\n\n{"a":2}\n');
    expect(await read<{ a: number }>(file)).toEqual([{ a: 1 }, { a: 2 }]);
  });

  it('drops scalar / array lines so callers do not see non-object records', async () => {
    // Beyond #3681 Item 1, read()/readLines() skip well-formed non-object
    // JSON; pre-#3692 `null` / `42` / `"s"` / `[1,2]` surfaced as elements.
    // #3681 の項目 1 に加え、read() / readLines() は形式としては正しいがオブジェクトでない JSON も読み飛ばす。
    // #3692 より前は `null` / `42` / `"s"` / `[1,2]` がそのまま要素として返っていた。
    const file = tmpFile('{"a":1}\nnull\n42\n"a string"\n[1,2,3]\n{"a":2}\n');
    expect(await read<{ a: number }>(file)).toEqual([{ a: 1 }, { a: 2 }]);
    expect(await readLines<{ a: number }>(file, 10)).toEqual([
      { a: 1 },
      { a: 2 },
    ]);
  });
});

// 【補足】読み込み関数のリソース後始末（ストリームのクローズ）と中断（AbortSignal）の扱いを検証する。
// 先頭 N 件だけ欲しいのにファイル全体（数百 MB の会話記録など）を読み進めたり、ストリームを閉じ忘れて
// ファイルディスクリプタをリークしたりしないことが目的。
describe('reader resource cleanup', () => {
  // 【補足】上限に達したら、次の巨大な行（8 MB）を読み切る前に止まること。
  // 読んだバイト数がストリームの内部バッファ（highWaterMark）2 個分以下であることで確認する。
  it.each([
    ['record', readLines],
    ['non-empty line', readLinesWithIntegrity],
  ])(
    'stops after its %s budget without consuming the next large line',
    async (_budget, reader) => {
      const header = '{"i":1}\n';
      const nextLine = JSON.stringify({ text: 'x'.repeat(8 * 1024 * 1024) });
      const file = tmpFile(`${header}${nextLine}\n`);
      const { spy, captured } = spyOnReadStreams();
      try {
        expect(await reader(file, 1)).toEqual(
          reader === readLines
            ? [{ i: 1 }]
            : { records: [{ i: 1 }], complete: true },
        );
        expect(captured.stream).toBeDefined();
        expect(captured.stream!.closed).toBe(true);
        expect(captured.stream!.bytesRead).toBeLessThanOrEqual(
          2 * captured.stream!.readableHighWaterMark,
        );
      } finally {
        spy.mockRestore();
      }
    },
  );

  // 【補足】PassThrough（手動でデータを流せるストリーム）を読み込みストリームの代わりに渡し、
  // 1 件目と「まだ改行で終わっていない 2 件目の途中」だけを書き込む。
  // 上限 1 件に達した時点で、2 件目の行末を待たずに Promise が完了し、ストリームが破棄されることを確認する。
  // 書き込み途中のファイル（別プロセスが追記中）を読んでも待ち続けないため。
  it.each([
    ['record', readLines],
    ['non-empty line', readLinesWithIntegrity],
  ])(
    'settles its %s budget before the next line is terminated',
    async (_budget, reader) => {
      const stream = new PassThrough();
      const spy = vi
        .spyOn(fs, 'createReadStream')
        .mockReturnValueOnce(stream as unknown as fs.ReadStream);
      let settled = false;
      const pending = reader('controlled.jsonl', 1).then((result) => {
        settled = true;
        return result;
      });
      stream.write('{"i":1}\n{"i":');
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(settled).toBe(true);
        expect(stream.destroyed).toBe(true);
        expect(await pending).toEqual(
          reader === readLines
            ? [{ i: 1 }]
            : { records: [{ i: 1 }], complete: true },
        );
      } finally {
        stream.end('2}\n');
        await pending;
        spy.mockRestore();
      }
    },
  );

  // 【補足】呼び出し側の AbortSignal が createReadStream に渡され、abort(reason) すると
  // その reason オブジェクトそのもので reject されること（独自のエラーに包まない）。
  it('propagates the caller abort reason from readLines', async () => {
    const file = tmpFile(
      Array.from({ length: 1_000 }, (_, index) => `{"i":${index}}`).join('\n'),
    );
    const controller = new AbortController();
    const reason = new Error('jsonl scan cancelled');
    const { spy } = spyOnReadStreams();
    try {
      const readPromise = readLines<{ i: number }>(file, 1_000, {
        signal: controller.signal,
      });
      expect(spy).toHaveBeenCalledWith(file, { signal: controller.signal });

      controller.abort(reason);

      await expect(readPromise).rejects.toBe(reason);
    } finally {
      spy.mockRestore();
    }
  });

  // 【補足】上限到達後、ストリームを閉じている最中（'close' イベント時）に中断された場合も、
  // 結果を返さず中断理由で reject すること。キャンセル済みの処理の結果が使われるのを防ぐ。
  it('observes cancellation while readLines is closing its stream', async () => {
    const file = tmpFile('{"i":1}\n{"i":2}\n');
    const controller = new AbortController();
    const reason = new Error('cancelled during stream cleanup');
    const { spy, captured } = spyOnReadStreams();
    try {
      const readPromise = readLines<{ i: number }>(file, 1, {
        signal: controller.signal,
      });
      expect(captured.stream).toBeDefined();
      captured.stream!.once('close', () => controller.abort(reason));

      await expect(readPromise).rejects.toBe(reason);
    } finally {
      spy.mockRestore();
    }
  });

  // 【補足】以下 4 つは、readLines・readLinesWithIntegrity・read・countLines のどれも、
  // 終了後に読み込みストリームを閉じることを withCapturedReadStream で確認する。
  it('closes the file stream after readLines stops at the requested limit', async () => {
    const result = await withCapturedReadStream(
      '{"i":1}\n{"i":2}\n{"i":3}\n',
      (file) => readLines<{ i: number }>(file, 1),
    );

    expect(result).toEqual([{ i: 1 }]);
  });

  it('closes the file stream after an integrity-aware read', async () => {
    const result = await withCapturedReadStream(
      '{"i":1}{"i":2}\n{"i":3}\n',
      (file) => readLinesWithIntegrity<{ i: number }>(file, 1),
    );

    expect(result).toEqual({ records: [{ i: 1 }, { i: 2 }], complete: true });
  });

  it('closes the file stream after read consumes all lines', async () => {
    const result = await withCapturedReadStream('{"i":1}\n{"i":2}\n', (file) =>
      read<{ i: number }>(file),
    );

    expect(result).toEqual([{ i: 1 }, { i: 2 }]);
  });

  it('closes the file stream after countLines consumes all lines', async () => {
    const result = await withCapturedReadStream(
      '{"i":1}\n\n{"i":2}\n',
      countLines,
    );

    expect(result).toBe(2);
  });
});

// PR #4333: real-fs roundtrip smoke tests for the three write paths. Callers
// (chatRecordingService, sessionService) mock these entirely, so flush:true or
// atomicWriteFileSync wiring regressions would otherwise go undetected.
//
// 日本語
// PR #4333: 3 つの書き込み経路について、実際のファイルシステムで書いて読み戻す簡易確認（スモークテスト）。
// 呼び出し側（chatRecordingService、sessionService）のテストはこれらを完全にモックしているので、
// flush:true や atomicWriteFileSync の配線が壊れても、ここで確認しなければ検出されない。
// 【補足】ここでの重要テーマは「末尾検査（tail inspection）」: 追記前にファイル末尾が改行で終わっているかを
// 調べ、前回の追記が途中で中断されて行が欠けていれば、先に改行を入れてから書く（レコード同士の連結を防ぐ）。
// 末尾を読めない場合（権限不足等）は「念のため改行を入れて」追記し、デバッグログに 1 回だけ警告する。
// 以下のテストの多くは、その警告の重複抑止・デバッグログ出力先の障害と回復時の挙動を検証している。
describe('writeLine / writeLineSync / write', () => {
  // 【補足】describe.each で非同期版（writeLine）と同期版（writeLineSync）に同じテスト群を適用する。
  // '$name' はテーブル行の name プロパティに置き換わる。
  describe.each([
    { name: 'writeLine', append: writeLine },
    { name: 'writeLineSync', append: writeLineSync },
  ])('$name', ({ name, append }) => {
    // 【補足】実装が末尾検査用にファイルを開くときのフラグ（読み取り専用＋ノンブロッキング）。
    // この組み合わせで open された場合だけを「末尾検査」と見分けて失敗させるために使う。
    const tailProbeFlags =
      nodeConstants.O_RDONLY | (nodeConstants.O_NONBLOCK ?? 0);
    // 【補足】末尾検査の open だけを指定エラーで失敗させるスパイを仕掛ける（追記用の open は本物を通す）。
    // 非同期版は fs.promises.open、同期版は fs.openSync を差し替える。
    const denyTailProbe = (error: Error) => {
      if (name === 'writeLine') {
        const open = fs.promises.open.bind(fs.promises);
        return vi
          .spyOn(fs.promises, 'open')
          .mockImplementation(async (...args) => {
            if (args[1] === tailProbeFlags) throw error;
            return open(...args);
          });
      }
      const openSync = fs.openSync.bind(fs);
      return vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
        if (args[1] === tailProbeFlags) throw error;
        return openSync(...args);
      });
    };
    // 【補足】デバッグログファイルへの appendFile 呼び出しだけを記録するスパイ。各書き込みの成否を
    // attempts（成功なら true の Promise）に積み、beforeDebugAppend で書き込み直前に状態を変えられる。
    const trackDebugAppends = (
      logPath: string,
      beforeDebugAppend?: () => void,
    ) => {
      const appendFile = fs.promises.appendFile.bind(fs.promises);
      const attempts: Array<Promise<boolean>> = [];
      const spy = vi.spyOn(fs.promises, 'appendFile').mockImplementation(((
        ...args: Parameters<typeof fs.promises.appendFile>
      ) => {
        if (args[0] !== logPath) {
          return appendFile(...args);
        }
        beforeDebugAppend?.();
        const attempt = appendFile(...args);
        attempts.push(
          attempt.then(
            () => true,
            () => false,
          ),
        );
        return attempt;
      }) as typeof fs.promises.appendFile);
      return { spy, attempts };
    };
    const settleDelivery = async (attempt: Promise<boolean>) => {
      const delivered = await attempt;
      // The logger reports completion through another promise link; yield once
      // so its callback updates the dedupe state before the next append.
      // ロガーは完了をさらに別の Promise の連鎖で通知するので、一度イベントループに制御を返し、
      // 次の追記の前にそのコールバックが重複抑止の状態を更新できるようにする。
      await new Promise<void>((resolve) => setImmediate(resolve));
      return delivered;
    };

    // 【補足】デバッグログのファイル出力が無効、またはセッションのログ出力が抑止されている場合は、
    // 警告を出す必要がないので、出力先の解決（getActiveDebugSessionLogPath）自体を呼ばないこと（無駄な処理の回避）。
    // 末尾検査は 1 回だけ行われ、末尾を読めなかったので改行を補ってから追記されることも確認する。
    it.each([
      {
        condition: 'file output is disabled',
        fileOutputEnabled: false,
        suppressSession: false,
      },
      {
        condition: 'session logging is suppressed',
        fileOutputEnabled: true,
        suppressSession: true,
      },
    ])(
      'does not resolve a debug session when $condition',
      async ({ fileOutputEnabled, suppressSession }) => {
        const sessionId = `jsonl-tail-log-lazy-${name}-${fileOutputEnabled}`;
        await withDebugLog(sessionId, fileOutputEnabled, async () => {
          const file = tmpFile('{"existing":');
          const sessionLookup = vi
            .spyOn(debugLogger, 'getActiveDebugSessionLogPath')
            .mockImplementation(() => {
              throw new Error('unexpected debug session lookup');
            });
          const spy = denyTailProbe(
            Object.assign(new Error('read denied'), { code: 'EACCES' }),
          );

          try {
            const appendRecord = () => append(file, { next: true });
            if (suppressSession) {
              await debugLogger.runWithoutDebugLogSession(appendRecord);
            } else {
              await appendRecord();
            }

            expect(sessionLookup).not.toHaveBeenCalled();
            expect(
              spy.mock.calls.filter(([, flags]) => flags === tailProbeFlags),
            ).toHaveLength(1);
            expect(fs.readFileSync(file, 'utf8')).toBe(
              '{"existing":\n{"next":true}\n',
            );
          } finally {
            spy.mockRestore();
            sessionLookup.mockRestore();
          }
        });
      },
    );

    // 【補足】配送結果を通知する warnWithDelivery を持たない古い形のロガー（他テストのモック等）でも、
    // 警告は「多くとも 1 回」になること。vi.doMock でロガーを差し替え、vi.resetModules() 後に
    // jsonl-utils を読み込み直して、モック版ロガーを使う独立したモジュールインスタンスで検証する。
    // 2 回とも末尾を読めないので、毎回改行を補って追記される（ファイル内に空行ができる）。
    it('keeps at-most-once warnings for legacy logger mocks', async () => {
      const file = tmpFile('{"existing":');
      const logPath = tmpPath('legacy-logger-log');
      const warn = vi.fn();
      const probeSpy = denyTailProbe(
        Object.assign(new Error('read denied'), { code: 'EACCES' }),
      );
      vi.doMock('./debugLogger.js', () => ({
        createDebugLogger: () => ({
          isEnabled: () => true,
          warn,
        }),
        getActiveDebugSessionLogPath: () => logPath,
        isDebugLogFileEnabled: () => true,
      }));
      vi.resetModules();

      try {
        const isolated = await import('./jsonl-utils.js');
        for (let index = 0; index < 2; index++) {
          if (name === 'writeLine') {
            await isolated.writeLine(file, { index });
          } else {
            isolated.writeLineSync(file, { index });
          }
        }
        expect(warn).toHaveBeenCalledOnce();
        expect(warn.mock.calls[0]?.[0]).toContain('Cannot inspect JSONL tail');
        expect(fs.readFileSync(file, 'utf8')).toBe(
          '{"existing":\n{"index":0}\n\n{"index":1}\n',
        );
      } finally {
        probeSpy.mockRestore();
        vi.doUnmock('./debugLogger.js');
        vi.resetModules();
      }
    });

    // 【補足】最初の警告のログ書き込みを pending の Promise で止めている間に 2 回目の追記をしても、
    // 2 つ目の警告は出さない（配送中の警告が同じキーを担当している）。止めを解除すると警告は 1 件だけ書かれる。
    it('deduplicates warnings while the first delivery is pending', async () => {
      await withDebugLog(
        `jsonl-tail-pending-${name}`,
        true,
        async (logPath) => {
          const file = tmpFile('{"existing":');
          const probeSpy = denyTailProbe(
            Object.assign(new Error('read denied'), { code: 'EACCES' }),
          );
          const appendFile = fs.promises.appendFile.bind(fs.promises);
          let resolvePending = () => {};
          const pending = new Promise<void>((resolve) => {
            resolvePending = resolve;
          });
          let holdWarning = true;
          const appendSpy = vi
            .spyOn(fs.promises, 'appendFile')
            .mockImplementation(async (...args) => {
              if (args[0] === logPath && holdWarning) {
                holdWarning = false;
                await pending;
              }
              return appendFile(...args);
            });

          try {
            if (name === 'writeLine') {
              await append(file, { index: 0 });
              await vi.waitFor(() => {
                expect(holdWarning).toBe(false);
              });
              await append(file, { index: 1 });
            } else {
              append(file, { index: 0 });
              append(file, { index: 1 });
              await vi.waitFor(() => {
                expect(holdWarning).toBe(false);
              });
            }
            expect(tailWarnings(logPath, file)).toHaveLength(0);

            resolvePending();
            await vi.waitFor(() => {
              expect(tailWarnings(logPath, file)).toHaveLength(1);
            });
            await flushDebugSink(logPath, `pending-${name}`);
            expect(tailWarnings(logPath, file)).toHaveLength(1);
          } finally {
            resolvePending();
            appendSpy.mockRestore();
            probeSpy.mockRestore();
          }
        },
      );
    });

    // 【補足】デバッグログの出力先（sink）に書けない場合（保存先ディレクトリのはずのパスが通常ファイル）、
    // 警告は配送失敗として扱われ、抑止状態にならない。その後、別の正常な出力先に切り替えると
    // 警告が 1 回だけ書かれ、以降の追記では重複しないことを確認する。
    // マーカーを書いて待つのは、まだ書き出されていない警告が無いことを確実にするため。
    it('warns once at a healthy debug sink after the initial sink fails', async () => {
      const sessionId = `jsonl-tail-log-sink-${name}`;
      await withDebugLog(sessionId, true, async () => {
        const file = tmpFile('{"partial":');
        const spy = denyTailProbe(
          Object.assign(new Error('read denied'), { code: 'EACCES' }),
        );

        try {
          const blockedRuntime = tmpPath('blocked-runtime');
          fs.writeFileSync(blockedRuntime, 'not a directory');
          Storage.setRuntimeBaseDir(blockedRuntime);
          const blockedLog = Storage.getDebugLogPath(sessionId);

          await append(file, { stage: 'blocked' });
          await vi.waitFor(() => {
            expect(debugLogger.isDebugLoggingDegraded()).toBe(true);
          });
          expect(tailWarnings(blockedLog, file)).toHaveLength(0);

          const healthyRuntime = path.join(tmpRoot, `healthy-runtime-${name}`);
          Storage.setRuntimeBaseDir(healthyRuntime);
          const healthyLog = Storage.getDebugLogPath(sessionId);
          await append(file, { stage: 'healthy' });
          await vi.waitFor(() => {
            expect(tailWarnings(healthyLog, file)).toHaveLength(1);
          });

          await append(file, { stage: 'deduplicated' });
          const marker = 'healthy debug sink settled';
          debugLogger.createDebugLogger('JSONL_TEST').warn(marker);
          await vi.waitFor(() => {
            expect(fs.existsSync(healthyLog)).toBe(true);
            expect(fs.readFileSync(healthyLog, 'utf8')).toContain(marker);
          });
          expect(tailWarnings(healthyLog, file)).toHaveLength(1);
          expect(fs.readFileSync(file, 'utf8')).toBe(
            '{"partial":\n{"stage":"blocked"}\n\n' +
              '{"stage":"healthy"}\n\n{"stage":"deduplicated"}\n',
          );
        } finally {
          spy.mockRestore();
        }
      });
    });

    // 【補足】同じパスの出力先が後から回復した場合（邪魔なファイルを消してディレクトリを作る）。
    // 1 回目は配送失敗 → 回復後の追記で警告が 1 回書かれる → さらに追記しても新たな書き込み（attempts）は
    // 増えない（3 件目は健全性確認用のマーカー分）ことを確認する。
    it('warns once after the blocked sink recovers at the same path', async () => {
      const sessionId = `jsonl-tail-log-same-sink-${name}`;
      await withDebugLog(sessionId, true, async () => {
        const file = tmpFile('{"partial":');
        const denySpy = denyTailProbe(
          Object.assign(new Error('read denied'), { code: 'EACCES' }),
        );
        const runtime = tmpPath('same-sink-runtime');
        fs.writeFileSync(runtime, 'not a directory');
        Storage.setRuntimeBaseDir(runtime);
        const logPath = Storage.getDebugLogPath(sessionId);
        const { spy: appendSpy, attempts } = trackDebugAppends(logPath);

        try {
          await append(file, { stage: 'blocked' });
          await vi.waitFor(() => {
            expect(debugLogger.isDebugLoggingDegraded()).toBe(true);
            expect(attempts).toHaveLength(1);
          });
          await settleDelivery(attempts[0]);
          expect(tailWarnings(logPath, file)).toHaveLength(0);

          fs.unlinkSync(runtime);
          fs.mkdirSync(runtime);
          expect(Storage.getDebugLogPath(sessionId)).toBe(logPath);

          await append(file, { stage: 'recovered' });
          await vi.waitFor(() => {
            expect(attempts).toHaveLength(2);
          });
          await settleDelivery(attempts[1]);
          expect(tailWarnings(logPath, file)).toHaveLength(1);

          const marker = `${name}: positive sink health control`;
          debugLogger.createDebugLogger('JSONL_TEST').warn(marker);
          await vi.waitFor(() => {
            expect(fs.readFileSync(logPath, 'utf8')).toContain(marker);
          });
          await settleDelivery(attempts[2]);

          await append(file, { stage: 'deduplicated' });
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(attempts).toHaveLength(3);
          expect(tailWarnings(logPath, file)).toHaveLength(1);
          expect(fs.readFileSync(file, 'utf8')).toBe(
            '{"partial":\n{"stage":"blocked"}\n\n' +
              '{"stage":"recovered"}\n\n{"stage":"deduplicated"}\n',
          );
        } finally {
          appendSpy.mockRestore();
          denySpy.mockRestore();
        }
      });
    });

    // 【補足】ロガーが「劣化（degraded）」状態と判断した後でも、実際のログ書き込みの直前にディレクトリが
    // 回復していれば書き込みは成功する。その場合は配送成功（true）として扱い、警告は 1 件書かれていること。
    it('reports delivery when the debug directory recovers before the append', async () => {
      const sessionId = `jsonl-tail-log-dir-recovery-${name}`;
      await withDebugLog(sessionId, true, async () => {
        const file = tmpFile('{"partial":');
        const runtime = tmpPath('dir-recovery-runtime');
        fs.writeFileSync(runtime, 'not a directory');
        Storage.setRuntimeBaseDir(runtime);
        const logPath = Storage.getDebugLogPath(sessionId);
        let recovered = false;
        const { spy: appendSpy, attempts } = trackDebugAppends(logPath, () => {
          if (recovered) return;
          recovered = true;
          fs.unlinkSync(runtime);
          fs.mkdirSync(path.dirname(logPath), { recursive: true });
        });
        const denySpy = denyTailProbe(
          Object.assign(new Error('read denied'), { code: 'EACCES' }),
        );

        try {
          await append(file, { stage: 'blocked' });
          await vi.waitFor(() => {
            expect(debugLogger.isDebugLoggingDegraded()).toBe(true);
            expect(attempts).toHaveLength(1);
          });
          expect(await settleDelivery(attempts[0])).toBe(true);
          expect(tailWarnings(logPath, file)).toHaveLength(1);

          await append(file, { stage: 'deduplicated' });
          await flushDebugSink(logPath, `dir-recovery-${name}`);
          expect(attempts).toHaveLength(2);
          expect(tailWarnings(logPath, file)).toHaveLength(1);
          expect(fs.readFileSync(file, 'utf8')).toBe(
            '{"partial":\n{"stage":"blocked"}\n\n' +
              '{"stage":"deduplicated"}\n',
          );
        } finally {
          appendSpy.mockRestore();
          denySpy.mockRestore();
        }
      });
    });

    // 【補足】ログのパスがディレクトリになっていて永久に書けない出力先の場合、同じファイルについての警告の
    // 書き込み試行は 3 回で打ち切る（4 回目以降は attempts が増えない）。追記のたびに失敗する書き込みを
    // 繰り返して性能を落とさないため。追記自体はすべて改行を補って行われる。
    it('bounds tail diagnostics at three attempts for a broken sink', async () => {
      const sessionId = `jsonl-tail-log-attempt-bound-${name}`;
      await withDebugLog(sessionId, true, async () => {
        const logPath = Storage.getDebugLogPath(sessionId);
        fs.mkdirSync(logPath, { recursive: true });
        const file = tmpFile('{"partial":');
        const denySpy = denyTailProbe(
          Object.assign(new Error('read denied'), { code: 'EACCES' }),
        );
        const { spy: appendSpy, attempts } = trackDebugAppends(logPath);

        try {
          for (let index = 0; index < 3; index++) {
            await append(file, { index });
            await vi.waitFor(() => {
              expect(attempts).toHaveLength(index + 1);
            });
            await settleDelivery(attempts[index]);
          }
          expect(await Promise.all(attempts)).toEqual([false, false, false]);
          expect(debugLogger.isDebugLoggingDegraded()).toBe(true);

          for (let index = 3; index < 6; index++) {
            await append(file, { index });
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(attempts).toHaveLength(3);
          }

          expect(fs.readFileSync(file, 'utf8')).toBe(
            '{"partial":\n{"index":0}\n\n{"index":1}\n\n{"index":2}\n\n' +
              '{"index":3}\n\n{"index":4}\n\n{"index":5}\n',
          );
        } finally {
          appendSpy.mockRestore();
          denySpy.mockRestore();
        }
      });
    });

    // 【補足】以下は末尾検査の open がどのエラーで失敗したときに「改行を補って追記を続行」し、
    // どのエラーで「ファイルを変えずに例外を投げる」かの振り分けを検証する:
    //   続行: EACCES / EPERM（権限不足）、EAGAIN（一時的に使用不可。Linux のファイルリース等）、
    //         Windows の EBUSY（共有違反）、Node のパーミッションモデルによる「読み取り」拒否
    //   例外: Linux の EBUSY、EIO などの想定外のエラー、「書き込み」権限の拒否（追記もできないため）
    // 読めないだけで追記できる追記専用ファイルを壊さず、本当の異常は隠さないための区別。
    it.each(['EACCES', 'EPERM'])(
      'restores the record boundary after an %s tail-read denial',
      async (code) => {
        const file = tmpFile('{"existing":true}');
        const error = Object.assign(new Error('read denied'), { code });
        const spy = denyTailProbe(error);

        try {
          await append(file, { next: true });
          expect(
            spy.mock.calls.filter(([, flags]) => flags === tailProbeFlags),
          ).toHaveLength(1);
          expect(fs.readFileSync(file, 'utf8')).toBe(
            '{"existing":true}\n{"next":true}\n',
          );
        } finally {
          spy.mockRestore();
        }
      },
    );

    it('restores the record boundary when the read probe is temporarily unavailable', async () => {
      const file = tmpFile('{"existing":true}');
      const error = Object.assign(new Error('temporarily unavailable'), {
        code: 'EAGAIN',
      });
      const spy = denyTailProbe(error);

      try {
        await append(file, { next: true });
        expect(
          spy.mock.calls.filter(([, flags]) => flags === tailProbeFlags),
        ).toHaveLength(1);
        expect(fs.readFileSync(file, 'utf8')).toBe(
          '{"existing":true}\n{"next":true}\n',
        );
      } finally {
        spy.mockRestore();
      }
    });

    it.each([
      { platform: 'win32', shouldAppend: true },
      { platform: 'linux', shouldAppend: false },
    ] as const)(
      '$platform EBUSY tail-probe handling',
      async ({ platform, shouldAppend }) => {
        // 【補足】process.platform のゲッターをスパイして OS を偽装する。
        // `Promise.resolve().then(() => append(...))` で包むのは、同期版 writeLineSync が投げる例外も
        // Promise の reject として同じように検証できるようにするため。
        const original = '{"existing":true}';
        const file = tmpFile(original);
        const error = Object.assign(new Error('sharing violation'), {
          code: 'EBUSY',
        });
        const platformSpy = vi
          .spyOn(process, 'platform', 'get')
          .mockReturnValue(platform);
        const spy = denyTailProbe(error);

        try {
          const result = Promise.resolve().then(() =>
            append(file, { next: true }),
          );
          if (shouldAppend) {
            await result;
            expect(fs.readFileSync(file, 'utf8')).toBe(
              '{"existing":true}\n{"next":true}\n',
            );
          } else {
            await expect(result).rejects.toBe(error);
            expect(fs.readFileSync(file, 'utf8')).toBe(original);
          }
          expect(
            spy.mock.calls.filter(([, flags]) => flags === tailProbeFlags),
          ).toHaveLength(1);
        } finally {
          spy.mockRestore();
          platformSpy.mockRestore();
        }
      },
    );

    it('restores the record boundary under the Node permission model', async () => {
      const file = tmpFile('{"existing":true}');
      const error = Object.assign(new Error('read denied'), {
        code: 'ERR_ACCESS_DENIED',
        permission: 'FileSystemRead',
      });
      const spy = denyTailProbe(error);

      try {
        await append(file, { next: true });
        expect(
          spy.mock.calls.filter(([, flags]) => flags === tailProbeFlags),
        ).toHaveLength(1);
        expect(fs.readFileSync(file, 'utf8')).toBe(
          '{"existing":true}\n{"next":true}\n',
        );
      } finally {
        spy.mockRestore();
      }
    });

    it('rethrows other probe failures without changing the file', async () => {
      const original = '{"existing":true}';
      const file = tmpFile(original);
      const error = Object.assign(new Error('read failed'), { code: 'EIO' });
      const spy = denyTailProbe(error);

      try {
        await expect(
          Promise.resolve().then(() => append(file, { next: true })),
        ).rejects.toBe(error);
        expect(
          spy.mock.calls.filter(([, flags]) => flags === tailProbeFlags),
        ).toHaveLength(1);
        expect(fs.readFileSync(file, 'utf8')).toBe(original);
      } finally {
        spy.mockRestore();
      }
    });

    it('rethrows a non-read permission denial without changing the file', async () => {
      const original = '{"existing":true}';
      const file = tmpFile(original);
      const error = Object.assign(new Error('write denied'), {
        code: 'ERR_ACCESS_DENIED',
        permission: 'FileSystemWrite',
      });
      const spy = denyTailProbe(error);

      try {
        await expect(
          Promise.resolve().then(() => append(file, { next: true })),
        ).rejects.toBe(error);
        expect(fs.readFileSync(file, 'utf8')).toBe(original);
      } finally {
        spy.mockRestore();
      }
    });

    // 【補足】末尾を読めない場合は、空ファイルや既に改行で終わっているファイルでも区別できないので、
    // 常に改行を 1 つ先に書く（保守的な区切り）。空行が増えるだけで、読み込み側は空行を読み飛ばすので無害。
    it.each([
      { name: 'empty', original: '', expected: '\n{"next":true}\n' },
      {
        name: 'newline-terminated',
        original: '{"existing":true}\n',
        expected: '{"existing":true}\n\n{"next":true}\n',
      },
    ])(
      'uses a conservative separator for an unreadable $name file',
      async ({ original, expected }) => {
        const file = tmpFile(original);
        const error = Object.assign(new Error('read denied'), {
          code: 'EACCES',
        });
        const spy = denyTailProbe(error);

        try {
          await append(file, { next: true });
          expect(fs.readFileSync(file, 'utf8')).toBe(expected);
        } finally {
          spy.mockRestore();
        }
      },
    );

    // 【補足】警告の重複抑止はファイルパスごと。2 つの読めないファイルにそれぞれ 2 回追記すると警告は計 2 件
    // （各 1 件）。新規作成のファイル（ENOENT で検査不要）は警告しない。末尾検査自体は毎回行う（4 回）。
    it('warns once for each denied path and keeps new files silent', async () => {
      const sessionId = `jsonl-tail-probe-${name}`;
      await withDebugLog(sessionId, true, async (logPath) => {
        const files = [tmpFile('{"first":'), tmpFile('{"second":')];
        const error = Object.assign(new Error('read denied'), {
          code: 'EACCES',
        });
        const newFile = tmpPath('new-file');
        await append(newFile, { first: true });
        expect(fs.readFileSync(newFile, 'utf8')).toBe('{"first":true}\n');
        const spy = denyTailProbe(error);

        try {
          for (const [index, file] of files.entries()) {
            await append(file, { next: index });
            await vi.waitFor(() => {
              expect(tailWarnings(logPath, file)).toHaveLength(1);
            });
          }
          for (const [index, file] of files.entries()) {
            await append(file, { repeated: index });
          }
          await flushDebugSink(logPath, `denied-path-${name}`);

          expect(tailWarnings(logPath)).toHaveLength(2);
          expect(tailWarnings(logPath, files[0])).toHaveLength(1);
          expect(tailWarnings(logPath, files[1])).toHaveLength(1);
          expect(tailWarnings(logPath, newFile)).toHaveLength(0);
          expect(
            spy.mock.calls.filter(([, flags]) => flags === tailProbeFlags),
          ).toHaveLength(4);
          expect(fs.readFileSync(files[0], 'utf8')).toBe(
            '{"first":\n{"next":0}\n\n{"repeated":0}\n',
          );
          expect(fs.readFileSync(files[1], 'utf8')).toBe(
            '{"second":\n{"next":1}\n\n{"repeated":1}\n',
          );
        } finally {
          spy.mockRestore();
        }
      });
    });

    // 【補足】重複抑止のキーは「ファイルパス + デバッグログの出力先」の組。同じファイルでも
    // デバッグセッション（＝ログファイル）が違えば、それぞれのログに 1 回ずつ警告が出ること。
    // runWithDebugLogSession は AsyncLocalStorage でセッションを切り替えて処理を実行するヘルパー。
    it('warns once per debug session for the same denied path', async () => {
      const sessionA = `jsonl-tail-log-session-a-${name}`;
      const sessionB = `jsonl-tail-log-session-b-${name}`;
      await withDebugLog(sessionA, true, async (logPathA) => {
        const logPathB = Storage.getDebugLogPath(sessionB);
        const file = tmpFile('{"partial":');
        const error = Object.assign(new Error('read denied'), {
          code: 'EACCES',
        });
        const spy = denyTailProbe(error);
        const appendFor = (sessionId: string, record: unknown) =>
          debugLogger.runWithDebugLogSession(
            { getSessionId: () => sessionId },
            () => append(file, record),
          );

        try {
          await appendFor(sessionA, { write: 'a1' });
          await vi.waitFor(() => {
            expect(tailWarnings(logPathA, file)).toHaveLength(1);
          });
          await appendFor(sessionA, { write: 'a2' });
          await flushDebugSink(logPathA, `session-a-${name}`, sessionA);
          expect(tailWarnings(logPathA, file)).toHaveLength(1);
          expect(tailWarnings(logPathB, file)).toHaveLength(0);

          await appendFor(sessionB, { write: 'b1' });
          await vi.waitFor(() => {
            expect(tailWarnings(logPathB, file)).toHaveLength(1);
          });
          await appendFor(sessionB, { write: 'b2' });
          await flushDebugSink(logPathB, `session-b-${name}`, sessionB);

          expect(tailWarnings(logPathA, file)).toHaveLength(1);
          expect(tailWarnings(logPathB, file)).toHaveLength(1);
          expect(fs.readFileSync(file, 'utf8')).toBe(
            '{"partial":\n{"write":"a1"}\n\n{"write":"a2"}\n\n' +
              '{"write":"b1"}\n\n{"write":"b2"}\n',
          );
        } finally {
          spy.mockRestore();
        }
      });
    });

    // 【補足】セッション未設定やファイル出力無効の間に起きた末尾検査失敗は「警告済み」として記録しない。
    // そうしないと、後でログが有効になったときに一度も警告が出ないまま抑止されてしまう。
    // 有効化後の最初の追記で 1 回警告し、その後は重複しないことを確認する。
    it('defers dedup until session and file logging are both enabled', async () => {
      const sessionId = `jsonl-tail-log-activation-${name}`;
      await withDebugLog(sessionId, true, async (logPath) => {
        const withoutSession = tmpFile('{"session":');
        const withoutFileOutput = tmpFile('{"output":');
        const error = Object.assign(new Error('read denied'), {
          code: 'EACCES',
        });
        const spy = denyTailProbe(error);

        try {
          debugLogger.setDebugLogSession(null);
          await append(withoutSession, { inactive: true });
          debugLogger.setDebugLogSession({ getSessionId: () => sessionId });
          await append(withoutSession, { active: true });
          await vi.waitFor(() => {
            expect(tailWarnings(logPath, withoutSession)).toHaveLength(1);
          });
          await append(withoutSession, { deduplicated: true });
          await flushDebugSink(logPath, `activation-session-${name}`);
          expect(tailWarnings(logPath, withoutSession)).toHaveLength(1);

          process.env['QWEN_DEBUG_LOG_FILE'] = '0';
          await append(withoutFileOutput, { disabled: true });
          process.env['QWEN_DEBUG_LOG_FILE'] = '1';
          await append(withoutFileOutput, { enabled: true });
          await vi.waitFor(() => {
            expect(tailWarnings(logPath, withoutFileOutput)).toHaveLength(1);
          });
          await flushDebugSink(logPath, `activation-output-${name}`);

          expect(tailWarnings(logPath)).toHaveLength(2);
          expect(tailWarnings(logPath, withoutSession)).toHaveLength(1);
          expect(tailWarnings(logPath, withoutFileOutput)).toHaveLength(1);
          expect(
            spy.mock.calls.filter(([, flags]) => flags === tailProbeFlags),
          ).toHaveLength(5);
        } finally {
          spy.mockRestore();
        }
      });
    });

    // 【補足】重複抑止の記録は最大 128 キー（メモリを無制限に使わないための上限）。
    // 129 個目のファイルは、配送済み・配送中の枠を追い出して入ることはできず、警告を省略する。
    // その後も配送済みのファイル（files[0]）は再警告されず、警告は合計 128 件のまま。
    it('keeps delivered suppressions when the diagnostic cache is full', async () => {
      const sessionId = `jsonl-tail-log-bound-${name}`;
      await withDebugLog(sessionId, true, async (logPath) => {
        const files = Array.from({ length: 129 }, () => tmpFile(''));
        const error = Object.assign(new Error('read denied'), {
          code: 'EACCES',
        });
        const spy = denyTailProbe(error);

        try {
          // A burst with no delivery settled in between: an in-flight slot owns
          // its suppression just as a delivered one does, so the bound must not
          // depend on delivery timing.
          // 途中で配送が完了しないまま一気に追記する。配送中の枠も配送済みの枠と同様に抑止を担っているので、
          // 上限の挙動が配送のタイミングに左右されてはならない。
          for (const [index, file] of files.entries()) {
            await append(file, { index });
          }
          await vi.waitFor(() => {
            expect(tailWarnings(logPath)).toHaveLength(128);
          });
          await flushDebugSink(logPath, `bound-${name}`);

          expect(tailWarnings(logPath)).toHaveLength(128);
          expect(tailWarnings(logPath, files[128])).toHaveLength(0);

          await append(files[0], { again: true });
          await append(files[128], { again: true });
          await flushDebugSink(logPath, `bound-recheck-${name}`);

          expect(tailWarnings(logPath)).toHaveLength(128);
          expect(tailWarnings(logPath, files[0])).toHaveLength(1);
          expect(
            spy.mock.calls.filter(([, flags]) => flags === tailProbeFlags),
          ).toHaveLength(files.length + 2);
        } finally {
          spy.mockRestore();
        }
      });
    });

    // 【補足】前のテストと対になる: 配送に失敗した枠なら追い出して新しいパスを受け入れる。
    it('evicts an undelivered entry to admit a new path', async () => {
      const sessionId = `jsonl-tail-log-evict-undelivered-${name}`;
      await withDebugLog(sessionId, true, async (logPath) => {
        // A directory at the log path makes every debug append fail, so no
        // entry is ever retained and eviction stays observable.
        // ログのパスにディレクトリを置くとデバッグログへの追記はすべて失敗するので、どの枠も保持（retained）されず、
        // 追い出しの挙動を観測できる。
        fs.mkdirSync(logPath, { recursive: true });
        const files = Array.from({ length: 129 }, () => tmpFile(''));
        const denySpy = denyTailProbe(
          Object.assign(new Error('read denied'), { code: 'EACCES' }),
        );
        const { spy: appendSpy, attempts } = trackDebugAppends(logPath);

        try {
          for (const [index, file] of files.entries()) {
            await append(file, { index });
            await vi.waitFor(() => {
              expect(attempts).toHaveLength(index + 1);
            });
            await settleDelivery(attempts[index]);
          }
          expect(await Promise.all(attempts)).toEqual(
            Array.from({ length: 129 }, () => false),
          );

          // files[0] was reclaimed to admit files[128], so it comes back with a
          // fresh three-attempt budget. A cache that never evicted would still
          // hold its spent entry and admit only two more attempts, so counting
          // one re-delivery alone would not pin eviction.
          // files[0] の枠は files[128] を受け入れるために回収されたので、新しい 3 回分の試行予算を持って戻ってくる。
          // 追い出しをしないキャッシュなら使い切った古い枠が残り、試行はあと 2 回しか許されないので、
          // 再配送を 1 回数えるだけでは追い出しを確定的に検証できない（だから 3 回試す）。
          for (let round = 0; round < 3; round++) {
            await append(files[0], { again: round });
            await vi.waitFor(() => {
              expect(attempts).toHaveLength(130 + round);
            });
            await settleDelivery(attempts[129 + round]);
          }
          expect(await Promise.all(attempts.slice(129))).toEqual([
            false,
            false,
            false,
          ]);

          // The sink is still a directory, so no warning could land.
          // 出力先はディレクトリのままなので、警告はどこにも書かれていない。
          expect(fs.statSync(logPath).isDirectory()).toBe(true);
          expect(debugLogger.isDebugLoggingDegraded()).toBe(true);
        } finally {
          appendSpy.mockRestore();
          denySpy.mockRestore();
        }
      });
    });

    // 【補足】3 回の試行を使い切った後のクールダウン（60 秒）の挙動。手順:
    //   1. ログパスをディレクトリにして 3 回失敗させる
    //   2. 同じパスで出力先を修復するが、まだクールダウン期間内なので試行しない（attempts は 3 のまま）
    //   3. 時計を 60 秒強進めると 1 回だけ試行し、今度は成功して警告が書かれる
    //   4. 配送済みになったので、その後の追記や次の期間でも再警告しない
    // vi.useFakeTimers({ toFake: ['Date'] }) は Date だけを偽物にする（setTimeout 等は本物のまま）。
    // shouldAdvanceTime: true で偽の時計も実時間に合わせて進み、advanceTimersByTime で早送りできる。
    it('delivers one warning after the cooldown window when the sink recovers', async () => {
      const sessionId = `jsonl-tail-log-cooldown-${name}`;
      await withDebugLog(sessionId, true, async (logPath) => {
        vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
        vi.setSystemTime(new Date('2026-11-20T00:00:00.000Z'));
        fs.mkdirSync(logPath, { recursive: true });
        const file = tmpFile('{"partial":');
        const denySpy = denyTailProbe(
          Object.assign(new Error('read denied'), { code: 'EACCES' }),
        );
        const { spy: appendSpy, attempts } = trackDebugAppends(logPath);

        try {
          for (let index = 0; index < 3; index++) {
            await append(file, { index });
            await vi.waitFor(() => {
              expect(attempts).toHaveLength(index + 1);
            });
            await settleDelivery(attempts[index]);
          }
          expect(await Promise.all(attempts)).toEqual([false, false, false]);

          // Repaired at the same path, but still inside the cooldown window.
          // 同じパスで修復したが、まだクールダウン期間内である。
          fs.rmdirSync(logPath);
          await append(file, { stage: 'inside-window' });
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(attempts).toHaveLength(3);

          vi.advanceTimersByTime(60_001);
          await append(file, { stage: 'recovered' });
          await vi.waitFor(() => {
            expect(attempts).toHaveLength(4);
          });
          expect(await settleDelivery(attempts[3])).toBe(true);
          expect(tailWarnings(logPath, file)).toHaveLength(1);

          // Delivered: neither further appends nor a later window re-warn.
          // 配送済み: 以降の追記でも、後のクールダウン期間でも再警告しない。
          await append(file, { stage: 'deduplicated' });
          vi.advanceTimersByTime(120_000);
          await append(file, { stage: 'later-window' });
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(attempts).toHaveLength(4);

          // The sink-health marker is itself a debug append, so drain it only
          // after the diagnostic attempt count is pinned.
          // 出力先の健全性確認用マーカー自体もデバッグログへの追記なので、診断の試行回数を確定させた後で流す。
          await flushDebugSink(logPath, `cooldown-${name}`);
          expect(tailWarnings(logPath, file)).toHaveLength(1);
          expect(fs.readFileSync(file, 'utf8')).toBe(
            '{"partial":\n{"index":0}\n\n{"index":1}\n\n{"index":2}\n\n' +
              '{"stage":"inside-window"}\n\n{"stage":"recovered"}\n\n' +
              '{"stage":"deduplicated"}\n\n{"stage":"later-window"}\n',
          );
        } finally {
          appendSpy.mockRestore();
          denySpy.mockRestore();
          vi.useRealTimers();
        }
      });
    });

    // 【補足】出力先が壊れたままなら、クールダウン期間ごとに試行は最大 1 回（期間内の 2 回目は試行しない）。
    // 恒久的に壊れた出力先に対して、追記のたびに書き込みを試みないようにするため。
    it('admits at most one retry attempt per cooldown window', async () => {
      const sessionId = `jsonl-tail-log-cooldown-bound-${name}`;
      await withDebugLog(sessionId, true, async (logPath) => {
        vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
        vi.setSystemTime(new Date('2026-11-20T00:00:00.000Z'));
        fs.mkdirSync(logPath, { recursive: true });
        const file = tmpFile('{"partial":');
        const denySpy = denyTailProbe(
          Object.assign(new Error('read denied'), { code: 'EACCES' }),
        );
        const { spy: appendSpy, attempts } = trackDebugAppends(logPath);

        try {
          for (let index = 0; index < 3; index++) {
            await append(file, { index });
            await vi.waitFor(() => {
              expect(attempts).toHaveLength(index + 1);
            });
            await settleDelivery(attempts[index]);
          }

          vi.advanceTimersByTime(60_001);
          await append(file, { probe: 1 });
          await vi.waitFor(() => {
            expect(attempts).toHaveLength(4);
          });
          await settleDelivery(attempts[3]);

          // Same window: the spent budget admits no second probe.
          // 同じ期間内: 予算を使い切っているので 2 回目の試行は許されない。
          await append(file, { probe: 2 });
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(attempts).toHaveLength(4);

          vi.advanceTimersByTime(60_001);
          await append(file, { probe: 3 });
          await vi.waitFor(() => {
            expect(attempts).toHaveLength(5);
          });
          await settleDelivery(attempts[4]);

          expect(await Promise.all(attempts)).toEqual([
            false,
            false,
            false,
            false,
            false,
          ]);
          expect(fs.statSync(logPath).isDirectory()).toBe(true);
          expect(fs.readFileSync(file, 'utf8')).toBe(
            '{"partial":\n{"index":0}\n\n{"index":1}\n\n{"index":2}\n\n' +
              '{"probe":1}\n\n{"probe":2}\n\n{"probe":3}\n',
          );
        } finally {
          appendSpy.mockRestore();
          denySpy.mockRestore();
          vi.useRealTimers();
        }
      });
    });

    // 【補足】古い配送の完了通知が、後から作られた新しい状態エントリを上書きしないこと（実装の
    // `diagnosedTailReadFailures.get(key) !== entry` のガード）。手順:
    //   1. 警告のログ書き込みを「ゲート」で止める仕組みを作る（警告以外のログは素通し）
    //   2. 1 回目の追記で警告 1 が配送中に → テスト用リセットで状態を捨て、2 回目の追記で警告 2 が配送中に
    //   3. 警告 1（孤立した古い配送）を失敗させても、新しいエントリは配送中のまま → 3 回目の追記で警告は増えない
    //   4. 警告 2 を通すと 1 件書かれ、以降は配送済みとして重複しない
    it('does not let a replaced pending delivery settle a newer entry', async () => {
      const sessionId = `jsonl-tail-log-stale-${name}`;
      await withDebugLog(sessionId, true, async (logPath) => {
        const file = tmpFile('{"partial":');
        const denySpy = denyTailProbe(
          Object.assign(new Error('read denied'), { code: 'EACCES' }),
        );
        const realAppend = fs.promises.appendFile.bind(fs.promises);
        const gates: Array<{
          open: () => void;
          fail: (error: Error) => void;
        }> = [];
        // Only tail diagnostics are held back; sink-health markers flow.
        // 止めるのは末尾検査の診断（警告）だけで、出力先の健全性確認用マーカーはそのまま流す。
        const appendSpy = vi
          .spyOn(fs.promises, 'appendFile')
          .mockImplementation((async (
            ...args: Parameters<typeof fs.promises.appendFile>
          ) => {
            if (
              args[0] !== logPath ||
              !String(args[1]).includes('Cannot inspect JSONL tail')
            ) {
              return realAppend(...args);
            }
            let open!: () => void;
            let fail!: (error: Error) => void;
            const gate = new Promise<void>((resolve, reject) => {
              open = resolve;
              fail = reject;
            });
            gates.push({ open, fail });
            await gate;
            return realAppend(...args);
          }) as typeof fs.promises.appendFile);

        try {
          await append(file, { stage: 'first' });
          await vi.waitFor(() => {
            expect(gates).toHaveLength(1);
          });
          // Eviction never reclaims an in-flight slot, so the remaining way an
          // entry is replaced mid-delivery is the test-only cache reset. The
          // guard must still keep the orphaned completion out of the new entry.
          // 追い出しは配送中の枠を決して回収しないので、配送の途中でエントリが置き換わる残りの経路は、
          // テスト専用のキャッシュリセットだけである。それでもガードは、孤立した完了通知を新しいエントリに
          // 反映させないようにしなければならない。
          _resetEnsuredDirsCacheForTest();
          await append(file, { stage: 'second' });
          await vi.waitFor(() => {
            expect(gates).toHaveLength(2);
          });

          // The orphaned attempt now fails. Its completion must not settle the
          // newer entry, which is still in flight.
          // ここで孤立した試行が失敗する。その完了通知が、まだ配送中である新しいエントリの状態を確定させてはならない。
          gates[0].fail(
            Object.assign(new Error('sink failed'), { code: 'EIO' }),
          );
          await new Promise<void>((resolve) => setImmediate(resolve));
          await append(file, { stage: 'still-pending' });
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(gates).toHaveLength(2);

          gates[1].open();
          await vi.waitFor(() => {
            expect(tailWarnings(logPath, file)).toHaveLength(1);
          });
          await append(file, { stage: 'retained' });
          await flushDebugSink(logPath, `stale-${name}`);

          expect(gates).toHaveLength(2);
          expect(tailWarnings(logPath, file)).toHaveLength(1);
          expect(fs.readFileSync(file, 'utf8')).toBe(
            '{"partial":\n{"stage":"first"}\n\n{"stage":"second"}\n\n' +
              '{"stage":"still-pending"}\n\n{"stage":"retained"}\n',
          );
        } finally {
          for (const gate of gates) gate.open();
          appendSpy.mockRestore();
          denySpy.mockRestore();
        }
      });
    });

    // 【補足】以下 4 つは Windows 以外でのみ実行（it.runIf）。mkfifo で作る本物の FIFO（名前付きパイプ）や、
    // stat と open の間にファイルが入れ替わる競合状態（TOCTOU）を扱う。
    // このテスト: FIFO への追記結果（成功 or エラーコード）が、Node 標準の appendFile と同じになること。
    // FIFO は読み手がいないと書き込みでブロックするので、先にノンブロッキングで読み手を開いておき、
    // drainRecord で書かれた 1 レコードを読み出して確認する。
    it.runIf(process.platform !== 'win32')(
      'matches the native append outcome for a real FIFO',
      async () => {
        const fifo = tmpPath('fifo');
        const record = Buffer.from('{"next":true}\n', 'utf8');
        execFileSync('mkfifo', [fifo]);
        const reader = fs.openSync(fifo, tailProbeFlags);
        const drainRecord = () => {
          const received = Buffer.alloc(record.length);
          const bytesRead = fs.readSync(
            reader,
            received,
            0,
            received.length,
            null,
          );
          expect(bytesRead).toBe(record.length);
          expect(received).toEqual(record);
        };
        try {
          let nativeError: NodeJS.ErrnoException | undefined;
          try {
            if (name === 'writeLine') {
              await fs.promises.appendFile(fifo, record, { flush: true });
            } else {
              fs.appendFileSync(fifo, record, { flush: true });
            }
          } catch (error) {
            nativeError = error as NodeJS.ErrnoException;
          }
          drainRecord();

          const result = Promise.resolve().then(() =>
            append(fifo, { next: true }),
          );
          if (nativeError) {
            await expect(result).rejects.toMatchObject({
              code: nativeError.code,
            });
          } else {
            await expect(result).resolves.toBeUndefined();
          }
          drainRecord();
        } finally {
          fs.closeSync(reader);
        }
      },
    );

    // 【補足】stat で「ファイルが無い」と判定した直後に、別プロセスが書きかけのファイル（'{"old":'）を作った場合。
    // 「新規ファイルだから末尾検査不要」と決めつけず、追記時の状態に基づいて改行を補うこと。
    // stat をスパイし、失敗した直後にファイルを作ることで競合を再現する。
    it.runIf(process.platform !== 'win32')(
      'delimits a torn file created after a missing-path stat',
      async () => {
        const file = tmpPath('created-after-missing-stat');
        const createAfterStat = () => {
          fs.writeFileSync(file, '{"old":');
        };
        const statSpy =
          name === 'writeLine'
            ? (() => {
                const stat = fs.promises.stat.bind(fs.promises);
                return vi
                  .spyOn(fs.promises, 'stat')
                  .mockImplementation(async (...args) => {
                    try {
                      return await stat(...args);
                    } catch (error) {
                      if (args[0] === file) createAfterStat();
                      throw error;
                    }
                  });
              })()
            : (() => {
                const stat = fs.statSync.bind(fs);
                return vi
                  .spyOn(fs, 'statSync')
                  .mockImplementation((...args) => {
                    try {
                      return stat(...args);
                    } catch (error) {
                      if (args[0] === file) createAfterStat();
                      throw error;
                    }
                  });
              })();

        try {
          await append(file, { next: true });
          expect(statSpy).toHaveBeenCalledWith(file);
          expect(fs.readFileSync(file, 'utf8')).toBe(
            '{"old":\n{"next":true}\n',
          );
        } finally {
          statSpy.mockRestore();
        }
      },
    );

    // 【補足】stat した時点ではディレクトリ（通常ファイルではない）だったパスが、直後に書きかけの
    // 通常ファイルへ置き換わった場合も、同様に改行を補って追記すること。
    it.runIf(process.platform !== 'win32')(
      'delimits a torn file that replaces a non-regular path after stat',
      async () => {
        const file = tmpPath('type-replaced-after-stat');
        fs.mkdirSync(file);
        const replaceAfterStat = () => {
          fs.rmdirSync(file);
          fs.writeFileSync(file, '{"old":');
        };
        const statSpy =
          name === 'writeLine'
            ? (() => {
                const stat = fs.promises.stat.bind(fs.promises);
                return vi
                  .spyOn(fs.promises, 'stat')
                  .mockImplementation(async (...args) => {
                    const stats = await stat(...args);
                    if (args[0] === file) replaceAfterStat();
                    return stats;
                  });
              })()
            : (() => {
                const stat = fs.statSync.bind(fs);
                return vi
                  .spyOn(fs, 'statSync')
                  .mockImplementation((...args) => {
                    const stats = stat(...args);
                    if (args[0] === file) replaceAfterStat();
                    return stats;
                  });
              })();

        try {
          await append(file, { next: true });
          expect(statSpy).toHaveBeenCalledWith(file);
          expect(fs.readFileSync(file, 'utf8')).toBe(
            '{"old":\n{"next":true}\n',
          );
        } finally {
          statSpy.mockRestore();
        }
      },
    );

    // 【補足】stat で FIFO と分かった場合は、末尾検査のために開かない（FIFO を読むとデータを横取りしてしまう）。
    // 末尾検査の open と追記をスパイで失敗させ、検査の open が 0 回・stat は呼ばれた・追記は 1 回試みたことを確認する。
    it.runIf(process.platform !== 'win32')(
      'does not open a FIFO just to inspect its tail',
      async () => {
        const fifo = tmpPath('fifo-no-probe');
        execFileSync('mkfifo', [fifo]);
        const reader = fs.openSync(fifo, tailProbeFlags);
        const asyncStatSpy = vi.spyOn(fs.promises, 'stat');
        const syncStatSpy = vi.spyOn(fs, 'statSync');
        const probeSpy = denyTailProbe(new Error('unexpected FIFO probe'));
        const appendSpy =
          name === 'writeLine'
            ? vi.spyOn(fs.promises, 'appendFile').mockImplementation(() => {
                throw new Error('append without probe');
              })
            : vi.spyOn(fs, 'appendFileSync').mockImplementation(() => {
                throw new Error('append without probe');
              });

        try {
          await expect(
            Promise.resolve().then(() => append(fifo, { next: true })),
          ).rejects.toThrow('append without probe');
          expect(
            probeSpy.mock.calls.filter(([, flags]) => flags === tailProbeFlags),
          ).toHaveLength(0);
          expect(
            (name === 'writeLine' ? asyncStatSpy : syncStatSpy).mock.calls,
          ).toContainEqual([fifo]);
          expect(appendSpy).toHaveBeenCalledOnce();
        } finally {
          appendSpy.mockRestore();
          probeSpy.mockRestore();
          asyncStatSpy.mockRestore();
          syncStatSpy.mockRestore();
          fs.closeSync(reader);
        }
      },
    );

    // 【補足】追記用に開いたファイル（フラグ 'a'）に対する fstat が失敗しても、そのディスクリプタを閉じること
    // （fd リークの防止）。非同期版は FileHandle.stat を、同期版は fs.fstatSync を失敗させる。
    // エラーメッセージにはファイルパスの文脈（`(file: ...)`）が付与されることも確認している。
    it('closes the append descriptor when fstat fails', async () => {
      const file = tmpPath('append-stat-fails');
      const error = Object.assign(new Error('fstat failed'), { code: 'EIO' });
      const fstatSync = fs.fstatSync.bind(fs);
      let descriptor: number | undefined;

      if (name === 'writeLine') {
        const open = fs.promises.open.bind(fs.promises);
        let writer: fs.promises.FileHandle | undefined;
        const openSpy = vi
          .spyOn(fs.promises, 'open')
          .mockImplementation(async (...args) => {
            const handle = await open(...args);
            if (args[0] === file && args[1] === 'a') {
              writer = handle;
              descriptor = handle.fd;
              vi.spyOn(handle, 'stat').mockRejectedValue(error);
              vi.spyOn(handle, 'close');
            }
            return handle;
          });

        try {
          await expect(append(file, { next: true })).rejects.toMatchObject({
            code: 'EIO',
          });
          // This fstat runs inside the ENOENT recovery catch, so it reaches the
          // caller only through the recovery rethrow's file context.
          // この fstat は ENOENT からの回復処理の catch 内で実行されるので、呼び出し元へは
          // 回復処理が投げ直す際に付けるファイル文脈を通じてのみ届く。
          expect(error.message).toBe(`fstat failed (file: ${file})`);
          expect(writer?.close).toHaveBeenCalledOnce();
          expect(writer?.fd).toBe(-1);
        } finally {
          openSpy.mockRestore();
          if (writer && writer.fd >= 0) await writer.close();
        }
      } else {
        const openSync = fs.openSync.bind(fs);
        const openSpy = vi
          .spyOn(fs, 'openSync')
          .mockImplementation((...args) => {
            const result = openSync(...args);
            if (args[0] === file && args[1] === 'a') descriptor = result;
            return result;
          });
        const fstatSpy = vi
          .spyOn(fs, 'fstatSync')
          .mockImplementation((...args) => {
            if (args[0] === descriptor) throw error;
            return fstatSync(...args);
          });
        const closeSpy = vi.spyOn(fs, 'closeSync');

        try {
          await expect(
            Promise.resolve().then(() => append(file, { next: true })),
          ).rejects.toMatchObject({ code: 'EIO' });
          expect(error.message).toBe(`fstat failed (file: ${file})`);
          expect(closeSpy).toHaveBeenCalledWith(descriptor);
          let closeError: unknown;
          try {
            fstatSync(descriptor!);
          } catch (error) {
            closeError = error;
          }
          expect(closeError).toMatchObject({ code: 'EBADF' });
        } finally {
          fstatSpy.mockRestore();
          closeSpy.mockRestore();
          openSpy.mockRestore();
        }
      }
    });

    // 【補足】新規ファイル（ENOENT の分岐）では、実装は追記用ハンドル（writer）を自分で開いて検証し、
    // そのハンドル経由で追記 → sync（ディスクへの書き出し。fsync）→ close する。
    // appendFile の第 1 引数がパス名ではなくそのハンドル／fd であること、close 後の fd が無効（EBADF）であることを確認する。
    it('appends through the validated writer, then syncs and closes it', async () => {
      // A missing path takes the ENOENT branch, which keeps an explicit writer.
      // 存在しないパスは ENOENT の分岐に入り、そこでは明示的な書き込みハンドル（writer）を保持する。
      const file = tmpPath('writer-lifecycle');
      let writer: fs.promises.FileHandle | undefined;
      let descriptor: number | undefined;
      const open = fs.promises.open.bind(fs.promises);
      const openSync = fs.openSync.bind(fs);
      const openSpy =
        name === 'writeLine'
          ? vi
              .spyOn(fs.promises, 'open')
              .mockImplementation(async (...args) => {
                const handle = await open(...args);
                if (args[0] === file && args[1] === 'a') {
                  writer = handle;
                  vi.spyOn(handle, 'sync');
                  vi.spyOn(handle, 'close');
                }
                return handle;
              })
          : vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
              const result = openSync(...args);
              if (args[0] === file && args[1] === 'a') descriptor = result;
              return result;
            });
      const appendSpy =
        name === 'writeLine'
          ? vi.spyOn(fs.promises, 'appendFile')
          : vi.spyOn(fs, 'appendFileSync');
      const closeSpy =
        name === 'writeLine' ? undefined : vi.spyOn(fs, 'closeSync');

      try {
        await append(file, { next: true });
        const target = name === 'writeLine' ? writer : descriptor;
        expect(target).toBeDefined();
        expect(appendSpy.mock.calls[0]?.[0]).toBe(target);
        if (name === 'writeLine') {
          expect(writer?.sync).toHaveBeenCalled();
          expect(writer?.close).toHaveBeenCalledOnce();
          expect(writer?.fd).toBe(-1);
        } else {
          expect(closeSpy).toHaveBeenCalledWith(descriptor);
          let closeError: unknown;
          try {
            fs.fstatSync(descriptor!);
          } catch (error) {
            closeError = error;
          }
          expect(closeError).toMatchObject({ code: 'EBADF' });
        }
        expect(fs.readFileSync(file, 'utf8')).toBe('{"next":true}\n');
      } finally {
        openSpy.mockRestore();
        appendSpy.mockRestore();
        closeSpy?.mockRestore();
      }
    });

    // 【補足】ディスクへの書き出し（flush / sync）が失敗した場合、書き込み成功と偽らずにエラーを呼び出し元へ伝え、
    // それでもハンドルは閉じること。会話記録が永続化されたと誤認すると、クラッシュ時にデータを失う恐れがあるため。
    it('propagates a writer flush failure and still closes the writer', async () => {
      const file = tmpPath('writer-flush-fails');
      const failure = Object.assign(new Error('flush failed'), { code: 'EIO' });
      let writer: fs.promises.FileHandle | undefined;
      let descriptor: number | undefined;
      const open = fs.promises.open.bind(fs.promises);
      const openSync = fs.openSync.bind(fs);
      const openSpy =
        name === 'writeLine'
          ? vi
              .spyOn(fs.promises, 'open')
              .mockImplementation(async (...args) => {
                const handle = await open(...args);
                if (args[0] === file && args[1] === 'a') {
                  writer = handle;
                  vi.spyOn(handle, 'sync').mockRejectedValue(failure);
                  vi.spyOn(handle, 'close');
                }
                return handle;
              })
          : vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
              const result = openSync(...args);
              if (args[0] === file && args[1] === 'a') descriptor = result;
              return result;
            });
      // Async flushes through the explicit sync(); sync flushes inside
      // appendFileSync's flush:true.
      // 非同期版は明示的な sync() で書き出し、同期版は appendFileSync の flush:true の内部で書き出す。
      // 【補足】そのため失敗させる対象が版ごとに異なる（非同期版は handle.sync、同期版は appendFileSync）。
      const flushSpy =
        name === 'writeLine'
          ? undefined
          : vi.spyOn(fs, 'appendFileSync').mockImplementation(() => {
              throw failure;
            });
      const closeSpy =
        name === 'writeLine' ? undefined : vi.spyOn(fs, 'closeSync');

      try {
        await expect(
          Promise.resolve().then(() => append(file, { next: true })),
        ).rejects.toBe(failure);
        if (name === 'writeLine') {
          expect(writer?.close).toHaveBeenCalledOnce();
          expect(writer?.fd).toBe(-1);
          // The record reached the file before the flush failed. The failure
          // still propagates instead of being reported as a durable write.
          // レコードは書き出しの失敗前にファイルへ届いている。それでも失敗は、永続化済みの書き込みとして
          // 扱われることなく呼び出し元へ伝わる。
          expect(fs.readFileSync(file, 'utf8')).toBe('{"next":true}\n');
        } else {
          expect(closeSpy).toHaveBeenCalledWith(descriptor);
          expect(fs.readFileSync(file, 'utf8')).toBe('');
        }
      } finally {
        openSpy.mockRestore();
        flushSpy?.mockRestore();
        closeSpy?.mockRestore();
      }
    });

    // 【補足】既存で末尾を読めるファイルの場合は、ハンドルを保持せずパス名指定で追記する（軽い経路）。
    it('appends by pathname without retaining a writer for a readable file', async () => {
      const file = tmpFile('{"existing":true}\n');
      const appendSpy =
        name === 'writeLine'
          ? vi.spyOn(fs.promises, 'appendFile')
          : vi.spyOn(fs, 'appendFileSync');

      try {
        await append(file, { next: true });
        // A retained writer would appear here as a handle/descriptor, so the
        // pathname proves the explicit sync()/close() path did not run.
        // 書き込みハンドルを保持していればここにはハンドル／ディスクリプタが現れるはずなので、
        // パス名であることが、明示的な sync()/close() の経路を通らなかった証拠になる。
        expect(appendSpy.mock.calls[0]?.[0]).toBe(file);
        expect(fs.readFileSync(file, 'utf8')).toBe(
          '{"existing":true}\n{"next":true}\n',
        );
      } finally {
        appendSpy.mockRestore();
      }
    });

    it.runIf(process.platform !== 'win32')(
      'targets the FIFO writer handle and closes it after a failed append',
      async () => {
        // 【補足】FIFO への追記は、パス名ではなく開いた書き込みハンドル経由で行い（開き直すと別の相手に
        // つながりうるため【推測】）、追記が失敗してもそのハンドルを閉じることを確認する。
        const fifo = tmpPath('fifo-writer-handle');
        execFileSync('mkfifo', [fifo]);
        // A reader must exist so the append-only open does not block.
        // 追記専用の open がブロックしないよう、読み手が存在している必要がある。
        const reader = fs.openSync(fifo, tailProbeFlags);
        const failure = Object.assign(new Error('append failed'), {
          code: 'EIO',
        });
        let writer: fs.promises.FileHandle | undefined;
        let descriptor: number | undefined;
        const open = fs.promises.open.bind(fs.promises);
        const openSync = fs.openSync.bind(fs);
        const openSpy =
          name === 'writeLine'
            ? vi
                .spyOn(fs.promises, 'open')
                .mockImplementation(async (...args) => {
                  const handle = await open(...args);
                  if (args[0] === fifo && args[1] === 'a') {
                    writer = handle;
                    vi.spyOn(handle, 'close');
                  }
                  return handle;
                })
            : vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
                const result = openSync(...args);
                if (args[0] === fifo && args[1] === 'a') descriptor = result;
                return result;
              });
        const appendSpy =
          name === 'writeLine'
            ? vi.spyOn(fs.promises, 'appendFile').mockRejectedValue(failure)
            : vi.spyOn(fs, 'appendFileSync').mockImplementation(() => {
                throw failure;
              });
        const closeSpy =
          name === 'writeLine' ? undefined : vi.spyOn(fs, 'closeSync');

        try {
          await expect(
            Promise.resolve().then(() => append(fifo, { next: true })),
          ).rejects.toBe(failure);
          expect(appendSpy.mock.calls[0]?.[0]).toBe(
            name === 'writeLine' ? writer : descriptor,
          );
          if (name === 'writeLine') {
            expect(writer?.close).toHaveBeenCalledOnce();
            expect(writer?.fd).toBe(-1);
          } else {
            expect(closeSpy).toHaveBeenCalledWith(descriptor);
          }
        } finally {
          openSpy.mockRestore();
          appendSpy.mockRestore();
          closeSpy?.mockRestore();
          fs.closeSync(reader);
        }
      },
    );

    // 【補足】ディスクリプタ経由の read のエラーには Node がファイルパスを付けないので、致命的なエラーで
    // 追記を中止するときは実装がメッセージに `(file: パス)` を付け足す（どのファイルで失敗したか分かるように）。
    // 一方、メッセージに既にパスが含まれる場合は重複して付けない（次のテスト）。
    it('names the file when a descriptor-based tail read fails fatally', async () => {
      const original = '{"existing":true}';
      const file = tmpFile(original);
      const failure = Object.assign(new Error('read failed'), { code: 'EIO' });
      const open = fs.promises.open.bind(fs.promises);
      const openSpy =
        name === 'writeLine'
          ? vi
              .spyOn(fs.promises, 'open')
              .mockImplementation(async (...args) => {
                const handle = await open(...args);
                if (args[1] === tailProbeFlags) {
                  vi.spyOn(handle, 'read').mockRejectedValue(failure);
                }
                return handle;
              })
          : undefined;
      const readSpy =
        name === 'writeLine'
          ? undefined
          : vi.spyOn(fs, 'readSync').mockImplementation(() => {
              throw failure;
            });

      try {
        await expect(
          Promise.resolve().then(() => append(file, { next: true })),
        ).rejects.toBe(failure);
        expect(failure.message).toBe(`read failed (file: ${file})`);
        expect(failure.code).toBe('EIO');
        expect(fs.readFileSync(file, 'utf8')).toBe(original);
      } finally {
        openSpy?.mockRestore();
        readSpy?.mockRestore();
      }
    });

    it('does not restate a path the error already names', async () => {
      const file = tmpFile('{"existing":true}');
      const message = `EIO: i/o error, open '${file}'`;
      const failure = Object.assign(new Error(message), { code: 'EIO' });
      const spy = denyTailProbe(failure);

      try {
        await expect(
          Promise.resolve().then(() => append(file, { next: true })),
        ).rejects.toBe(failure);
        expect(failure.message).toBe(message);
        expect(fs.readFileSync(file, 'utf8')).toBe('{"existing":true}');
      } finally {
        spy.mockRestore();
      }
    });

    // 【補足】末尾を読める空ファイルなら区切りの改行は不要（先頭に空行を作らない）。
    it('does not prepend a newline to an existing empty file', async () => {
      const file = tmpFile('');

      await append(file, { empty: true });

      expect(fs.readFileSync(file, 'utf8')).toBe('{"empty":true}\n');
    });
  });

  // 【補足】ここからは describe.each の外。実ファイルで書いて読み戻す基本的な往復（round-trip）テスト。
  it('writeLine round-trips through read() with flush:true appended records', async () => {
    const file = tmpPath('wl');
    await writeLine(file, { kind: 'a', n: 1 });
    await writeLine(file, { kind: 'b', n: 2 });
    await writeLine(file, { kind: 'c', n: 3 });

    const records = await read(file);
    expect(records).toEqual([
      { kind: 'a', n: 1 },
      { kind: 'b', n: 2 },
      { kind: 'c', n: 3 },
    ]);
    // No `}{` glue: each line is its own well-formed record.
    // `}{` の連結がなく、各行がそれぞれ正しい形式の 1 レコードになっていること。
    const raw = fs.readFileSync(file, 'utf8');
    expect(raw).toBe(
      '{"kind":"a","n":1}\n{"kind":"b","n":2}\n{"kind":"c","n":3}\n',
    );
  });

  // 【補足】前回の追記が途中で中断された（クラッシュ等で書きかけの行が残った）ファイルへ追記する場合、
  // 末尾検査で改行が無いことを検出して改行を補い、次のレコードが書きかけの行とくっつかないこと。
  // 読み込むと書きかけの行だけが捨てられ、parent・next・last は失われない。
  it('writeLine preserves the next record after an interrupted append', async () => {
    const parent = { uuid: 'parent' };
    const file = tmpFile(
      `${JSON.stringify(parent)}\n{"uuid":"partial","sessionId":"sess`,
    );
    const next = { uuid: 'next', parentUuid: 'parent' };

    await writeLine(file, next);
    await writeLine(file, { uuid: 'last', parentUuid: 'next' });

    expect(fs.readFileSync(file, 'utf8')).toBe(
      `${JSON.stringify(parent)}\n{"uuid":"partial","sessionId":"sess\n` +
        '{"uuid":"next","parentUuid":"parent"}\n' +
        '{"uuid":"last","parentUuid":"next"}\n',
    );
    await expect(read(file)).resolves.toEqual([
      parent,
      next,
      { uuid: 'last', parentUuid: 'next' },
    ]);
  });

  it('writeLineSync appends well-formed records with trailing newlines', () => {
    const file = tmpPath('wls');
    writeLineSync(file, { sync: true, i: 0 });
    writeLineSync(file, { sync: true, i: 1 });

    expect(fs.readFileSync(file, 'utf8')).toBe(
      '{"sync":true,"i":0}\n{"sync":true,"i":1}\n',
    );
  });

  it('writeLineSync preserves the next record after an interrupted append', () => {
    const file = tmpFile(
      '{"uuid":"parent"}\n{"uuid":"partial","sessionId":"sess',
    );
    const next = { uuid: 'next', parentUuid: 'parent' };

    writeLineSync(file, next);

    expect(fs.readFileSync(file, 'utf8')).toBe(
      '{"uuid":"parent"}\n{"uuid":"partial","sessionId":"sess\n' +
        '{"uuid":"next","parentUuid":"parent"}\n',
    );
  });

  // 【補足】write() はファイル全体を原子的（atomic）に置き換える: 一時ファイルに書いてから rename するので、
  // 途中で落ちても中途半端な内容が残らない。置き換え後に一時ファイルの残骸が無いことも確認する。
  it('write() full-file replaces existing content via atomic write', async () => {
    const file = tmpPath('wf');
    await writeLine(file, { v: 1 });
    await writeLine(file, { v: 2 });
    expect((await read(file)).length).toBe(2);

    // Replace the entire file via the sync write() helper.
    // 同期版の write() ヘルパーでファイル全体を置き換える。
    write(file, [{ v: 10 }, { v: 20 }, { v: 30 }]);

    expect(await read(file)).toEqual([{ v: 10 }, { v: 20 }, { v: 30 }]);
    // No tmp residue from atomicWriteFileSync.
    // atomicWriteFileSync の一時ファイルが残っていないこと。
    const dirEntries = fs
      .readdirSync(tmpRoot)
      .filter((f) => f.startsWith(path.basename(file)));
    expect(dirEntries).toEqual([path.basename(file)]);
  });

  // The other write() tests target the pre-created tmpRoot, so only the
  // parent-dirs case exercises the mkdirSync branch; dropping it would make
  // write() fail with ENOENT only for a brand-new subdirectory.
  // 他の write() のテストは事前に作成済みの tmpRoot に書くので、mkdirSync の分岐を通るのは
  // 親ディレクトリ作成のケースだけである。その分岐を消すと、新しいサブディレクトリの場合に限って
  // write() が ENOENT で失敗するようになる。
  // 【注意: 実装との差異】このコメントは内容上、直後の「空配列」のテストではなく、
  // 下の 'write() creates parent dirs when missing' のテストについての説明である（置き場所がずれている）。
  it('write() with an empty array leaves a genuinely empty file', async () => {
    const file = tmpPath('we');
    await writeLine(file, { v: 1 });
    expect(exists(file)).toBe(true);

    // Clearing the file must not leave a stray newline behind: a 1-byte file
    // makes exists() (size > 0) disagree with read() (no records).
    // ファイルを空にするとき、余計な改行を残してはならない。1 バイトのファイルだと、
    // exists()（サイズ > 0 で true）と read()（レコードなし）の判定が食い違ってしまう。
    write(file, []);

    expect(fs.readFileSync(file, 'utf8')).toBe('');
    expect(fs.statSync(file).size).toBe(0);
    expect(await read(file)).toEqual([]);
    expect(exists(file)).toBe(false);
  });

  it('write() creates parent dirs when missing', () => {
    const nested = path.join(tmpRoot, 'a', 'b', 'c', 'file.jsonl');
    write(nested, [{ x: 1 }]);
    expect(fs.readFileSync(nested, 'utf-8')).toBe('{"x":1}\n');
  });
});
