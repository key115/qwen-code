/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: dws-event-stream.ts の startDwsEventProcess()（`dws` のイベント購読用の
// 長時間プロセスを起動し、stdout の NDJSON（1 行 1 JSON）を onLine へ渡す関数）を検証するテスト。
// 実物の dws は使わず、./fixtures/*.mjs の小さな Node スクリプトを `node <fixture>`
// （process.execPath = 現在の node 実行ファイル）で起動して、dws の振る舞いを模擬する。
// 各フィクスチャは stderr に `[event] ready` を書いて「準備完了」を知らせ、その後 stdout/stderr に
// 用途別の出力をする。本番では dws-channel.ts がこの関数でメッセージ受信を購読し、
// onError のエラー（retryable / retryAfterMs）を見て再接続するかを判断する。
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  DwsEventProcessError,
  startDwsEventProcess,
} from './dws-event-stream.js';

describe('DWS event process', () => {
  // 【補足】基本動作: ready 合図で Promise が解決し、stdout の行が onLine に届き、
  // stop()（stdin を閉じる）でプロセスが終了して closed が解決されること。
  // フィクスチャ dws-event-source.mjs は stdin の終端（end）で exit(0) する。
  // stop() 経由の終了なので onError は呼ばれないはず。
  it('becomes ready, forwards NDJSON lines, and stops by closing stdin', async () => {
    let resolveLine!: (line: string) => void;
    const line = new Promise<string>((resolve) => {
      resolveLine = resolve;
    });
    const onError = vi.fn();
    // 【補足】import.meta.url はこのテストファイル自身の URL（ESM での __dirname 相当）。
    // そこから相対でフィクスチャのパスを解決し、fileURLToPath でファイルパス文字列に変換する。
    const fixture = fileURLToPath(
      new URL('./fixtures/dws-event-source.mjs', import.meta.url),
    );

    const subscription = await startDwsEventProcess(
      process.execPath,
      [fixture],
      resolveLine,
      onError,
    );

    await expect(line).resolves.toBe('{"type":"fixture"}');
    subscription.stop();
    await expect(subscription.closed).resolves.toBeUndefined();
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】プロセスが stderr に構造化エラー JSON を書いて異常終了（exit 1）した場合、その内容が
  // DwsEventProcessError として onError に渡ることを検証する。
  // フィクスチャは 2 万段にネストした JSON の奥に message / retryable / retry_after_seconds を埋めており、
  // 深い入れ子でもスタックオーバーフローせずに探索でき、秒→ミリ秒（3 → 3_000）に変換されることも確認している。
  // retryable=false は「再試行しても無駄」という指示で、dws-channel.ts の再接続判断に使われる。
  it('preserves structured retry guidance from a stopped consumer', async () => {
    const onError = vi.fn();
    const fixture = fileURLToPath(
      new URL('./fixtures/dws-event-error-source.mjs', import.meta.url),
    );
    const subscription = await startDwsEventProcess(
      process.execPath,
      [fixture],
      vi.fn(),
      onError,
    );

    await subscription.closed;

    const error = onError.mock.calls[0]?.[0];
    expect(error).toBeInstanceOf(DwsEventProcessError);
    expect(error).toMatchObject({
      message: 'subscription denied',
      retryable: false,
      retryAfterMs: 3_000,
    });
  });

  // 【補足】stderr にエラーが出た後に正常なイベント行が届いたら、そのエラーは「回復済みの古いもの」として
  // 捨てられることを検証する。プロセスは exit(0) で終わるので、報告されるのは古いエラーではなく
  // 一般的な「consumer stopped (0)」（retryable 未指定＝再試行可）のエラー 1 回だけになる。
  it('clears stale process errors after a healthy event', async () => {
    const onLine = vi.fn();
    const onError = vi.fn();
    const fixture = fileURLToPath(
      new URL('./fixtures/dws-event-recovered-source.mjs', import.meta.url),
    );
    const subscription = await startDwsEventProcess(
      process.execPath,
      [fixture],
      onLine,
      onError,
    );

    await subscription.closed;

    expect(onLine).toHaveBeenCalledWith('{"type":"recovered"}');
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0]?.[0]).toMatchObject({
      message: 'DWS event consumer stopped (0).',
      retryable: undefined,
    });
  });

  // 【補足】最後の stdout 行の「後」に stderr エラーを書いて exit(0) するケース。
  // 正常終了（コード 0）なら記録済みの stderr エラーは古いとみなし、「consumer stopped (0)」を報告する。
  // Windows ではパイプの排出が exitCode 設定後になり、行受信による消去が働かないことがあるため、
  // 終了コードでも判定している（dws-event-stream.ts の close ハンドラー参照）。
  it('reports a clean exit instead of a stale stderr error', async () => {
    const onLine = vi.fn();
    const onError = vi.fn();
    const fixture = fileURLToPath(
      new URL('./fixtures/dws-event-clean-exit-source.mjs', import.meta.url),
    );
    const subscription = await startDwsEventProcess(
      process.execPath,
      [fixture],
      onLine,
      onError,
    );

    await subscription.closed;

    expect(onLine).toHaveBeenCalledWith('{"type":"final"}');
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0]?.[0]).toMatchObject({
      message: 'DWS event consumer stopped (0).',
      retryable: undefined,
    });
  });

  // 【補足】クラッシュ（exit 1）直前のエラーが、終了後にバッファから遅れて処理される stdout 行によって
  // 誤って消されないことを検証する。手順:
  // 1. 1 行目（sequence 1）の onLine を Promise で止めておく（その間 stdout は pause される）。
  // 2. その間にフィクスチャは 2 行目と stderr エラーを書いて exit(1) する。
  // 3. 100ms 待ってプロセス終了を確実にしてから 1 行目を解放する。
  // 4. 2 行目は「プロセス終了後」に処理されるので lastError を消さず、'subscription denied' が報告される。
  it('preserves a terminal error across stdout buffered after exit', async () => {
    let releaseFirstLine!: () => void;
    const firstLineBlocked = new Promise<void>((resolve) => {
      releaseFirstLine = resolve;
    });
    let markFirstLineStarted!: () => void;
    const firstLineStarted = new Promise<void>((resolve) => {
      markFirstLineStarted = resolve;
    });
    const onError = vi.fn();
    const fixture = fileURLToPath(
      new URL('./fixtures/dws-event-postmortem-source.mjs', import.meta.url),
    );
    const subscription = await startDwsEventProcess(
      process.execPath,
      [fixture],
      async (line) => {
        if (line === '{"sequence":1}') {
          markFirstLineStarted();
          await firstLineBlocked;
        }
      },
      onError,
    );

    await firstLineStarted;
    await new Promise((resolve) => setTimeout(resolve, 100));
    releaseFirstLine();
    await subscription.closed;

    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0]?.[0]).toMatchObject({
      message: 'subscription denied',
      retryable: false,
    });
  });

  // 【補足】一度に複数行が届いても onLine は 1 件ずつ直列に実行される（同時実行数の最大が 1）ことと、
  // 届いた順序が保たれることを検証する。チャットのメッセージ処理順が入れ替わらないための保証。
  // vi.waitFor は条件が満たされるまで繰り返し確認するポーリング用ヘルパー。
  it('serializes a burst of inbound event lines', async () => {
    let active = 0;
    let maxActive = 0;
    const handled: string[] = [];
    const fixture = fileURLToPath(
      new URL('./fixtures/dws-event-burst-source.mjs', import.meta.url),
    );
    const subscription = await startDwsEventProcess(
      process.execPath,
      [fixture],
      async (line) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        handled.push(line);
        active -= 1;
      },
      vi.fn(),
    );

    await vi.waitFor(() => expect(handled).toHaveLength(3));
    subscription.stop();
    await subscription.closed;

    expect(maxActive).toBe(1);
    expect(handled).toEqual([
      '{"sequence":1}',
      '{"sequence":2}',
      '{"sequence":3}',
    ]);
  });

  // 【補足】onLine と onError の両方が例外を投げても、未処理の Promise 拒否（unhandledRejection）が
  // 発生しないことを検証する。発生すると Node.js プロセスがクラッシュし得るため。
  // process.on('unhandledRejection') で一時的に捕捉し、finally で必ずリスナーを外す。
  // setImmediate を 1 回待つのは、遅れて発生する拒否もイベントループ 1 周分は拾うため。
  it('contains errors thrown by both the line and error handlers', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown): void => {
      unhandled.push(error);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const fixture = fileURLToPath(
        new URL('./fixtures/dws-event-source.mjs', import.meta.url),
      );
      const subscription = await startDwsEventProcess(
        process.execPath,
        [fixture],
        async () => {
          throw new Error('line failed');
        },
        () => {
          throw new Error('error handler failed');
        },
      );

      subscription.stop();
      await subscription.closed;
      await new Promise((resolve) => setImmediate(resolve));

      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
