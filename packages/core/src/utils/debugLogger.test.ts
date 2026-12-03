/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  createDebugLogger,
  isDebugLoggingDegraded,
  resetDebugLoggingState,
  runWithDebugLogSession,
  runWithoutDebugLogSession,
  setDebugLogSession,
  type DebugLogSession,
} from './debugLogger.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Storage } from '../config/storage.js';
import { getTraceContext } from '../telemetry/trace-context.js';
import { sessionIdContext } from './sessionIdContext.js';

// 【補足】このファイルの役割: debugLogger.ts（セッションごとのデバッグログファイル
// <ランタイムベースディレクトリ>/debug/<sessionId>.txt に書き込むロガー）の単体テスト。
// 検証する主な点:
// 1. 書き込みの有効/無効（環境変数 QWEN_DEBUG_LOG_FILE、セッション未設定時は何もしない）
// 2. ログ行の書式（時刻・レベル・タグ・トレース ID、複数引数や Error・オブジェクトの整形）
// 3. 書き込み先セッションの解決順（runWithDebugLogSession > sessionIdContext > グローバルセッション）。
//    1 プロセスで複数セッションを扱うデーモンモードでログが混ざらないために重要
// 4. 書き込み失敗時の「劣化（degraded）」フラグ（UI で警告表示に使う）
// 5. `latest` シンボリックリンク（最新のログファイルへの別名 alias）の更新・再試行・連続失敗時の打ち切り・直列化
// ファイル操作は node:fs の promises をモックに差し替えて、実際のディスクには書かない。
// ロガーは非同期の撃ちっぱなし（fire-and-forget）で書き込むので、各テストは vi.runAllTimersAsync() で
// 保留中のタイマー・Promise を流し切ってから結果を検査している。

// 【補足】node:fs のうち promises の各関数だけをモックに置き換え、それ以外は本物（importOriginal）を使う。
// readlink は beforeEach で「直前に作ったシンボリックリンクの参照先を返す」実装に上書きされる。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    promises: {
      ...actual.promises,
      mkdir: vi.fn().mockResolvedValue(undefined),
      appendFile: vi.fn().mockResolvedValue(undefined),
      unlink: vi.fn().mockResolvedValue(undefined),
      symlink: vi.fn().mockResolvedValue(undefined),
      readlink: vi.fn().mockResolvedValue(''),
      copyFile: vi.fn().mockResolvedValue(undefined),
    },
  };
});

// 【補足】テレメトリー（OpenTelemetry）のトレース文脈は既定で「なし」にし、必要なテストだけ値を返させる。
vi.mock('../telemetry/trace-context.js', () => ({
  getTraceContext: vi.fn().mockReturnValue(null),
}));

describe('debugLogger', () => {
  const mockSession: DebugLogSession = {
    getSessionId: () => 'test-session-123',
  };

  const previousDebugLogFileEnv = process.env['QWEN_DEBUG_LOG_FILE'];

  // 【補足】各テストの前処理:
  // 1. ファイル出力を有効化し、時刻を 2026-01-24T10:30:00Z に固定（偽タイマー）してログ行を予測可能にする
  // 2. セッションを設定すると `latest` リンクの更新が走るので、一度タイマーを流し切ってから
  //    状態とモックの呼び出し記録をリセットし、各テストを「セッション設定済み・記録ゼロ」から始める
  // 3. readlink は「最後に symlink した参照先」を返すようにし、リンク更新の検証（正しく向いたか）を成功させる
  beforeEach(async () => {
    process.env['QWEN_DEBUG_LOG_FILE'] = '1';
    Storage.setRuntimeBaseDir(null);
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-24T10:30:00.000Z'));
    resetDebugLoggingState();
    setDebugLogSession(mockSession);
    await vi.runAllTimersAsync();
    resetDebugLoggingState();
    vi.clearAllMocks();
    vi.mocked(fs.readlink).mockImplementation(async () => {
      const target = vi.mocked(fs.symlink).mock.calls.at(-1)?.[0];
      if (typeof target !== 'string') {
        throw new Error('symlink target unavailable');
      }
      return target;
    });
    vi.mocked(getTraceContext).mockReturnValue(null);
  });

  afterEach(() => {
    vi.useRealTimers();
    setDebugLogSession(null);
    Storage.setRuntimeBaseDir(null);
    if (previousDebugLogFileEnv === undefined) {
      delete process.env['QWEN_DEBUG_LOG_FILE'];
    } else {
      process.env['QWEN_DEBUG_LOG_FILE'] = previousDebugLogFileEnv;
    }
  });

  describe('createDebugLogger', () => {
    // 【補足】セッションが未設定ならロガーは何もしない（どのファイルに書くべきか決まらないため）。
    it('returns no-op logger when session is unset', () => {
      setDebugLogSession(null);
      const logger = createDebugLogger();
      logger.debug('test');
      logger.info('test');
      logger.warn('test');
      logger.error('test');
      expect(fs.appendFile).not.toHaveBeenCalled();
    });

    // 【補足】warnWithDelivery はファイルに実際に届いたかをコールバックで通知する。
    // セッションなし → false、ファイル出力無効 → false、成功 → true、appendFile 失敗 → false の順に確認する。
    // `logger.warnWithDelivery?.(...)` はオプショナル呼び出し（メソッドが未定義なら呼ばない）。
    it('reports delivery for disabled, successful and failed writes', async () => {
      const deliveries: boolean[] = [];
      const logger = createDebugLogger('DELIVERY_TEST');
      const submit = (message: string) => {
        logger.warnWithDelivery?.(
          (delivered) => deliveries.push(delivered),
          message,
        );
      };

      setDebugLogSession(null);
      submit('no session');
      expect(deliveries).toEqual([false]);
      expect(fs.appendFile).not.toHaveBeenCalled();

      setDebugLogSession(mockSession);
      process.env['QWEN_DEBUG_LOG_FILE'] = '0';
      submit('file output disabled');
      expect(deliveries).toEqual([false, false]);
      expect(fs.appendFile).not.toHaveBeenCalled();

      process.env['QWEN_DEBUG_LOG_FILE'] = '1';
      submit('delivered');
      await vi.runAllTimersAsync();
      expect(deliveries).toEqual([false, false, true]);
      expect(fs.appendFile).toHaveBeenCalledOnce();

      vi.mocked(fs.appendFile).mockRejectedValueOnce(new Error('Disk full'));
      submit('not delivered');
      await vi.runAllTimersAsync();
      expect(deliveries).toEqual([false, false, true, false]);
      expect(fs.appendFile).toHaveBeenCalledTimes(2);
    });

    // 【補足】runWithoutDebugLogSession のコールバック内（await をまたいでも）ではログを出さず、
    // 外に出れば通常どおり書き込むことを確認する。AsyncLocalStorage による非同期コンテキスト単位の抑止。
    it('suppresses the global debug session within an async context', async () => {
      const logger = createDebugLogger('READ_ONLY');

      await runWithoutDebugLogSession(async () => {
        logger.warn('hidden before await');
        await Promise.resolve();
        logger.error('hidden after await');
      });
      await vi.runAllTimersAsync();

      expect(fs.mkdir).not.toHaveBeenCalled();
      expect(fs.appendFile).not.toHaveBeenCalled();

      logger.info('visible outside context');
      await vi.runAllTimersAsync();
      expect(fs.appendFile).toHaveBeenCalledOnce();
    });

    // 【補足】基本形: debug ディレクトリを作成し、「時刻 [レベル] メッセージ\n」をセッションのログファイルに追記する。
    it('writes debug log without trace context when telemetry context is unset', async () => {
      const logger = createDebugLogger();
      logger.debug('Hello world');

      await vi.runAllTimersAsync();

      expect(fs.mkdir).toHaveBeenCalledWith(Storage.getGlobalDebugDir(), {
        recursive: true,
      });
      expect(fs.appendFile).toHaveBeenCalledWith(
        Storage.getDebugLogPath('test-session-123'),
        '2026-01-24T10:30:00.000Z [DEBUG] Hello world\n',
        'utf8',
      );
    });

    // 【補足】ファイル出力は既定で無効（オプトイン）。未設定や空・'0'・'false'・'off'・'no' では書き込まない。
    it('does not write debug log by default when QWEN_DEBUG_LOG_FILE is unset', async () => {
      delete process.env['QWEN_DEBUG_LOG_FILE'];

      const logger = createDebugLogger();
      logger.info('default log');

      await vi.runAllTimersAsync();

      expect(fs.appendFile).not.toHaveBeenCalled();
    });

    it.each(['', ' ', '0', 'false', 'off', 'no'])(
      'does not write debug log when QWEN_DEBUG_LOG_FILE is %j',
      async (value) => {
        process.env['QWEN_DEBUG_LOG_FILE'] = value;

        const logger = createDebugLogger();
        logger.info('disabled log');

        await vi.runAllTimersAsync();

        expect(fs.appendFile).not.toHaveBeenCalled();
      },
    );

    it('writes log with tag when provided', async () => {
      const logger = createDebugLogger('STARTUP');
      logger.info('Server started');

      await vi.runAllTimersAsync();

      expect(fs.appendFile).toHaveBeenCalledWith(
        Storage.getDebugLogPath('test-session-123'),
        '2026-01-24T10:30:00.000Z [INFO] [STARTUP] Server started\n',
        'utf8',
      );
    });

    it('writes different log levels correctly', async () => {
      const logger = createDebugLogger();

      logger.debug('debug message');
      logger.info('info message');
      logger.warn('warn message');
      logger.error('error message');

      await vi.runAllTimersAsync();

      const calls = vi.mocked(fs.appendFile).mock.calls;
      expect(calls[0]?.[1]).toContain('[DEBUG]');
      expect(calls[1]?.[1]).toContain('[INFO]');
      expect(calls[2]?.[1]).toContain('[WARN]');
      expect(calls[3]?.[1]).toContain('[ERROR]');
    });

    // 【補足】以下 4 テストはトレース文脈（trace_id / span_id）の付与。OpenTelemetry のトレースと
    // デバッグログを突き合わせられるようにするためのもの。文脈がなければ付けず、ID を勝手に生成もしない。
    it('uses trace context when getTraceContext returns a context', async () => {
      vi.mocked(getTraceContext).mockReturnValue({
        traceId: 'realtraceidddddddddddddddddddddd',
        spanId: 'realspanid111111',
        traceFlags: 1,
      });

      const logger = createDebugLogger();
      logger.debug('with real span');

      await vi.runAllTimersAsync();

      expect(fs.appendFile).toHaveBeenCalledWith(
        expect.any(String),
        expect.stringContaining(
          '[trace_id=realtraceidddddddddddddddddddddd span_id=realspanid111111]',
        ),
        'utf8',
      );
    });

    it('omits trace context when getTraceContext returns null', async () => {
      vi.mocked(getTraceContext).mockReturnValue(null);

      const logger = createDebugLogger();
      logger.debug('no trace context');

      await vi.runAllTimersAsync();

      expect(fs.appendFile).toHaveBeenCalledWith(
        expect.any(String),
        expect.not.stringContaining('trace_id='),
        'utf8',
      );
    });

    it('does not synthesize span ids when telemetry context is unset', async () => {
      const logger = createDebugLogger();
      logger.debug('first line');
      logger.debug('second line');

      await vi.runAllTimersAsync();

      const calls = vi.mocked(fs.appendFile).mock.calls;
      expect(calls).toHaveLength(2);

      expect(calls[0]?.[1]).not.toContain('span_id=');
      expect(calls[1]?.[1]).not.toContain('span_id=');
    });

    it('uses the session root span context for fallback trace context', async () => {
      vi.mocked(getTraceContext).mockReturnValue({
        traceId: 'cccccccccccccccccccccccccccccccc',
        spanId: 'dddddddddddddddd',
        traceFlags: 1,
      });

      const logger = createDebugLogger();
      logger.debug('session root fallback');

      await vi.runAllTimersAsync();

      expect(fs.appendFile).toHaveBeenCalledWith(
        expect.any(String),
        expect.stringContaining(
          '[trace_id=cccccccccccccccccccccccccccccccc span_id=dddddddddddddddd]',
        ),
        'utf8',
      );
    });

    // 【補足】ディレクトリ作成（mkdir）はキャッシュされるが、ランタイムのベースディレクトリが変わったら
    // 新しい場所に debug ディレクトリを作り直すことを確認する（古いキャッシュで書き込み先を誤らないため）。
    it('creates a new debug directory after the runtime base dir changes', async () => {
      Storage.setRuntimeBaseDir(path.resolve('runtime-a'));
      const logger = createDebugLogger();
      logger.debug('first');
      await vi.runAllTimersAsync();

      Storage.setRuntimeBaseDir(path.resolve('runtime-b'));
      logger.debug('second');
      await vi.runAllTimersAsync();

      const mkdirCalls = vi.mocked(fs.mkdir).mock.calls;
      expect(mkdirCalls).toContainEqual([
        path.join(path.resolve('runtime-a'), 'debug'),
        { recursive: true },
      ]);
      expect(mkdirCalls).toContainEqual([
        path.join(path.resolve('runtime-b'), 'debug'),
        { recursive: true },
      ]);
    });

    // 【補足】console.log と同様に、複数引数はスペース区切り、Error はスタック付き、
    // オブジェクトは util.inspect（Node.js 標準の整形関数）で文字列化される。
    it('formats multiple arguments', async () => {
      const logger = createDebugLogger();
      logger.debug('Count:', 42, 'items');

      await vi.runAllTimersAsync();

      expect(fs.appendFile).toHaveBeenCalledWith(
        expect.any(String),
        expect.stringContaining('Count: 42 items'),
        'utf8',
      );
    });

    it('formats Error objects with stack trace', async () => {
      const logger = createDebugLogger();
      const error = new Error('Something went wrong');
      logger.error('Failed:', error);

      await vi.runAllTimersAsync();

      const call = vi.mocked(fs.appendFile).mock.calls[0];
      expect(call?.[1]).toContain('Failed:');
      expect(call?.[1]).toContain('Error: Something went wrong');
    });

    it('formats objects using util.inspect', async () => {
      const logger = createDebugLogger();
      logger.debug('Data:', { foo: 'bar', count: 123 });

      await vi.runAllTimersAsync();

      const call = vi.mocked(fs.appendFile).mock.calls[0];
      expect(call?.[1]).toContain('foo');
      expect(call?.[1]).toContain('bar');
    });

    it('prefers sessionIdContext over the global debug session', async () => {
      // Simulate daemon mode: a Config for session-B was created last and
      // overwrote the process-wide debug session, but this code is running
      // inside session-A's async context.
      //
      // 日本語
      // デーモンモードを模擬する: セッション B 用の Config が最後に作られてプロセス全体のデバッグセッションを
      // 上書きしたが、このコードはセッション A の非同期コンテキストの中で動いている。
      // 【補足】sessionIdContext.run('session-A', fn) は、fn とその中から始まる非同期処理すべてで
      // 「現在のセッション ID = session-A」となる文脈を作る。ログは A のファイルに書かれ、B には書かれないこと。
      setDebugLogSession({ getSessionId: () => 'session-B' });
      const logger = createDebugLogger('DAEMON');

      sessionIdContext.run('session-A', () => {
        logger.info('message from A');
      });

      await vi.runAllTimersAsync();

      expect(fs.appendFile).toHaveBeenCalledWith(
        Storage.getDebugLogPath('session-A'),
        expect.stringContaining('[DAEMON] message from A'),
        'utf8',
      );
      expect(fs.appendFile).not.toHaveBeenCalledWith(
        Storage.getDebugLogPath('session-B'),
        expect.stringContaining('message from A'),
        'utf8',
      );
    });

    // 【補足】優先順位の確認: runWithDebugLogSession による明示的な指定（session-C）は sessionIdContext（A）より強い。
    // 次のテストでは、runWithoutDebugLogSession による抑止も sessionIdContext より優先されることを確認する。
    it('preserves runWithDebugLogSession override above sessionIdContext', async () => {
      setDebugLogSession({ getSessionId: () => 'session-B' });
      const logger = createDebugLogger('OVERRIDE');

      sessionIdContext.run('session-A', () => {
        runWithDebugLogSession({ getSessionId: () => 'session-C' }, () => {
          logger.info('message from C');
        });
      });

      await vi.runAllTimersAsync();

      expect(fs.appendFile).toHaveBeenCalledExactlyOnceWith(
        Storage.getDebugLogPath('session-C'),
        expect.stringContaining('[OVERRIDE] message from C'),
        'utf8',
      );
    });

    it('honors runWithoutDebugLogSession suppression inside sessionIdContext', async () => {
      setDebugLogSession({ getSessionId: () => 'session-B' });
      const logger = createDebugLogger('SUPPRESSED');

      sessionIdContext.run('session-A', () => {
        runWithoutDebugLogSession(() => {
          logger.info('this must not be logged');
        });
      });

      await vi.runAllTimersAsync();

      expect(fs.appendFile).not.toHaveBeenCalled();
    });
  });

  // 【補足】isDebugLoggingDegraded は、ログの mkdir / appendFile が一度でも失敗したら true になり、
  // その後の書き込みが成功しても true のまま（resetDebugLoggingState でのみ戻る）。
  // CLI の UI（DebugModeNotification）が「デバッグログが正常に書けていない」と知らせるために使う。
  // 配信通知コールバック（observer）が例外を投げても、それを書き込み失敗と取り違えないことも確認する。
  describe('isDebugLoggingDegraded', () => {
    it('returns false when no failures have occurred', () => {
      expect(isDebugLoggingDegraded()).toBe(false);
    });

    it('returns true when mkdir fails', async () => {
      resetDebugLoggingState();
      vi.mocked(fs.mkdir).mockRejectedValueOnce(new Error('Permission denied'));

      const logger = createDebugLogger();
      logger.debug('test');

      await vi.runAllTimersAsync();

      expect(isDebugLoggingDegraded()).toBe(true);
    });

    it('returns true when appendFile fails', async () => {
      vi.mocked(fs.appendFile).mockRejectedValueOnce(new Error('Disk full'));

      const logger = createDebugLogger();
      logger.debug('test');

      await vi.runAllTimersAsync();

      expect(isDebugLoggingDegraded()).toBe(true);
    });

    it('does not blame a successful append for a throwing observer', async () => {
      const logger = createDebugLogger();
      logger.warnWithDelivery?.(() => {
        throw new Error('observer failed');
      }, 'successful append');

      await vi.runAllTimersAsync();

      expect(fs.appendFile).toHaveBeenCalledOnce();
      expect(isDebugLoggingDegraded()).toBe(false);
    });

    it('keeps degraded state when a failed append also has a throwing observer', async () => {
      vi.mocked(fs.appendFile).mockRejectedValueOnce(new Error('Disk full'));
      const deliveries: boolean[] = [];
      const logger = createDebugLogger();
      logger.warnWithDelivery?.((delivered) => {
        deliveries.push(delivered);
        throw new Error('observer failed');
      }, 'failed append');

      await vi.runAllTimersAsync();

      expect(fs.appendFile).toHaveBeenCalledOnce();
      // The observer's exception neither escapes nor repeats the receipt, and
      // the real append failure is still recorded.
      // （observer の例外は外に漏れず、受信通知（receipt）が重複して呼ばれることもなく、
      // 本当の追記失敗はちゃんと記録されている。）
      expect(deliveries).toEqual([false]);
      expect(isDebugLoggingDegraded()).toBe(true);
    });

    it('stays true after failure even if subsequent writes succeed', async () => {
      vi.mocked(fs.appendFile).mockRejectedValueOnce(
        new Error('Temporary error'),
      );

      const logger = createDebugLogger();
      logger.debug('first write fails');
      await vi.runAllTimersAsync();

      expect(isDebugLoggingDegraded()).toBe(true);

      vi.mocked(fs.appendFile).mockResolvedValue(undefined);
      logger.debug('second write succeeds');
      await vi.runAllTimersAsync();

      expect(isDebugLoggingDegraded()).toBe(true);
    });
  });

  // 【補足】debug ディレクトリの `latest` は、いま書き込まれているセッションのログファイルを指すシンボリックリンク。
  // 開発者が `tail -f .../debug/latest` のように最新ログを追えるようにするためのもの。更新手順は
  // unlink（旧リンク削除）→ symlink（相対パス '<sessionId>.txt' で作成）→ readlink（正しく向いたか検証）。
  // 同じセッションでの再更新は重複排除マーカー（dedup marker）で省略し、失敗時は次の書き込みで再試行するが、
  // 連続 3 回失敗したら（symlink が使えない環境とみなし）再試行をやめる。セッションが変われば再び試す。
  // 失敗してもファイルコピー（copyFile）での代用はしない。
  describe('latest debug log symlink', () => {
    const expectedLatestPath = path.join(Storage.getGlobalDebugDir(), 'latest');
    const uuidSession: DebugLogSession = {
      getSessionId: () => '92ec0176-d354-4147-848b-5cd2d80609c4',
    };

    it('creates a symlink to the current session log file', async () => {
      resetDebugLoggingState();
      setDebugLogSession(uuidSession);

      await vi.runAllTimersAsync();

      expect(fs.unlink).toHaveBeenCalledWith(expectedLatestPath);
      expect(fs.symlink).toHaveBeenCalledWith(
        '92ec0176-d354-4147-848b-5cd2d80609c4.txt',
        expectedLatestPath,
      );
    });

    it('does not create latest symlink when QWEN_DEBUG_LOG_FILE is unset', async () => {
      delete process.env['QWEN_DEBUG_LOG_FILE'];
      vi.clearAllMocks();
      resetDebugLoggingState();
      setDebugLogSession(uuidSession);

      await vi.runAllTimersAsync();

      expect(fs.symlink).not.toHaveBeenCalled();
    });

    // 【補足】UUID 形式でないセッション ID（テスト用・内部用の疑似セッション）では `latest` を張り替えない。
    it('does not point latest at non-session debug logs', async () => {
      resetDebugLoggingState();
      setDebugLogSession({ getSessionId: () => 'log-to-span-sink-test' });

      await vi.runAllTimersAsync();

      expect(fs.symlink).not.toHaveBeenCalled();
      expect(fs.appendFile).not.toHaveBeenCalled();
    });

    it('does not create symlink when session is cleared', async () => {
      vi.clearAllMocks();
      resetDebugLoggingState();
      setDebugLogSession(null);

      await vi.runAllTimersAsync();

      expect(fs.symlink).not.toHaveBeenCalled();
    });

    it('does not fall back to copy when symlink fails', async () => {
      resetDebugLoggingState();
      vi.mocked(fs.symlink).mockRejectedValueOnce(new Error('EPERM'));
      vi.mocked(fs.readlink).mockRejectedValueOnce(new Error('ENOENT'));

      setDebugLogSession(uuidSession);

      await vi.runAllTimersAsync();

      expect(fs.copyFile).not.toHaveBeenCalled();
    });

    // 【補足】1 回目の更新が失敗したら、同じセッションの次の書き込みで再試行する。成功後は重複排除マーカーが
    // 残るので、さらに書き込んでも symlink は呼ばれない（呼び出し回数 2 のまま）。
    it('retries the latest alias after a failed update', async () => {
      resetDebugLoggingState();
      vi.mocked(fs.symlink)
        .mockRejectedValueOnce(new Error('EPERM'))
        .mockResolvedValue(undefined);
      vi.mocked(fs.readlink)
        .mockRejectedValueOnce(new Error('ENOENT'))
        .mockResolvedValue('92ec0176-d354-4147-848b-5cd2d80609c4.txt');

      setDebugLogSession(uuidSession);
      await vi.runAllTimersAsync();
      expect(fs.symlink).toHaveBeenCalledOnce();

      createDebugLogger().info('retry alias update');
      await vi.runAllTimersAsync();

      expect(fs.symlink).toHaveBeenCalledTimes(2);
      expect(fs.symlink).toHaveBeenLastCalledWith(
        '92ec0176-d354-4147-848b-5cd2d80609c4.txt',
        expectedLatestPath,
      );

      // A successful (re)try must leave the dedup marker in place: another
      // write for the same session may not re-run the alias update.
      // （（再）試行が成功したら重複排除マーカーはそのまま残らなければならない: 同じセッションの
      // 別の書き込みで alias の更新を再実行してはいけない。）
      createDebugLogger().info('same session again');
      await vi.runAllTimersAsync();

      expect(fs.symlink).toHaveBeenCalledTimes(2);
    });

    // 【補足】連続失敗回数（failure streak）は、成功すると 0 に戻ることを確認する。
    // readlink の戻り値を Once で順番に積んでおき、A 失敗 → A 成功 → B 失敗（参照先違い）→ B 失敗 → B 3 回目、
    // というシナリオを作る。symlink の総呼び出し回数 5 で「B が 3 回目も試行できた」ことを判定する。
    it('resets the failure streak on a successful alias update', async () => {
      resetDebugLoggingState();
      const otherSession = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
      vi.mocked(fs.symlink).mockResolvedValue(undefined);
      vi.mocked(fs.readlink)
        // A's first attempt fails, its retry verifies successfully.
        // （A の 1 回目は失敗し、再試行では検証に成功する。）
        .mockRejectedValueOnce(new Error('ENOENT'))
        .mockResolvedValueOnce('92ec0176-d354-4147-848b-5cd2d80609c4.txt')
        // B's first attempt "succeeds" at the fs level but points at the
        // wrong target — the mismatch branch must count as a failure.
        // （B の 1 回目はファイルシステム上は「成功」するが参照先が違う。この不一致の分岐は失敗として数えなければならない。）
        .mockResolvedValueOnce('92ec0176-d354-4147-848b-5cd2d80609c4.txt')
        .mockRejectedValue(new Error('ENOENT'));

      setDebugLogSession(uuidSession);
      await vi.runAllTimersAsync();

      const logger = createDebugLogger();
      logger.info('A retries');
      await vi.runAllTimersAsync();
      expect(fs.symlink).toHaveBeenCalledTimes(2);

      // A's success reset the streak, so B's two failures land at streak 1
      // and 2 — below the cap — and B still gets a third attempt. Without
      // the reset, A's initial failure would push B's second failure to the
      // cap and the marker would go sticky one failure early.
      //
      // 日本語
      // A の成功で連続失敗回数がリセットされたので、B の 2 回の失敗は回数 1 と 2 となり上限未満であり、
      // B はまだ 3 回目を試行できる。リセットがなければ、A の最初の失敗のせいで B の 2 回目の失敗が上限に達し、
      // マーカーが 1 回早く固定（sticky: 以後再試行しない状態）になってしまう。
      sessionIdContext.run(otherSession, () => {
        logger.info('B first failure');
      });
      await vi.runAllTimersAsync();
      sessionIdContext.run(otherSession, () => {
        logger.info('B second failure');
      });
      await vi.runAllTimersAsync();
      sessionIdContext.run(otherSession, () => {
        logger.info('B third attempt');
      });
      await vi.runAllTimersAsync();

      expect(fs.symlink).toHaveBeenCalledTimes(5);

      // Restore the factory defaults for later tests.
      // （後続のテストのために、モックを vi.mock で定義した既定の振る舞いに戻す。
      // 【補足】vi.clearAllMocks は呼び出し記録を消すだけで mockResolvedValue 等の実装は戻さないため。）
      vi.mocked(fs.symlink).mockResolvedValue(undefined);
      vi.mocked(fs.readlink).mockResolvedValue('');
    });

    // 【補足】symlink が毎回失敗する環境（Windows で権限がない等）では、3 回で諦めて以後は試行しない。
    // 書き込みのたびに失敗確定の unlink/symlink を繰り返す無駄を防ぐため。
    it('stops retrying the alias after consecutive persistent failures', async () => {
      resetDebugLoggingState();
      vi.mocked(fs.symlink).mockRejectedValue(new Error('EPERM'));
      vi.mocked(fs.readlink).mockRejectedValue(new Error('ENOENT'));

      setDebugLogSession(uuidSession);
      await vi.runAllTimersAsync();

      const logger = createDebugLogger();
      for (let i = 0; i < 5; i += 1) {
        logger.info(`doomed alias attempt ${i}`);
        await vi.runAllTimersAsync();
      }

      // Attempts 1-3 retry; at the streak cap the marker stays sticky, so
      // the remaining writes must not re-run the doomed unlink/symlink.
      // （1〜3 回目は再試行する。連続失敗の上限に達するとマーカーが固定されるので、
      // 残りの書き込みでは失敗が確定している unlink/symlink を再実行してはいけない。）
      expect(fs.symlink).toHaveBeenCalledTimes(3);

      // Restore the factory defaults for later tests.
      // （後続のテストのために、モックを既定の振る舞いに戻す。）
      vi.mocked(fs.symlink).mockResolvedValue(undefined);
      vi.mocked(fs.readlink).mockResolvedValue('');
    });

    it('recovers from the streak cap when a later alias update succeeds', async () => {
      // The cap must behave like a circuit breaker, not a latch: a capped
      // streak still attempts on a session CHANGE (different dedup key), and
      // one success re-opens retries for subsequent transient failures.
      //
      // 日本語
      // 上限はラッチ（一度掛かったら戻らない留め金）ではなく、サーキットブレーカーのように振る舞わなければならない:
      // 上限に達していても、セッションが「変わった」とき（重複排除キーが異なる）は試行し、
      // 1 回成功すれば、その後の一時的な失敗に対する再試行が再び可能になる。
      resetDebugLoggingState();
      const otherSession = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
      vi.mocked(fs.symlink).mockResolvedValue(undefined);
      vi.mocked(fs.readlink)
        // A's three failures reach the cap.
        // （A の 3 回の失敗で上限に達する。）
        .mockRejectedValueOnce(new Error('ENOENT'))
        .mockRejectedValueOnce(new Error('ENOENT'))
        .mockRejectedValueOnce(new Error('ENOENT'))
        // B's attempt succeeds and resets the streak.
        // （B の試行は成功し、連続失敗回数をリセットする。）
        .mockResolvedValueOnce('6ba7b810-9dad-11d1-80b4-00c04fd430c8.txt')
        // A's post-recovery failure must retry again.
        // （回復後の A の失敗は、再び再試行されなければならない。）
        .mockRejectedValue(new Error('ENOENT'));

      setDebugLogSession(uuidSession);
      await vi.runAllTimersAsync();
      const logger = createDebugLogger();
      logger.info('A failure 2');
      await vi.runAllTimersAsync();
      logger.info('A failure 3');
      await vi.runAllTimersAsync();
      logger.info('A at cap — sticky');
      await vi.runAllTimersAsync();
      expect(fs.symlink).toHaveBeenCalledTimes(3);

      // Session change: the capped streak must not block B's attempt.
      // （セッション変更: 上限に達した連続失敗回数が B の試行を妨げてはいけない。）
      sessionIdContext.run(otherSession, () => {
        logger.info('B succeeds');
      });
      await vi.runAllTimersAsync();
      expect(fs.symlink).toHaveBeenCalledTimes(4);

      // B's success re-opened the breaker: A's next failure retries again.
      // （B の成功でブレーカーが再び開いた: A の次の失敗では再試行が行われる。）
      logger.info('A fails after recovery');
      await vi.runAllTimersAsync();
      logger.info('A retries');
      await vi.runAllTimersAsync();
      expect(fs.symlink).toHaveBeenCalledTimes(6);

      // Restore the factory defaults for later tests.
      // （後続のテストのために、モックを既定の振る舞いに戻す。）
      vi.mocked(fs.symlink).mockResolvedValue(undefined);
      vi.mocked(fs.readlink).mockResolvedValue('');
    });

    // 【補足】競合のテスト: A の更新が B の更新予約より後で失敗した場合でも、A の古い（stale）失敗処理が
    // B の重複排除マーカーを消してはいけない。消すと B の書き込みのたびに無駄な再更新が走る。
    // symlink を「後から手動で resolve/reject できる Promise（deferred）」を返すモックにして、
    // 完了順序をテスト側で制御している。aliasGeneration（世代番号）で古い結果を無視する実装の検証。
    it('does not let a stale failed update clear a newer session marker', async () => {
      resetDebugLoggingState();
      vi.clearAllMocks();

      const otherSession = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
      const deferreds: Array<{
        resolve: () => void;
        reject: (err: Error) => void;
      }> = [];
      vi.mocked(fs.symlink).mockImplementation(
        () =>
          new Promise<void>((resolve, reject) => {
            deferreds.push({ resolve: () => resolve(), reject });
          }),
      );
      vi.mocked(fs.unlink).mockResolvedValue(undefined);
      vi.mocked(fs.readlink).mockResolvedValue(`${otherSession}.txt`);

      const logger = createDebugLogger();
      sessionIdContext.run('92ec0176-d354-4147-848b-5cd2d80609c4', () => {
        logger.info('message from A');
      });
      sessionIdContext.run(otherSession, () => {
        logger.info('message from B');
      });
      await vi.runAllTimersAsync();

      // A's update fails only after B's was scheduled (B owns the marker).
      // （A の更新は、B の更新が予約された後になって失敗する（マーカーの所有者は B）。）
      deferreds[0]!.reject(new Error('EPERM'));
      await vi.runAllTimersAsync();
      deferreds[1]!.resolve();
      await vi.runAllTimersAsync();

      expect(fs.symlink).toHaveBeenCalledTimes(2);

      // B's marker must have survived A's stale failure: another write from
      // B may not re-run the alias update.
      // （B のマーカーは A の古い失敗の後も残っていなければならない: B からの別の書き込みで
      // alias の更新を再実行してはいけない。）
      sessionIdContext.run(otherSession, () => {
        logger.info('B again');
      });
      await vi.runAllTimersAsync();

      expect(fs.symlink).toHaveBeenCalledTimes(2);

      // Restore the factory defaults for later tests.
      // （後続のテストのために、モックを既定の振る舞いに戻す。）
      vi.mocked(fs.symlink).mockResolvedValue(undefined);
      vi.mocked(fs.readlink).mockResolvedValue('');
    });

    it('does not create symlink when debug logging is disabled', async () => {
      process.env['QWEN_DEBUG_LOG_FILE'] = '0';
      vi.clearAllMocks();
      resetDebugLoggingState();
      setDebugLogSession(uuidSession);

      await vi.runAllTimersAsync();

      expect(fs.symlink).not.toHaveBeenCalled();
    });

    // 【補足】プロセスの途中で書き込み先セッションが変わったら（デーモンで別セッションのログが来たら）、
    // `latest` をそのセッションのログファイルへ向け直す。
    it('updates latest alias when the active session changes mid-process', async () => {
      resetDebugLoggingState();
      setDebugLogSession(uuidSession);
      const otherSession = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';

      vi.clearAllMocks();
      const logger = createDebugLogger();

      sessionIdContext.run(otherSession, () => {
        logger.info('message from other session');
      });

      await vi.runAllTimersAsync();

      expect(fs.symlink).toHaveBeenCalledWith(
        '6ba7b810-9dad-11d1-80b4-00c04fd430c8.txt',
        expectedLatestPath,
      );
    });

    it('serializes alias updates so two sessions do not race unlink/symlink', async () => {
      resetDebugLoggingState();
      vi.clearAllMocks();

      // Each symlink call returns a deferred promise so we can control when
      // the serialized update finishes and observe the next one waiting.
      // （symlink の各呼び出しは後から完了させられる Promise を返すので、直列化された更新がいつ終わるかを制御し、
      // 次の更新が待たされていることを観察できる。）
      // 【補足】unlink と symlink の間に別セッションの unlink が割り込むと、リンクが消えたり作成が EEXIST で
      // 失敗したりする。実装は Promise チェーン（aliasChain）で更新を 1 つずつ順番に実行している。
      const deferreds: Array<{ resolve: () => void }> = [];
      vi.mocked(fs.symlink).mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            deferreds.push({ resolve });
          }),
      );
      vi.mocked(fs.unlink).mockResolvedValue(undefined);

      const sessionA = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
      const sessionB = '7ba7b810-9dad-11d1-80b4-00c04fd430c8';
      const logger = createDebugLogger();

      sessionIdContext.run(sessionA, () => {
        logger.info('message from A');
      });
      sessionIdContext.run(sessionB, () => {
        logger.info('message from B');
      });

      // Let the first serialized alias update reach fs.symlink.
      // （直列化された最初の alias 更新を fs.symlink の呼び出しまで進める。）
      await vi.runAllTimersAsync();

      expect(fs.symlink).toHaveBeenCalledOnce();
      expect(fs.symlink).toHaveBeenLastCalledWith(
        `${sessionA}.txt`,
        expectedLatestPath,
      );

      // Finish the first update; the second should now start.
      // （最初の更新を完了させると、2 番目の更新がここで始まるはず。）
      deferreds[0]!.resolve();
      await vi.runAllTimersAsync();

      expect(fs.symlink).toHaveBeenCalledTimes(2);
      expect(fs.symlink).toHaveBeenLastCalledWith(
        `${sessionB}.txt`,
        expectedLatestPath,
      );
    });
  });

  // 【補足】resetDebugLoggingState は劣化フラグなどモジュール内部の状態を初期化する（主にテスト用）。
  describe('resetDebugLoggingState', () => {
    it('resets the degraded state', async () => {
      vi.mocked(fs.appendFile).mockRejectedValueOnce(new Error('Disk full'));

      const logger = createDebugLogger();
      logger.debug('test');
      await vi.runAllTimersAsync();

      expect(isDebugLoggingDegraded()).toBe(true);

      resetDebugLoggingState();

      expect(isDebugLoggingDegraded()).toBe(false);
    });
  });
});
