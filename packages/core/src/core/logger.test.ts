/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/core/src/core/logger.ts の Logger クラスの単体テスト。
// Logger はユーザー入力履歴（↑キーで呼び戻すプロンプト履歴。プロジェクト共有の logs.json）と、
// タグ付きの会話チェックポイント（checkpoint-<タグ>.json）をディスクに永続化するクラスで、
// packages/cli/src/ui/hooks/useLogger.ts や AppContainer.tsx（キャンセル時の取り消し）、
// /delete コマンド（セッション削除時の履歴パージ）から使われる。
// テストは HOME を一時ディレクトリに差し替えて「本物のファイルシステム」に書き込み、
// atomicWriteFile や fs.readFile を必要なときだけ失敗させて異常系を再現する。
// 特に重要なのは、複数インスタンス・非同期操作の並行実行時に履歴が失われないこと（書き込みキュー）と、
// 「楽観的にメモリから先に消し、ディスク失敗時は元に戻す」整合性の契約。
import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  afterAll,
} from 'vitest';
import type { LogEntry } from './logger.js';
import {
  Logger,
  MessageSenderType,
  encodeTagName,
  decodeTagName,
} from './logger.js';
import { Storage } from '../config/storage.js';
import { getProjectHash } from '../utils/paths.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { promises as fs, existsSync } from 'node:fs';
import path from 'node:path';
import type { Content } from '@google/genai';
import { modelText, userText } from '../test-utils/model-fixtures.js';

import os from 'node:os';

// 【補足】期待するファイル配置の定数。名前は Gemini CLI 由来だが実際のディレクトリは `.qwen`。
// SSH は「削除されるべき機密っぽいプロンプト」の例として使う文字列。
const GEMINI_DIR_NAME = '.qwen';
const TMP_DIR_NAME = 'tmp';
const LOG_FILE_NAME = 'logs.json';
const CHECKPOINT_FILE_NAME = 'checkpoint.json';
const USER = MessageSenderType.USER;
const SSH = 'ssh root@prod-db';

const projectDir = process.cwd();
const hash = getProjectHash(projectDir);
const TEST_HOME_DIR = path.join(os.tmpdir(), 'qwen-core-logger-home');

let originalHome: string | undefined;
let originalRuntimeDir: string | undefined;
let testGeminiDir: string;
let testLogFilePath: string;
let testCheckpointFilePath: string;

// 【補足】期待されるパス（~/.qwen/tmp/<プロジェクトハッシュ>/logs.json など）を、現在の HOME から計算し直す。
// beforeEach で HOME を差し替えた後に呼ぶ必要がある。
const setTestPaths = () => {
  testGeminiDir = path.join(os.homedir(), GEMINI_DIR_NAME, TMP_DIR_NAME, hash);
  testLogFilePath = path.join(testGeminiDir, LOG_FILE_NAME);
  testCheckpointFilePath = path.join(testGeminiDir, CHECKPOINT_FILE_NAME);
};

async function cleanupLogAndCheckpointFiles() {
  try {
    if (!testGeminiDir) return;
    await fs.rm(testGeminiDir, { recursive: true, force: true });
  } catch (_error) {
    // Ignore errors, as the directory may not exist, which is fine.
    // エラーは無視する。ディレクトリが存在しない場合もあり、それは問題ない。
  }
}

// 【補足】ディスク上の logs.json を直接読んで返す（Logger を経由しない検証用）。ファイルが無ければ空配列。
// `(error as NodeJS.ErrnoException).code` は Node.js のファイルエラーのコード（ENOENT = 存在しない）を読むための型アサーション。
async function readLogFile(): Promise<LogEntry[]> {
  try {
    const content = await fs.readFile(testLogFilePath, 'utf-8');
    return JSON.parse(content) as LogEntry[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

// 【補足】以下はテストを短く書くための小さなヘルパー群:
// - messagesOnDisk / sessionsOnDisk: ディスク上の message / sessionId の一覧
// - checkpointFile: エンコード済みタグからチェックポイントファイルのパスを作る
// - eacces: 権限エラー（EACCES）を模した Error
// - failNextWrite / failNextRead: 次の 1 回の書き込み / 読み込みだけを失敗させる（ディスクフル・権限エラーの再現）
// - restoreEnv: 環境変数を元の値に戻す（元が未定義なら削除）
const messagesOnDisk = async () => (await readLogFile()).map((e) => e.message);
const sessionsOnDisk = async () =>
  (await readLogFile()).map((e) => e.sessionId);
const checkpointFile = (encodedTag: string) =>
  path.join(testGeminiDir, `checkpoint-${encodedTag}.json`);
const pathExists = (p: string) =>
  fs
    .access(p)
    .then(() => true)
    .catch(() => false);
const eacces = () =>
  Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
const failNextWrite = () =>
  vi.mocked(atomicWriteFile).mockRejectedValueOnce(new Error('Disk full'));
const failNextRead = () =>
  vi
    .spyOn(fs, 'readFile')
    .mockRejectedValueOnce(new Error('Permission denied'));
const restoreEnv = (key: string, value: string | undefined) => {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
};

// 【補足】Logger の生成ヘルパー。Storage(process.cwd()) によりこのリポジトリをプロジェクトとして扱う。
// initLogger は initialize()（ディレクトリ作成と logs.json の読み込み）まで済ませたものを返す。
// userEntry は USER 種別の LogEntry を組み立てる。
const newLogger = (sessionId: string) =>
  new Logger(sessionId, new Storage(process.cwd()));
async function initLogger(sessionId: string) {
  const logger = newLogger(sessionId);
  await logger.initialize();
  return logger;
}
const userEntry = (
  sessionId: string,
  messageId: number,
  timestamp: string,
  message: string,
): LogEntry => ({ sessionId, messageId, timestamp, type: USER, message });

// Tags and their on-disk encodings, shared by the save and load tables.
// タグと、そのディスク上でのエンコード結果。保存・読み込み両方のテーブル駆動テストで共有する。
// 【補足】非 ASCII 文字はパーセントエンコードされ、'../../secret' のようなパス区切りも %2F に変換される。
// これによりタグ名を使ったディレクトリトラバーサル（意図しない場所への書き込み）を防ぐ。
const TAG_CASES = [
  { tag: 'test-tag', encodedTag: 'test-tag' },
  { tag: '你好世界', encodedTag: '%E4%BD%A0%E5%A5%BD%E4%B8%96%E7%95%8C' },
  {
    tag: 'japanese-ひらがなひらがな形声',
    encodedTag:
      'japanese-%E3%81%B2%E3%82%89%E3%81%8C%E3%81%AA%E3%81%B2%E3%82%89%E3%81%8C%E3%81%AA%E5%BD%A2%E5%A3%B0',
  },
  { tag: '../../secret', encodedTag: '..%2F..%2Fsecret' },
];

// 【補足】セッション ID を固定値にするモック。
vi.mock('../utils/session.js', () => ({
  sessionId: 'test-session-id',
}));

// Re-export the real atomicWriteFile so tests can override individual
// calls (e.g. .mockRejectedValueOnce) while preserving normal behavior.
// The default implementation is re-attached in `beforeEach` because the
// suite calls `vi.resetAllMocks()` which strips vi.fn(impl) back to no-op.
//
// 日本語
// 本物の atomicWriteFile を vi.fn で包んで再エクスポートし、通常は本来の動作を保ちつつ、
// 個々の呼び出しだけを上書き（例: .mockRejectedValueOnce）できるようにする。
// このスイートは `vi.resetAllMocks()` を呼び、vi.fn(impl) を何もしない関数に戻してしまうため、
// 既定の実装は `beforeEach` で付け直している。
// 【補足】atomicWriteFile は一時ファイルに書いてからリネームする「原子的な書き込み」で、
// 書き込み途中のクラッシュでファイルが壊れるのを防ぐ（utils/atomicFileWrite.ts）。
vi.mock('../utils/atomicFileWrite.js', async () => {
  const actual = await vi.importActual<
    typeof import('../utils/atomicFileWrite.js')
  >('../utils/atomicFileWrite.js');
  return {
    ...actual,
    atomicWriteFile: vi.fn(actual.atomicWriteFile),
  };
});

// 【補足】本物の atomicWriteFile への参照。トップレベル await（ESM ではモジュール直下で await が使える）で取得する。
const realAtomicWriteFile = (
  await vi.importActual<typeof import('../utils/atomicFileWrite.js')>(
    '../utils/atomicFileWrite.js',
  )
).atomicWriteFile;

// 【補足】デバッグロガーをコンソール出力に差し替える（失敗時のログをテスト出力で確認しやすくするため）。
vi.mock('../utils/debugLogger.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../utils/debugLogger.js')>();
  return {
    ...original,
    createDebugLogger: () => ({
      debug: (...args: unknown[]) => console.debug(...args),
      info: (...args: unknown[]) => console.info(...args),
      warn: (...args: unknown[]) => console.warn(...args),
      error: (...args: unknown[]) => console.error(...args),
    }),
  };
});

describe('Logger', () => {
  let logger: Logger;
  const testSessionId = 'test-session-id';
  const conversation: Content[] = [userText('Hello'), modelText('Hi there')];
  // 【補足】history は ↑キー履歴（getPreviousUserMessages）を取得するヘルパー。引数省略時は共通の logger を使う。
  const history = (l: Logger = logger) => l.getPreviousUserMessages();
  // A logger that close() has forced into the uninitialized state.
  // close() によって強制的に「未初期化」状態にした Logger。
  const uninitialized = () => {
    const l = newLogger(testSessionId);
    l.close();
    return l;
  };

  // 【補足】各テスト前の準備: モックのリセット、フェイクタイマーで時刻を 2025-01-01T12:00:00Z に固定、
  // HOME を一時ディレクトリに差し替え、ログディレクトリを空にして作り直し、共通の logger を初期化する。
  // afterEach ではこれらをすべて元に戻す（実際のユーザーのホームディレクトリを汚さないため）。
  beforeEach(async () => {
    vi.resetAllMocks();
    // resetAllMocks blanks the vi.fn(actual) delegation — re-attach so the
    // logger's initialize/append paths still hit the real disk.
    // resetAllMocks は vi.fn(actual) による本物への委譲を消してしまうので、付け直して
    // logger の初期化・追記処理が引き続き本物のディスクに書き込むようにする。
    vi.mocked(atomicWriteFile).mockImplementation(realAtomicWriteFile);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-01-01T12:00:00.000Z'));
    originalHome = process.env['HOME'];
    process.env['HOME'] = TEST_HOME_DIR;
    // Self-hosted CI runners export QWEN_RUNTIME_DIR for their own qwen
    // tooling; it outranks HOME-derived paths in Storage, so these
    // path-expectation tests must run with it cleared.
    // セルフホストの CI ランナーは自分用の qwen ツールのために QWEN_RUNTIME_DIR を設定している。
    // Storage ではこれが HOME 由来のパスより優先されるので、パスを期待値として検証するこれらの
    // テストでは消しておく必要がある。
    originalRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    delete process.env['QWEN_RUNTIME_DIR'];
    setTestPaths();
    await cleanupLogAndCheckpointFiles();
    await fs.mkdir(testGeminiDir, { recursive: true });
    logger = newLogger(testSessionId);
    await logger.initialize();
  });

  afterEach(async () => {
    if (logger) {
      logger.close();
    }
    await cleanupLogAndCheckpointFiles();
    vi.useRealTimers();
    vi.restoreAllMocks();
    restoreEnv('HOME', originalHome);
    restoreEnv('QWEN_RUNTIME_DIR', originalRuntimeDir);
  });

  afterAll(async () => {
    await cleanupLogAndCheckpointFiles();
  });

  // 【補足】initialize(): ディレクトリと logs.json の作成、既存ログの読み込み、
  // 現セッションの次の messageId の決定、壊れたファイルのバックアップを検証する。
  describe('initialize', () => {
    it('should create .gemini directory and an empty log file if none exist', async () => {
      expect(await pathExists(testGeminiDir)).toBe(true);
      expect(await pathExists(testLogFilePath)).toBe(true);
      expect(await readLogFile()).toEqual([]);
    });

    // 【補足】他セッションの行が混ざっていても、現セッション（session-123）の最大 messageId + 1 = 2 から続けること。
    it('should load existing logs and set correct messageId for the current session', async () => {
      const existingLogs: LogEntry[] = [
        userEntry('session-123', 0, '2025-01-01T10:00:05.000Z', 'Msg1'),
        userEntry('session-456', 5, '2025-01-01T09:00:00.000Z', 'OldMsg'),
        userEntry('session-123', 1, '2025-01-01T10:00:10.000Z', 'Msg2'),
      ];
      await fs.writeFile(
        testLogFilePath,
        JSON.stringify(existingLogs, null, 2),
      );
      const current = await initLogger('session-123');
      expect(current['messageId']).toBe(2);
      expect(current['logs']).toEqual(existingLogs);
      current.close();
    });

    it('should set messageId to 0 for a new session if log file exists but has no logs for current session', async () => {
      const existingLogs: LogEntry[] = [
        userEntry('some-other-session', 5, new Date().toISOString(), 'OldMsg'),
      ];
      await fs.writeFile(
        testLogFilePath,
        JSON.stringify(existingLogs, null, 2),
      );
      const fresh = await initLogger('a-new-session');
      expect(fresh['messageId']).toBe(0);
      fresh.close();
    });

    it('should be idempotent', async () => {
      await logger.logMessage(USER, 'test message');
      const initialMessageId = logger['messageId'];
      const initialLogCount = logger['logs'].length;

      await logger.initialize(); // Second call should not change state （2 回目の呼び出しで状態が変わってはならない）

      expect(logger['messageId']).toBe(initialMessageId);
      expect(logger['logs'].length).toBe(initialLogCount);
      expect((await readLogFile()).length).toBe(1);
    });

    // A fresh logger over a corrupt log file starts empty and leaves a
    // `logs.json<backupTag>...bak` backup beside it.
    // 壊れたログファイルの上で新しく作った Logger は空の状態から始め、隣に
    // `logs.json<backupTag>...bak` というバックアップを残す。
    // 【補足】壊れたファイルを黙って上書きせず退避することで、ユーザーの履歴を失わないようにしている。
    async function expectBackedUpFresh(fileContent: string, backupTag: string) {
      await fs.writeFile(testLogFilePath, fileContent);
      const fresh = await initLogger(testSessionId);

      expect(await readLogFile()).toEqual([]);
      const dirContents = await fs.readdir(testGeminiDir);
      expect(
        dirContents.some(
          (f) => f.startsWith(LOG_FILE_NAME + backupTag) && f.endsWith('.bak'),
        ),
      ).toBe(true);
      fresh.close();
    }

    it('should handle invalid JSON in log file by backing it up and starting fresh', async () => {
      await expectBackedUpFresh('invalid json', '.invalid_json');
    });

    it('should handle non-array JSON in log file by backing it up and starting fresh', async () => {
      await expectBackedUpFresh(
        JSON.stringify({ not: 'an array' }),
        '.malformed_array',
      );
    });
  });

  // 【補足】logMessage(): 履歴への 1 件追記。ファイルとメモリ上のキャッシュの両方を更新し、
  // messageId を進める。取り消し用の追跡情報（lastLoggedUserEntry）の更新も検証する。
  describe('logMessage', () => {
    // 【補足】private メソッド _updateLogFile をスパイするヘルパー。private は TypeScript の型上の制限に
    // すぎず実行時には普通のプロパティなので、`as unknown as {...}` でキャストして vi.spyOn できる。
    const spyUpdateLogFile = () =>
      vi.spyOn(
        logger as unknown as {
          _updateLogFile: (e: LogEntry) => Promise<LogEntry | null>;
        },
        '_updateLogFile',
      );

    it('should append a message to the log file and update in-memory logs', async () => {
      await logger.logMessage(USER, 'Hello, world!');
      const logsFromFile = await readLogFile();
      expect(logsFromFile.length).toBe(1);
      expect(logsFromFile[0]).toMatchObject({
        sessionId: testSessionId,
        messageId: 0,
        type: USER,
        message: 'Hello, world!',
        timestamp: new Date('2025-01-01T12:00:00.000Z').toISOString(),
      });
      expect(logger['logs'].length).toBe(1);
      expect(logger['logs'][0]).toEqual(logsFromFile[0]);
      expect(logger['messageId']).toBe(1);
    });

    it('should correctly increment messageId for subsequent messages in the same session', async () => {
      await logger.logMessage(USER, 'First');
      vi.advanceTimersByTime(1000);
      await logger.logMessage(USER, 'Second');
      const logs = await readLogFile();
      expect(logs.length).toBe(2);
      expect(logs[0].messageId).toBe(0);
      expect(logs[1].messageId).toBe(1);
      expect(logs[1].timestamp).not.toBe(logs[0].timestamp);
      expect(logger['messageId']).toBe(2);
    });

    it('should handle logger not initialized', async () => {
      const uninitializedLogger = uninitialized();
      await uninitializedLogger.logMessage(USER, 'test');
      expect((await readLogFile()).length).toBe(0);
      uninitializedLogger.close();
    });

    // 【補足】同じセッション ID の Logger インスタンスが 2 つ（例: 同じプロジェクトで CLI を 2 つ起動）あっても、
    // 書き込みのたびにディスクを読み直すので messageId が衝突せず 0〜3 の連番になることを検証する。
    it('should simulate concurrent writes from different logger instances to the same file', async () => {
      const logger1 = await initLogger('concurrent-session');
      const logger2 = await initLogger('concurrent-session');
      expect(logger2['sessionId']).toEqual(logger1['sessionId']);

      await logger1.logMessage(USER, 'L1M1');
      vi.advanceTimersByTime(10);
      await logger2.logMessage(USER, 'L2M1');
      vi.advanceTimersByTime(10);
      await logger1.logMessage(USER, 'L1M2');
      vi.advanceTimersByTime(10);
      await logger2.logMessage(USER, 'L2M2');

      const logsFromFile = await readLogFile();
      expect(logsFromFile.length).toBe(4);
      const messageIdsInFile = logsFromFile
        .map((log) => log.messageId)
        .sort((a, b) => a - b);
      expect(messageIdsInFile).toEqual([0, 1, 2, 3]);

      const messagesInFile = logsFromFile
        .sort((a, b) => a.messageId - b.messageId)
        .map((l) => l.message);
      expect(messagesInFile).toEqual(['L1M1', 'L2M1', 'L1M2', 'L2M2']);

      // Next messageId each logger would use for that session
      // 各 Logger がそのセッションで次に使う messageId
      expect(logger1['messageId']).toBe(3);
      expect(logger2['messageId']).toBe(4);

      logger1.close();
      logger2.close();
    });

    it('updates lastLoggedUserEntry to the new entry when _updateLogFile skips a USER write (duplicate-skip)', async () => {
      // Regression for PR #4023: when `_updateLogFile` sees another instance
      // already wrote an identical row and returns null, the skipped write
      // must still move `lastLoggedUserEntry` to the new entry, or a later
      // cancel/auto-restore would delete an older, unrelated prompt. The
      // natural race (max+1 colliding with an existing messageId) can't occur
      // with sequential awaits, as the snapshot is always max+1-strict, so
      // the private method is mocked to return null: only the tracker matters.
      //
      // 日本語
      // PR #4023 の回帰テスト: 別インスタンスが同一の行を既に書いていたため `_updateLogFile` が
      // null を返して書き込みをスキップした場合でも、`lastLoggedUserEntry` は新しいエントリへ
      // 移さなければならない。さもないと後のキャンセル / 自動復元が古い無関係なプロンプトを消してしまう。
      // 自然な競合（max+1 が既存の messageId と衝突する）は、await を順番に行う限りスナップショットが
      // 常に厳密に max+1 になるため起こせない。そこで private メソッドを null を返すようモックする。
      // ここで重要なのは追跡情報（tracker）だけである。
      await logger.logMessage(USER, 'first');
      const trackerAfterFirst = logger['lastLoggedUserEntry'];
      expect(trackerAfterFirst?.message).toBe('first');

      const updateSpy = spyUpdateLogFile().mockResolvedValueOnce(null);
      vi.advanceTimersByTime(1000);
      await logger.logMessage(USER, 'second');
      expect(updateSpy).toHaveBeenCalled();

      // The tracker MUST point at "second" so a follow-up undo targets that
      // row, not the older "first".
      // 追跡情報は必ず "second" を指していなければならない。そうすれば続く取り消しは
      // 古い "first" ではなくその行を対象にする。
      const trackerAfterSkip = logger['lastLoggedUserEntry'];
      expect(trackerAfterSkip).not.toBe(trackerAfterFirst);
      expect(trackerAfterSkip?.message).toBe('second');
      expect(trackerAfterSkip?.type).toBe(USER);
    });

    it('removeLastUserMessage targets the duplicate-skipped row, not the older USER', async () => {
      // Identity contract: after a null `_updateLogFile` USER write, the
      // tracker's 5-tuple must match the row actually on disk, so
      // `removeLastUserMessage()` deletes that duplicate-skipped row rather
      // than the prior USER prompt. Disk is seeded with [first (0), second
      // (1)] and the stub mimics the duplicate-skip branch.
      //
      // 日本語
      // 同一性の契約: `_updateLogFile` が null を返した USER 書き込みの後、追跡情報の 5 つ組
      // （sessionId, messageId, timestamp, message, type）はディスク上に実在する行と一致しなければならない。
      // そうすれば `removeLastUserMessage()` は直前の USER プロンプトではなく、重複スキップされた行を削除する。
      // ディスクには [first (0), second (1)] をあらかじめ書き込み、スタブで重複スキップの分岐を模倣する。
      await logger.logMessage(USER, 'first');
      const firstOnDisk = (await readLogFile())[0]!;
      expect(firstOnDisk.message).toBe('first');

      vi.advanceTimersByTime(1000);
      const secondRow = userEntry(
        testSessionId,
        1,
        new Date().toISOString(),
        'second',
      );
      await fs.writeFile(
        testLogFilePath,
        JSON.stringify([firstOnDisk, secondRow], null, 2),
        'utf-8',
      );

      // The stub aligns newEntryObject with the disk row (messageId 1, same
      // timestamp) and returns null; logMessage's `else if (type === USER)`
      // branch then sets lastLoggedUserEntry to secondRow's 5-tuple.
      // スタブは newEntryObject をディスク上の行（messageId 1、同じ timestamp）に合わせてから null を返す。
      // すると logMessage の `else if (type === USER)` 分岐が lastLoggedUserEntry を secondRow の 5 つ組に設定する。
      spyUpdateLogFile().mockImplementationOnce(async (entry: LogEntry) => {
        entry.messageId = secondRow.messageId;
        entry.timestamp = secondRow.timestamp;
        return null;
      });
      await logger.logMessage(USER, 'second');

      expect(logger['lastLoggedUserEntry']).toMatchObject({
        messageId: secondRow.messageId,
        timestamp: secondRow.timestamp,
        message: 'second',
      });

      expect(await logger.removeLastUserMessage()).toBe(true);
      // 'second' removed, 'first' untouched.
      // 'second' は削除され、'first' はそのまま。
      expect(await messagesOnDisk()).toEqual(['first']);
    });

    // 【補足】書き込み失敗（ディスクフル）時は例外を投げず、messageId もキャッシュも進めないこと。
    // 履歴の記録失敗でユーザーの操作（プロンプト送信）を止めないための設計。
    it('should not throw, not increment messageId, and log error if writing to file fails', async () => {
      failNextWrite();
      const initialMessageId = logger['messageId'];
      const initialLogCount = logger['logs'].length;

      await logger.logMessage(USER, 'test fail write');

      expect(logger['messageId']).toBe(initialMessageId); // Not incremented （増えていない）
      expect(logger['logs'].length).toBe(initialLogCount); // Not cached （キャッシュされていない）
    });
  });

  // 【補足】getPreviousUserMessages(): ↑キー履歴の取得。全セッションの USER 行だけを新しい順に返す。
  describe('getPreviousUserMessages', () => {
    it('should retrieve all user messages from logs, sorted newest first', async () => {
      const loggerSort = await initLogger('session-1');
      await loggerSort.logMessage(USER, 'S1M0_ts100000');
      vi.advanceTimersByTime(1000);
      await loggerSort.logMessage(USER, 'S1M1_ts101000');
      vi.advanceTimersByTime(1000);
      // Switch to a different session to log
      // 別のセッションに切り替えて記録する
      const loggerSort2 = await initLogger('session-2');
      await loggerSort2.logMessage(USER, 'S2M0_ts102000');
      vi.advanceTimersByTime(1000);
      await loggerSort2.logMessage(
        'model' as MessageSenderType,
        'S2_Model_ts103000',
      );
      vi.advanceTimersByTime(1000);
      await loggerSort2.logMessage(USER, 'S2M1_ts104000');
      loggerSort.close();
      loggerSort2.close();

      // 【補足】別セッションの Logger からも全セッション分が見え、model 種別の行は除外され、新しい順に並ぶこと。
      const finalLogger = await initLogger('final-session');
      expect(await history(finalLogger)).toEqual([
        'S2M1_ts104000',
        'S2M0_ts102000',
        'S1M1_ts101000',
        'S1M0_ts100000',
      ]);
      finalLogger.close();
    });

    it('should return empty array if no user messages exist', async () => {
      await logger.logMessage('system' as MessageSenderType, 'System boot');
      expect(await history()).toEqual([]);
    });

    it('should return empty array if logger not initialized', async () => {
      const uninitializedLogger = uninitialized();
      expect(await history(uninitializedLogger)).toEqual([]);
      uninitializedLogger.close();
    });
  });

  // 【補足】saveCheckpoint(): 会話（Content[]）をタグ名から作ったファイル名で保存する。
  // TAG_CASES の各タグについて、エンコード後のファイル名で保存されることを確認する。
  describe('saveCheckpoint', () => {
    it.each(TAG_CASES)(
      'should save a checkpoint',
      async ({ tag, encodedTag }) => {
        await logger.saveCheckpoint(conversation, tag);
        const fileContent = await fs.readFile(
          checkpointFile(encodedTag),
          'utf-8',
        );
        expect(JSON.parse(fileContent)).toEqual(conversation);
      },
    );

    it('should not throw if logger is not initialized', async () => {
      await expect(
        uninitialized().saveCheckpoint(conversation, 'tag'),
      ).resolves.not.toThrow();
    });
  });

  // Writes the conversation plus a 'hello' turn to the checkpoint file for
  // `fileTag` and expects loadCheckpoint(tag) to return it.
  // 会話に 'hello' のターンを足したものを `fileTag` のチェックポイントファイルに書き込み、
  // loadCheckpoint(tag) がそれを返すことを期待する。
  async function expectLoadsTagged(tag: string, fileTag: string) {
    const taggedConversation = [...conversation, userText('hello')];
    await fs.writeFile(
      checkpointFile(fileTag),
      JSON.stringify(taggedConversation, null, 2),
    );
    expect(await logger.loadCheckpoint(tag)).toEqual(taggedConversation);
  }

  // 【補足】loadCheckpoint(): タグ指定でチェックポイントを読み込む。ファイルが無い・JSON が壊れている・
  // 未初期化のいずれでも例外にせず空配列を返すこと、encodeTagName / decodeTagName が往復で一致することを検証する。
  describe('loadCheckpoint', () => {
    beforeEach(async () => {
      await fs.writeFile(
        testCheckpointFilePath,
        JSON.stringify(conversation, null, 2),
      );
    });

    it.each(TAG_CASES)(
      'should load from a checkpoint',
      async ({ tag, encodedTag }) => {
        await expectLoadsTagged(tag, encodedTag);
        expect(encodeTagName(tag)).toBe(encodedTag);
        expect(decodeTagName(encodedTag)).toBe(tag);
      },
    );

    it('should return an empty array if a tagged checkpoint file does not exist', async () => {
      expect(await logger.loadCheckpoint('nonexistent-tag')).toEqual([]);
    });

    it('should return an empty array if the checkpoint file does not exist', async () => {
      await fs.unlink(testCheckpointFilePath); // Ensure it's gone （確実に消しておく）
      expect(await logger.loadCheckpoint('missing')).toEqual([]);
    });

    it('should return an empty array if the file contains invalid JSON', async () => {
      await fs.writeFile(checkpointFile('invalid-json-tag'), 'invalid json');
      expect(await logger.loadCheckpoint('invalid-json-tag')).toEqual([]);
    });

    it('should return an empty array if logger is not initialized', async () => {
      expect(await uninitialized().loadCheckpoint('tag')).toEqual([]);
    });
  });

  // 【補足】deleteCheckpoint(): チェックポイントの削除。存在しなければ false、権限エラーなど
  // 「存在しない」以外の失敗は再スローする。旧形式（エンコードなし）と新形式の両方のファイルを消すことも確認する。
  describe('deleteCheckpoint', () => {
    const tag = 'delete-me';

    beforeEach(async () => {
      // Create a file to be deleted
      // 削除対象のファイルを作っておく
      await fs.writeFile(
        checkpointFile(tag),
        JSON.stringify([userText('Content to be deleted')]),
      );
    });

    it('should delete the specified checkpoint file and return true', async () => {
      expect(await logger.deleteCheckpoint(tag)).toBe(true);
      await expect(fs.access(checkpointFile(tag))).rejects.toThrow(/ENOENT/);
    });

    it('should delete both new and old checkpoint files if they exist', async () => {
      const oldTag = 'delete-me(old)';
      const oldStylePath = checkpointFile(oldTag);
      const newStylePath = logger['_checkpointPath'](oldTag);
      await fs.writeFile(oldStylePath, '{}');
      await fs.writeFile(newStylePath, '{}');
      expect(existsSync(oldStylePath)).toBe(true);
      expect(existsSync(newStylePath)).toBe(true);

      expect(await logger.deleteCheckpoint(oldTag)).toBe(true);

      expect(existsSync(oldStylePath)).toBe(false);
      expect(existsSync(newStylePath)).toBe(false);
    });

    it('should return false if the checkpoint file does not exist', async () => {
      expect(await logger.deleteCheckpoint('non-existent-tag')).toBe(false);
    });

    it('should re-throw an error if file deletion fails for reasons other than not existing', async () => {
      // e.g. permission denied
      // 例: 権限がない場合
      vi.spyOn(fs, 'unlink').mockRejectedValueOnce(eacces());
      await expect(logger.deleteCheckpoint(tag)).rejects.toThrow(
        'EACCES: permission denied',
      );
    });

    it('should return false if logger is not initialized', async () => {
      expect(await uninitialized().deleteCheckpoint(tag)).toBe(false);
    });
  });

  // 【補足】checkpointExists(): 存在確認。未初期化なら例外、ENOENT 以外の fs.access エラーは再スロー。
  describe('checkpointExists', () => {
    const tag = 'exists-test';

    it('should return true if the checkpoint file exists', async () => {
      await fs.writeFile(checkpointFile(tag), '{}');
      expect(await logger.checkpointExists(tag)).toBe(true);
    });

    it('should return false if the checkpoint file does not exist', async () => {
      expect(await logger.checkpointExists('non-existent-tag')).toBe(false);
    });

    it('should throw an error if logger is not initialized', async () => {
      await expect(uninitialized().checkpointExists(tag)).rejects.toThrow(
        'Logger not initialized. Cannot check for checkpoint existence.',
      );
    });

    it('should re-throw an error if fs.access fails for reasons other than not existing', async () => {
      vi.spyOn(fs, 'access').mockRejectedValueOnce(eacces());
      await expect(logger.checkpointExists(tag)).rejects.toThrow(
        'EACCES: permission denied',
      );
    });
  });

  // 【補足】後方互換: タグのエンコードを導入する前に保存された、特殊文字をそのまま含むファイル名
  // （'special(char)'）からも読み込めること。
  describe('Backward compatibility', () => {
    it('should load from a checkpoint with a raw special character tag', async () => {
      await expectLoadsTagged('special(char)', 'special(char)');
    });
  });

  // 【補足】close(): 状態をすべて初期値に戻し、以後の logMessage は何もしない（未初期化扱い）こと。
  describe('close', () => {
    it('should reset logger state', async () => {
      await logger.logMessage(USER, 'A message');
      logger.close();
      await logger.logMessage(USER, 'Another message');
      expect(await history()).toEqual([]);
      expect(logger['initialized']).toBe(false);
      expect(logger['logFilePath']).toBeUndefined();
      expect(logger['logs']).toEqual([]);
      expect(logger['sessionId']).toBeUndefined();
      expect(logger['messageId']).toBe(0);
      expect(logger['lastLoggedUserEntry']).toBeNull();
    });
  });

  // 【補足】removeLastUserMessage(): ユーザーがプロンプト送信をキャンセルしたときに、直前に記録した
  // USER 行を取り消す（AppContainer.tsx から await せずに呼ばれる）。
  // 一度きり（one-shot）であること、USER 以外の行は対象にしないこと、他の書き込みと直列化されること、
  // メモリ上では同期的に消え、ディスク処理が失敗したら元に戻す（ロールバック）ことを検証する。
  describe('removeLastUserMessage', () => {
    it('removes the most recently persisted USER entry from disk and cache', async () => {
      await logger.logMessage(USER, 'kept');
      vi.advanceTimersByTime(1000);
      await logger.logMessage(USER, 'cancelled');

      expect(await logger.removeLastUserMessage()).toBe(true);

      expect(await messagesOnDisk()).toEqual(['kept']);
      expect(await history()).toEqual(['kept']);
      expect(logger['lastLoggedUserEntry']).toBeNull();
      // messageId rolled back so the next write reuses the freed slot.
      // messageId を巻き戻したので、次の書き込みは空いた番号を再利用する。
      expect(logger['messageId']).toBe(1);
    });

    it('is a no-op (returns false) when there is nothing to undo', async () => {
      expect(await logger.removeLastUserMessage()).toBe(false);
    });

    it('is one-shot — a second call without a new logMessage is a no-op', async () => {
      await logger.logMessage(USER, 'one');
      expect(await logger.removeLastUserMessage()).toBe(true);
      expect(await logger.removeLastUserMessage()).toBe(false);
      expect(await readLogFile()).toEqual([]);
    });

    it('only undoes USER entries (model_switch is left intact)', async () => {
      await logger.logMessage(USER, 'real prompt');
      vi.advanceTimersByTime(1000);
      await logger.logMessage(MessageSenderType.MODEL_SWITCH, 'qwen→qwen-max');

      // The model-switch write does NOT update lastLoggedUserEntry, so undo
      // still targets the earlier USER row.
      // モデル切り替えの書き込みは lastLoggedUserEntry を更新しないので、取り消しは引き続き
      // それより前の USER 行を対象にする。
      expect(await logger.removeLastUserMessage()).toBe(true);
      expect(await messagesOnDisk()).toEqual(['qwen→qwen-max']);
    });

    it('returns false when the tracked entry is no longer on disk', async () => {
      await logger.logMessage(USER, 'one');
      // External rotation — wipe the file, then ask the logger to undo.
      // 外部でのローテーションを想定 — ファイルを空にしてから Logger に取り消しを依頼する。
      await fs.writeFile(testLogFilePath, '[]', 'utf-8');
      expect(await logger.removeLastUserMessage()).toBe(false);
      expect(logger['lastLoggedUserEntry']).toBeNull();
    });

    it('returns false when the logger is uninitialized', async () => {
      // No initialize() call.
      // initialize() を呼ばない。
      expect(await newLogger(testSessionId).removeLastUserMessage()).toBe(
        false,
      );
    });

    it('serializes against a concurrent logMessage so a fast resubmit is not clobbered', async () => {
      // Race flagged in PR review: cancel A fires removeLastUserMessage
      // without awaiting, then the user submits B. Unserialized, both read
      // [..., A], logMessage writes [..., A, B] and removeLast then writes
      // [...], losing B. The per-instance writeQueue serializes them, so B
      // survives either way.
      //
      // 日本語
      // PR レビューで指摘された競合: A のキャンセルが await せずに removeLastUserMessage を呼び、
      // その直後にユーザーが B を送信する。直列化しないと両方が [..., A] を読み、logMessage が
      // [..., A, B] を書いた後に removeLast が [...] を書いて B が失われる。インスタンスごとの
      // writeQueue（Promise を数珠つなぎにした書き込みキュー）が両者を直列化するので、どちらの順でも B は残る。
      await logger.logMessage(USER, 'A');

      // Kick off both without awaiting the first.
      // 1 つ目を await せずに両方を開始する。
      const undoPromise = logger.removeLastUserMessage();
      const resubmitPromise = logger.logMessage(USER, 'B');

      const [undone] = await Promise.all([undoPromise, resubmitPromise]);
      expect(undone).toBe(true);
      expect(await messagesOnDisk()).toEqual(['B']);
    });

    it('clears the tracker when logMessage hits a transient write error', async () => {
      // Regression: without clearing on failed write, a subsequent
      // removeLastUserMessage would target the previous successful
      // USER entry — silently deleting an unrelated row from disk.
      // 回帰テスト: 書き込み失敗時に追跡情報を消さないと、続く removeLastUserMessage が
      // 前回成功した USER エントリを対象にしてしまい、無関係な行を黙ってディスクから消してしまう。
      await logger.logMessage(USER, 'kept');
      vi.advanceTimersByTime(1000);

      failNextWrite();
      await logger.logMessage(USER, 'failed write');

      expect(logger['lastLoggedUserEntry']).toBeNull();
      // No entry to undo → no-op, "kept" stays on disk.
      // 取り消す対象が無い → 何もしない。"kept" はディスクに残る。
      expect(await logger.removeLastUserMessage()).toBe(false);
      expect(await messagesOnDisk()).toEqual(['kept']);
    });

    it('updates the in-memory logs cache synchronously so consumers see the removal without awaiting', async () => {
      // Regression: AppContainer's `userMessages` effect reads `this.logs`
      // via `getPreviousUserMessages()` on the same render that history
      // truncation fires. Without sync optimistic removal it would show the
      // cancelled prompt until the disk write completed and some unrelated
      // later render re-ran the effect.
      //
      // 日本語
      // 回帰テスト: AppContainer の `userMessages` エフェクト（React の useEffect）は、履歴の切り詰めが
      // 起きたのと同じレンダーで `getPreviousUserMessages()` 経由で `this.logs` を読む。
      // メモリ上で同期的に楽観的削除をしないと、ディスク書き込みが終わり、さらに無関係な後続の
      // レンダーがエフェクトを再実行するまで、キャンセルしたプロンプトが表示され続けてしまう。
      await logger.logMessage(USER, 'cancelled prompt');
      expect(await history()).toEqual(['cancelled prompt']);

      const undoPromise = logger.removeLastUserMessage(); // not awaited （await しない）

      // The very next read must already reflect the removal.
      // 直後の読み取りで、もう削除が反映されていなければならない。
      expect(await history()).toEqual([]);

      // Background disk reconciliation still completes successfully.
      // バックグラウンドでのディスクとの整合処理も正常に完了する。
      expect(await undoPromise).toBe(true);
      expect(await readLogFile()).toEqual([]);
    });

    // Logs 'cancelled prompt', makes the undo's disk op fail via `inject`, and
    // expects `false` with the entry observable in-memory again (so
    // AppContainer's userMessages effect shows no false-removed state) and
    // the tracker restored so a follow-up retry has a target.
    //
    // 日本語
    // 'cancelled prompt' を記録し、`inject` で取り消しのディスク操作を失敗させる。その結果
    // `false` が返り、エントリが再びメモリ上で見えること（AppContainer の userMessages エフェクトが
    // 「削除されたように見えるが実際は残っている」状態を表示しないため）、そして続く再試行が対象を
    // 持てるよう追跡情報が復元されていることを期待する。
    async function expectUndoRolledBack(inject: () => unknown) {
      await logger.logMessage(USER, 'cancelled prompt');
      expect(await history()).toEqual(['cancelled prompt']);

      inject();
      expect(await logger.removeLastUserMessage()).toBe(false);

      expect(await history()).toEqual(['cancelled prompt']);
      expect(logger['lastLoggedUserEntry']).not.toBeNull();
    }

    it('rolls back the optimistic in-memory removal when the disk write fails', async () => {
      // Regression for the copilot review on #4023: the removal from
      // `this.logs` happens BEFORE the disk write, and returning false must
      // mean the entry is still in memory; a `false` return AND a removed
      // entry is the worst-of-both inconsistency the JSDoc forbids.
      //
      // 日本語
      // #4023 での Copilot レビューに対する回帰テスト: `this.logs` からの削除はディスク書き込みの「前」に
      // 行われるので、false を返すならエントリはまだメモリにあることを意味しなければならない。
      // `false` を返しつつエントリは消えている、というのは JSDoc が禁じている最悪の不整合である。
      await expectUndoRolledBack(failNextWrite);
    });

    it('rolls back the optimistic in-memory removal when the disk READ fails', async () => {
      // Companion: if _readLogFile throws (permission change, mid-rotation,
      // etc.) restoreOptimistic must run too, or the same false-but-removed
      // violation appears on the read leg.
      // 対になるテスト: _readLogFile が例外を投げた場合（権限変更、ローテーション途中など）も
      // restoreOptimistic が実行されなければならない。さもないと読み取り側で同じ
      // 「false なのに削除済み」という違反が起きる。
      await expectUndoRolledBack(failNextRead);
    });

    it('preserves the USER undo target when a non-USER write (MODEL_SWITCH) fails', async () => {
      // Regression: blanket-clearing the tracker in the catch branch would
      // drop a still-valid undo target whenever an unrelated non-USER write
      // hits a transient error. Only USER-write failures invalidate it.
      // 回帰テスト: catch 分岐で追跡情報を一律に消すと、無関係な USER 以外の書き込みが一時的な
      // エラーになるたびに、まだ有効な取り消し対象を失ってしまう。無効化するのは USER 書き込みの失敗時だけ。
      await logger.logMessage(USER, 'still cancellable');
      const trackedAfterUser = logger['lastLoggedUserEntry'];
      expect(trackedAfterUser).not.toBeNull();

      failNextWrite();
      await logger.logMessage(MessageSenderType.MODEL_SWITCH, 'qwen→qwen-max');

      // Unchanged: the non-USER failure didn't shift the latest user prompt.
      // 変化なし: USER 以外の失敗は最新のユーザープロンプトを動かさない。
      expect(logger['lastLoggedUserEntry']).toBe(trackedAfterUser);
      expect(await logger.removeLastUserMessage()).toBe(true);
      expect(await readLogFile()).toEqual([]);
    });
  });

  describe('removeSessionMessages', () => {
    // `/delete` removes a session's transcript, but its prompts also sit in
    // the project-shared logs.json that backs cross-session ↑-history —
    // issue #11762. These cover the purge that closes that gap.
    // `/delete` はセッションの記録（transcript）を削除するが、そのプロンプトはセッションをまたぐ
    // ↑キー履歴を支えるプロジェクト共有の logs.json にも残っている — issue #11762。
    // ここではその穴を塞ぐパージ（一括削除）を検証する。
    // 【補足】removeSessionMessages(id) は removeSessionsMessages([id]) の単数版。呼び出し元は
    // packages/cli/src/ui/hooks/useDeleteCommand.ts。メモリから同期的に消し、ディスクは書き込みキュー経由で
    // 後から更新する。キューに並んだ他の操作が「古いディスクのスナップショット」を取り込んで、パージ済みの行を
    // 復活させない（re-adopt しない）ことが、以下の多くのテストの主題。

    /** Write one prompt as `sessionId`, then advance the clock 1s. （`sessionId` として 1 件書き込み、時計を 1 秒進める） */
    const logPromptAs = async (sessionId: string, message: string) => {
      const sessionLogger = await initLogger(sessionId);
      await sessionLogger.logMessage(USER, message);
      sessionLogger.close();
      vi.advanceTimersByTime(1000);
    };

    /** A logger for the session doing the deleting, started after the writes. （削除を行う側のセッションの Logger。書き込みの後に開始する） */
    const currentSessionLogger = () => initLogger('current-session');

    /** Log SSH as 'doomed-session', then start the current-session logger. （'doomed-session' として SSH を記録し、current-session の Logger を開始する） */
    const afterDoomedPrompt = async () => {
      await logPromptAs('doomed-session', SSH);
      return currentSessionLogger();
    };

    it('purges the deleted session from disk and ↑-history, keeping the others', async () => {
      await logPromptAs('doomed-session', SSH);
      await logPromptAs('kept-session', 'what does this repo do?');
      const current = await currentSessionLogger();
      await current.logMessage(USER, 'current prompt');
      expect(await history(current)).toEqual([
        'current prompt',
        'what does this repo do?',
        SSH,
      ]);

      expect(await current.removeSessionMessages('doomed-session')).toBe(true);

      // Gone from ↑-history — and only that session: cross-session history
      // is deliberate, so the sessions that still exist must keep theirs.
      // ↑キー履歴から消える — ただしそのセッションだけ。セッションをまたぐ履歴は意図した仕様なので、
      // まだ存在するセッションの履歴は残らなければならない。
      expect(await history(current)).toEqual([
        'current prompt',
        'what does this repo do?',
      ]);
      // Gone from the file too, which is the half `/delete` used to miss.
      // ファイルからも消える。これが以前の `/delete` で漏れていた半分。
      expect(await sessionsOnDisk()).toEqual([
        'kept-session',
        'current-session',
      ]);
      current.close();
    });

    it('drops the purged rows from the in-memory cache synchronously', async () => {
      // The delete flow fires this without awaiting, and AppContainer's
      // userMessages effect re-reads getPreviousUserMessages() on the render
      // caused by the "Session deleted" history item — that read happens
      // long before the disk write settles.
      // 削除フローはこれを await せずに呼び、AppContainer の userMessages エフェクトは
      // "Session deleted" の履歴項目によるレンダーで getPreviousUserMessages() を読み直す。
      // その読み取りはディスク書き込みが完了するよりずっと前に起きる。
      const current = await afterDoomedPrompt();

      const purge = current.removeSessionMessages('doomed-session');

      expect(await history(current)).toEqual([]);
      expect(await purge).toBe(true);
      expect(await readLogFile()).toEqual([]);
      current.close();
    });

    it('returns false and leaves the file alone when the session has no rows', async () => {
      await logger.logMessage(USER, 'kept');

      expect(await logger.removeSessionMessages('never-logged')).toBe(false);

      expect(await messagesOnDisk()).toEqual(['kept']);
      expect(await history()).toEqual(['kept']);
    });

    it('returns false when the logger is uninitialized', async () => {
      // No initialize() call.
      // initialize() を呼ばない。
      expect(
        await newLogger(testSessionId).removeSessionMessages('doomed-session'),
      ).toBe(false);
    });

    it('rolls back the optimistic removal when the disk write fails', async () => {
      // Same contract as removeLastUserMessage: `false` must never mean
      // "dropped from the cache but still on disk", or ↑-history would hide
      // prompts the file still holds.
      // removeLastUserMessage と同じ契約: `false` が「キャッシュからは消えたがディスクには残っている」を
      // 意味してはならない。さもないと ↑キー履歴が、ファイルにはまだあるプロンプトを隠してしまう。
      const current = await afterDoomedPrompt();

      failNextWrite();
      expect(await current.removeSessionMessages('doomed-session')).toBe(false);

      expect(await history(current)).toEqual([SSH]);
      expect(await messagesOnDisk()).toEqual([SSH]);
      current.close();
    });

    it('rolls back the optimistic removal when the disk READ fails', async () => {
      const current = await afterDoomedPrompt();

      failNextRead();
      expect(await current.removeSessionMessages('doomed-session')).toBe(false);

      expect(await history(current)).toEqual([SSH]);
      current.close();
    });

    it('serializes against a concurrent logMessage so a parallel prompt survives', async () => {
      // The purge is fire-and-forget, so the user can type the next prompt
      // while it is still in flight. Without the shared write queue the
      // purge's read/filter/write would clobber that prompt.
      // パージは投げっぱなし（fire-and-forget）なので、処理中にユーザーが次のプロンプトを入力できる。
      // 共有の書き込みキューが無いと、パージの「読み込み・絞り込み・書き込み」がそのプロンプトを上書きして消してしまう。
      const current = await afterDoomedPrompt();

      const purge = current.removeSessionMessages('doomed-session');
      const logged = current.logMessage(USER, 'typed while deleting');

      const [purged] = await Promise.all([purge, logged]);
      expect(purged).toBe(true);
      expect(await messagesOnDisk()).toEqual(['typed while deleting']);
      current.close();
    });

    it('purges a whole batch in ONE file rewrite', async () => {
      // Per-id calls each read, filter and rewrite the entire project-shared file,
      // and the next logMessage queues behind all of them.
      // ID ごとに呼ぶと、そのたびにプロジェクト共有ファイル全体を読み・絞り込み・書き直すことになり、
      // 次の logMessage はそのすべての後ろに並ぶことになる。
      // 【補足】そのため removeSessionsMessages(複数 ID) では atomicWriteFile が 1 回だけ呼ばれることを確認する。
      await logPromptAs('doomed-a', SSH);
      await logPromptAs('doomed-b', 'cat ~/.aws/credentials');
      await logPromptAs('kept-session', 'what does this repo do?');
      const current = await currentSessionLogger();
      vi.mocked(atomicWriteFile).mockClear();

      expect(
        await current.removeSessionsMessages(['doomed-a', 'doomed-b']),
      ).toBe(true);

      expect(vi.mocked(atomicWriteFile)).toHaveBeenCalledTimes(1);
      expect(await sessionsOnDisk()).toEqual(['kept-session']);
      current.close();
    });

    it('does not re-adopt rows a queued purge already dropped', async () => {
      // Each queued op assigns the cache from its OWN disk snapshot, which still holds
      // the rows of the purge behind it. Without the pending-purge filter the first op
      // puts the second session's prompts back, and a read in that window returns a
      // prompt from a session the user was just told was deleted.
      //
      // 日本語
      // キューに並んだ各操作は「自分自身が読んだ」ディスクのスナップショットからキャッシュを代入する。
      // そのスナップショットには、後ろに並んでいるパージが消すはずの行がまだ含まれている。
      // 保留中パージ（pending-purge）のフィルターが無いと、1 つ目の操作が 2 つ目のセッションのプロンプトを
      // 戻してしまい、その間の読み取りが「削除しました」と伝えたばかりのセッションのプロンプトを返してしまう。
      await logPromptAs('doomed-a', SSH);
      await logPromptAs('doomed-b', 'cat ~/.aws/credentials');
      const current = await currentSessionLogger();

      const first = current.removeSessionMessages('doomed-a');
      const second = current.removeSessionMessages('doomed-b');

      expect(await first).toBe(true);
      // After only the FIRST has resolved, neither session may be observable.
      // 1 つ目だけが完了した時点でも、どちらのセッションも見えてはならない。
      expect(await history(current)).toEqual([]);
      expect(await second).toBe(true);
      expect(await readLogFile()).toEqual([]);
      current.close();
    });

    // 【補足】パージより前にキューに入った logMessage / removeLastUserMessage が完了した時点でも、
    // パージ対象のプロンプトがキャッシュに復活していないことを、2 種類の先行操作でパラメータ化して検証する。
    it.each([
      ['logMessage', (l: Logger) => l.logMessage(USER, 'typed while deleting')],
      ['removeLastUserMessage', (l: Logger) => l.removeLastUserMessage()],
    ])(
      'does not re-adopt purged rows from a %s queued ahead of the purge',
      async (_name, queueAhead) => {
        // That op's disk snapshot still holds the rows the purge behind it has
        // already dropped from the cache.
        // その操作のディスクスナップショットには、後ろのパージがキャッシュから既に消した行がまだ含まれている。
        const current = await afterDoomedPrompt();
        await current.logMessage(USER, 'cancelled prompt');

        const ahead = queueAhead(current);
        const purge = current.removeSessionMessages('doomed-session');

        await ahead;
        // The op ahead has landed; the purge behind it has not written yet.
        // 先行操作は完了したが、後ろのパージはまだ書き込んでいない。
        expect(await history(current)).not.toContain(SSH);
        expect(await purge).toBe(true);
        expect(await sessionsOnDisk()).not.toContain('doomed-session');
        current.close();
      },
    );

    it('does not re-adopt purged rows from an undo whose row is already gone', async () => {
      const current = await afterDoomedPrompt();
      await current.logMessage(USER, 'cancelled prompt');
      // Another instance drops the undo target from disk first, so the undo takes
      // the branch that adopts its snapshot without writing.
      // 別インスタンスが先に取り消し対象をディスクから消すので、取り消しは「書き込まずに
      // スナップショットを取り込む」分岐を通る。
      const other = await currentSessionLogger();
      await other.removeSessionMessages('current-session');
      other.close();

      const undo = current.removeLastUserMessage();
      const purge = current.removeSessionMessages('doomed-session');

      expect(await undo).toBe(false);
      expect(await history(current)).toEqual([]);
      expect(await purge).toBe(true);
      expect(await readLogFile()).toEqual([]);
      current.close();
    });

    it('keeps the row an append ahead of a failed purge wrote, and the purged rows', async () => {
      // The append filters pending purges out of the cache it adopts, but not out of
      // the file it writes, and not its own row: the purge's rollback only restores
      // the rows the purge itself removed.
      // 追記処理は、取り込むキャッシュからは保留中パージの行を除くが、自分が書くファイルからは除かず、
      // 自分自身の行も除かない。パージのロールバックは、パージ自身が消した行だけを復元する。
      // 【補足】1 回目の atomicWriteFile（追記）は成功させ、2 回目（パージ）だけを失敗させている。
      const current = await afterDoomedPrompt();
      vi.mocked(atomicWriteFile)
        .mockImplementationOnce(realAtomicWriteFile)
        .mockRejectedValueOnce(new Error('Disk full'));

      const logged = current.logMessage(USER, 'typed while deleting');
      const purge = current.removeSessionsMessages([
        'doomed-session',
        'current-session',
      ]);

      await logged;
      expect(await purge).toBe(false);
      expect(await messagesOnDisk()).toEqual([SSH, 'typed while deleting']);
      expect(await history(current)).toEqual(['typed while deleting', SSH]);
      current.close();
    });

    it('stops hiding a session once its purge has failed', async () => {
      // A failed purge leaves its rows on disk. If its id stayed pending, the next
      // purge would still filter those rows out of the cache it adopts.
      // 失敗したパージはその行をディスクに残す。その ID が保留中のままだと、次のパージが
      // 取り込むキャッシュから引き続きそれらの行を除外してしまう。
      await logPromptAs('doomed-a', SSH);
      await logPromptAs('doomed-b', 'cat ~/.aws/credentials');
      const current = await currentSessionLogger();

      failNextWrite();
      expect(await current.removeSessionMessages('doomed-a')).toBe(false);
      expect(await current.removeSessionMessages('doomed-b')).toBe(true);

      expect(await history(current)).toEqual([SSH]);
      expect(await messagesOnDisk()).toEqual([SSH]);
      current.close();
    });

    // 【補足】先行パージが対象なしで false を返しても、後ろに並んだパージの「保留中」扱いが外れず、
    // 対象行がキャッシュに復活しないこと。
    it('keeps a queued purge applied when the purge ahead of it finds nothing', async () => {
      await logPromptAs('doomed-b', SSH);
      const current = await currentSessionLogger();

      const first = current.removeSessionMessages('never-logged');
      const second = current.removeSessionMessages('doomed-b');

      expect(await first).toBe(false);
      // The first op adopted a disk snapshot that still holds doomed-b's row.
      // 1 つ目の操作は、doomed-b の行をまだ含むディスクスナップショットを取り込んだ。
      expect(await history(current)).toEqual([]);
      expect(await second).toBe(true);
      expect(await readLogFile()).toEqual([]);
      current.close();
    });

    it('purges rows this logger has never seen on disk', async () => {
      // The helper above initializes the purging logger AFTER the writes, so its cache
      // is warm. The multi-instance shape is the one where the purge is the only thing
      // that can clean the shared file: a logger that started BEFORE those rows existed.
      // 上のヘルパーはパージする Logger を書き込みの「後」に初期化するので、キャッシュは温まっている。
      // 複数インスタンスの状況では、パージだけが共有ファイルを掃除できる: つまり、それらの行が
      // 存在する「前」に開始した Logger のケースである。
      const current = await currentSessionLogger(); // cache: empty （キャッシュは空）
      await logPromptAs('doomed-session', SSH);

      expect(await current.removeSessionMessages('doomed-session')).toBe(true);

      expect(await readLogFile()).toEqual([]);
      current.close();
    });

    it('clears a pending undo target that belonged to the purged session', async () => {
      // Otherwise removeLastUserMessage would still be pointing at a row the
      // purge deleted. Also covers purging the logger's own session.
      // さもないと removeLastUserMessage が、パージで削除した行をまだ指したままになる。
      // Logger 自身のセッションをパージするケースもカバーする。
      const doomed = await initLogger('doomed-session');
      await doomed.logMessage(USER, SSH);
      expect(doomed['lastLoggedUserEntry']).not.toBeNull();

      expect(await doomed.removeSessionMessages('doomed-session')).toBe(true);

      expect(doomed['lastLoggedUserEntry']).toBeNull();
      expect(await doomed.removeLastUserMessage()).toBe(false);
      expect(await readLogFile()).toEqual([]);
      doomed.close();
    });
  });
});
