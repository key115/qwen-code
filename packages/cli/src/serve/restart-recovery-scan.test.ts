/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { appendFileSync, mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  appendPromptLedgerRecord,
  type PromptLedgerRecord,
} from '@qwen-code/acp-bridge/promptLedger';
import {
  MAX_RESTART_RECOVERY_ITEMS,
  scanRestartRecoveries,
} from './restart-recovery-scan.js';

// 【補足】このファイルの役割: packages/cli/src/serve/restart-recovery-scan.ts の scanRestartRecoveries() の単体テスト。
// デーモン再起動（クラッシュ・シャットダウン）で中断されたセッションを、各セッションの
// プロンプト台帳（prompt ledger: プロンプト受付時と終了時に 1 行ずつ追記される JSONL ファイル）から検出する処理を検証する。
// 実際の一時ディレクトリに台帳ファイルを書き（acp-bridge の appendPromptLedgerRecord を使用）、次の観点を確認する:
// - 終了レコードがない（in_flight のまま）→ クラッシュとして列挙、ライブ実行中なら除外
// - interrupted や、ライフサイクル起因のエラー（daemon_shutdown 等）→ 中断として列挙。正常終了・無関係なエラー → 除外
// - プロンプト ID ごとに最新レコードを使う集約規則、末尾 64 KiB だけを読む制限、壊れた末尾行への耐性
// - 終了コードの安全化、期間（window）と mtime による足切り、新しい順ソートと件数上限での切り捨て
// 本番の呼び出し元は packages/cli/src/serve/routes/session.ts。

// 【補足】固定の「現在時刻」と、走査期間の開始（1 時間前）。実時刻に依存しないよう、レコードの at はこの値から作る。
// Date.UTC の月は 0 始まりなので 10 は 11 月。
const NOW = Date.UTC(2026, 10, 17, 12, 0, 0);
const WINDOW_START = NOW - 60 * 60 * 1000;

// 【補足】テストごとに作った一時ディレクトリを記録し、afterEach でまとめて削除する。
// roots.splice(0) は配列を空にしつつ、取り出した要素を返す。
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

// 【補足】一時ディレクトリを作り、セッション ID → 台帳パスの対応と、本物の SessionService の代わりに
// getPromptLedgerPath だけを持つ最小のスタブを返す（scanRestartRecoveries が使うのはこのメソッドのみ）。
function makeScanRoot(): {
  ledgerPath(sessionId: string): string;
  sessionService: { getPromptLedgerPath(sessionId: string): string };
} {
  const root = mkdtempSync(path.join(tmpdir(), 'restart-recovery-scan-'));
  roots.push(root);
  const ledgerPath = (sessionId: string) =>
    path.join(root, `${sessionId}.ledger.jsonl`);
  return {
    ledgerPath,
    sessionService: { getPromptLedgerPath: ledgerPath },
  };
}

// 【補足】指定したレコード列を本番と同じ追記関数で台帳ファイルに書き、そのパスを返す。
// inFlight() は受付レコード、terminal() は終了レコード（completed / cancelled / error / interrupted と任意の code）を作る。
function writeLedger(
  root: ReturnType<typeof makeScanRoot>,
  sessionId: string,
  records: readonly PromptLedgerRecord[],
): string {
  const ledgerPath = root.ledgerPath(sessionId);
  for (const record of records) {
    appendPromptLedgerRecord(ledgerPath, record);
  }
  return ledgerPath;
}

function inFlight(promptId: string, at: number): PromptLedgerRecord {
  return { v: 1, promptId, state: 'in_flight', at };
}

function terminal(
  promptId: string,
  at: number,
  outcome: 'completed' | 'cancelled' | 'error' | 'interrupted',
  code?: string,
): PromptLedgerRecord {
  return {
    v: 1,
    promptId,
    terminal: outcome,
    ...(code === undefined ? {} : { code }),
    at,
  };
}

describe('scanRestartRecoveries', () => {
  // 【補足】受付レコードだけで終了レコードがない＝処理中にデーモンが落ちた。interruption: 'in_flight' として列挙され、
  // lastActivityAt はレコード時刻の ISO 文字列になる。
  it('lists a crash with no terminal as in_flight', () => {
    const root = makeScanRoot();
    writeLedger(root, 'crashed', [inFlight('p1', NOW)]);

    expect(
      scanRestartRecoveries({
        sessionService: root.sessionService,
        sessionIds: ['crashed'],
        sinceMs: WINDOW_START,
      }),
    ).toEqual({
      items: [
        {
          sessionId: 'crashed',
          lastActivityAt: new Date(NOW).toISOString(),
          interruption: 'in_flight',
        },
      ],
      truncated: false,
    });
  });

  // 【補足】台帳上は in_flight でも、isSessionLiveActive が true（今まさに実行中）なら中断ではないので除外する。
  it('omits a session whose live prompt is still running', () => {
    const root = makeScanRoot();
    writeLedger(root, 'running', [inFlight('p1', NOW)]);

    expect(
      scanRestartRecoveries({
        sessionService: root.sessionService,
        sessionIds: ['running'],
        sinceMs: WINDOW_START,
        isSessionLiveActive: (sessionId) => sessionId === 'running',
      }).items,
    ).toEqual([]);
  });

  // 【補足】terminal: 'interrupted' で終わったセッションは、code があればそれを、なければ 'interrupted' を
  // interruption として返す。`as const` によりタプルの要素型がリテラル型として推論される。
  it.each([
    ['daemon_shutdown', 'daemon_shutdown'],
    ['daemon_lost', 'daemon_lost'],
    [undefined, 'interrupted'],
  ] as const)(
    'lists an interrupted terminal with code %s',
    (code, expected) => {
      const root = makeScanRoot();
      writeLedger(root, 's1', [
        inFlight('p1', NOW - 1000),
        terminal('p1', NOW, 'interrupted', code),
      ]);

      expect(
        scanRestartRecoveries({
          sessionService: root.sessionService,
          sessionIds: ['s1'],
          sinceMs: WINDOW_START,
        }).items,
      ).toEqual([
        {
          sessionId: 's1',
          lastActivityAt: new Date(NOW).toISOString(),
          interruption: expected,
        },
      ]);
    },
  );

  // 【補足】最新のプロンプトが完了・キャンセル・（code なしの）エラーで決着していれば、再開候補にしない。
  it.each(['completed', 'cancelled', 'error'] as const)(
    'skips a session whose newest prompt ended %s',
    (outcome) => {
      const root = makeScanRoot();
      writeLedger(root, 'settled', [
        inFlight('p1', NOW - 1000),
        terminal('p1', NOW, outcome),
      ]);

      expect(
        scanRestartRecoveries({
          sessionService: root.sessionService,
          sessionIds: ['settled'],
          sinceMs: WINDOW_START,
        }).items,
      ).toEqual([]);
    },
  );

  // 【補足】1500 件のレコードで台帳が読み取り上限（末尾 64 KiB）を超えても、末尾にある最新レコード
  // （p1499、時刻 NOW - 1）を正しく読み取り、in_flight として列挙できることを確認する。
  it('parses an oversized ledger whose newest record is in the tail', () => {
    const root = makeScanRoot();
    const records = Array.from({ length: 1500 }, (_, index) =>
      inFlight(`p${index}`, NOW - (1500 - index)),
    );
    writeLedger(root, 'long-ledger', records);

    expect(
      scanRestartRecoveries({
        sessionService: root.sessionService,
        sessionIds: ['long-ledger'],
        sinceMs: WINDOW_START,
      }).items,
    ).toEqual([
      {
        sessionId: 'long-ledger',
        lastActivityAt: new Date(NOW - 1).toISOString(),
        interruption: 'in_flight',
      },
    ]);
  });

  // 【補足】先頭に古い in_flight があっても、その後に 2000 件の完了レコードが続いて末尾 64 KiB の外に押し出されていれば、
  // 読まれないので中断扱いにしない（読み取り範囲を有界にする設計上の割り切りを固定する）。
  it('does not claim a stale in-flight record older than the bounded tail', () => {
    const root = makeScanRoot();
    const records: PromptLedgerRecord[] = [
      inFlight('stale', WINDOW_START - 60_000),
    ];
    for (let index = 0; index < 2000; index += 1) {
      records.push(terminal(`p${index}`, NOW - index, 'completed'));
    }
    writeLedger(root, 'stale-beyond-tail', records);

    expect(
      scanRestartRecoveries({
        sessionService: root.sessionService,
        sessionIds: ['stale-beyond-tail'],
        sinceMs: WINDOW_START,
      }).items,
    ).toEqual([]);
  });

  // 【補足】terminal: 'error' でも、code がデーモンのライフサイクル起因（daemon_shutdown / channel_closed など）なら
  // 中断として列挙し、そのコードを interruption として返す。
  it.each(['daemon_shutdown', 'channel_closed'] as const)(
    'lists a terminal error caused by %s',
    (code) => {
      const root = makeScanRoot();
      writeLedger(root, 'lifecycle-error', [
        inFlight('p1', NOW - 1000),
        terminal('p1', NOW, 'error', code),
      ]);

      expect(
        scanRestartRecoveries({
          sessionService: root.sessionService,
          sessionIds: ['lifecycle-error'],
          sinceMs: WINDOW_START,
        }).items,
      ).toEqual([
        {
          sessionId: 'lifecycle-error',
          lastActivityAt: new Date(NOW).toISOString(),
          interruption: code,
        },
      ]);
    },
  );

  // 【補足】p1・p2 を受付後、p1 だけが完了した状態（p2 はキューで待機中のままデーモンが停止）。
  // 最新レコードは p1 の完了だが、p2 が in_flight のままなので中断（in_flight）として列挙する。
  // lastActivityAt は全レコード中の最新時刻（p1 完了時刻）になる。
  it('keeps a queued prompt when an older prompt completes later', () => {
    const root = makeScanRoot();
    writeLedger(root, 'queued-behind-completion', [
      inFlight('p1', NOW - 3000),
      inFlight('p2', NOW - 2000),
      terminal('p1', NOW - 1000, 'completed'),
    ]);

    expect(
      scanRestartRecoveries({
        sessionService: root.sessionService,
        sessionIds: ['queued-behind-completion'],
        sinceMs: WINDOW_START,
      }).items,
    ).toEqual([
      {
        sessionId: 'queued-behind-completion',
        lastActivityAt: new Date(NOW - 1000).toISOString(),
        interruption: 'in_flight',
      },
    ]);
  });

  // 【補足】期間（window）判定は「いずれかのプロンプトの最新レコード時刻」で行う。p1 の in_flight は期間外（2 時間前）でも、
  // p2 の終了レコードが期間内なのでセッションは対象となり、in_flight の p1 が残っているため interruption は 'in_flight'。
  it('uses the newest record for the window even when an older prompt is in flight', () => {
    const root = makeScanRoot();
    writeLedger(root, 'old-flight-newer-terminal', [
      inFlight('p1', NOW - 2 * 60 * 60 * 1000),
      terminal('p2', NOW - 1000, 'interrupted', 'daemon_lost'),
    ]);

    expect(
      scanRestartRecoveries({
        sessionService: root.sessionService,
        sessionIds: ['old-flight-newer-terminal'],
        sinceMs: WINDOW_START,
      }).items,
    ).toEqual([
      {
        sessionId: 'old-flight-newer-terminal',
        lastActivityAt: new Date(NOW - 1000).toISOString(),
        interruption: 'in_flight',
      },
    ]);
  });

  // 【補足】ライフサイクルと無関係なエラーコード（例: upstream_error＝モデル側の失敗）は決着済みとして除外する。
  it('skips an unrelated terminal error with a code', () => {
    const root = makeScanRoot();
    writeLedger(root, 'model-error', [
      inFlight('p1', NOW - 1000),
      terminal('p1', NOW, 'error', 'upstream_error'),
    ]);

    expect(
      scanRestartRecoveries({
        sessionService: root.sessionService,
        sessionIds: ['model-error'],
        sinceMs: WINDOW_START,
      }).items,
    ).toEqual([]);
  });

  // 【補足】過去に中断された p1 があっても、その後の p2 が正常完了していれば、ユーザーは既に作業を進めているので除外する。
  // 次のテストはその逆（古いものが正常、最新が中断）で、列挙されることを確認する。
  it('uses the newest prompt, not an older interrupted one', () => {
    const root = makeScanRoot();
    writeLedger(root, 'moved-on', [
      inFlight('p1', NOW - 3000),
      terminal('p1', NOW - 2000, 'interrupted', 'daemon_lost'),
      inFlight('p2', NOW - 1000),
      terminal('p2', NOW, 'completed'),
    ]);

    expect(
      scanRestartRecoveries({
        sessionService: root.sessionService,
        sessionIds: ['moved-on'],
        sinceMs: WINDOW_START,
      }).items,
    ).toEqual([]);
  });

  it('lists a session whose newest prompt is interrupted after an older clean one', () => {
    const root = makeScanRoot();
    writeLedger(root, 'latest-interrupted', [
      inFlight('p1', NOW - 3000),
      terminal('p1', NOW - 2000, 'completed'),
      inFlight('p2', NOW - 1000),
      terminal('p2', NOW, 'interrupted', 'daemon_shutdown'),
    ]);

    expect(
      scanRestartRecoveries({
        sessionService: root.sessionService,
        sessionIds: ['latest-interrupted'],
        sinceMs: WINDOW_START,
      }).items,
    ).toEqual([
      {
        sessionId: 'latest-interrupted',
        lastActivityAt: new Date(NOW).toISOString(),
        interruption: 'daemon_shutdown',
      },
    ]);
  });

  // 【補足】台帳ファイルが存在しない（一度もプロンプトを送っていない）セッションは、推測せずスキップする。
  it('skips a missing ledger', () => {
    const root = makeScanRoot();
    expect(
      scanRestartRecoveries({
        sessionService: root.sessionService,
        sessionIds: ['never-written'],
        sinceMs: WINDOW_START,
      }).items,
    ).toEqual([]);
  });

  // 【補足】書き込み途中でプロセスが落ちると、最終行が途中で切れた JSON（torn tail）になりうる。
  // 唯一の行が壊れている場合は証拠なし（missing）としてスキップする。
  it('skips a ledger whose only record is a torn tail', () => {
    const root = makeScanRoot();
    const ledgerPath = root.ledgerPath('torn');
    writeLedger(root, 'torn', []);
    appendFileSync(ledgerPath, '{"v":1,"promptId":"p1","state":"in_fl', 'utf8');

    expect(
      scanRestartRecoveries({
        sessionService: root.sessionService,
        sessionIds: ['torn'],
        sinceMs: WINDOW_START,
      }).items,
    ).toEqual([]);
  });

  // 【補足】壊れた末尾行があっても、それより前の正しいレコード（p1 の in_flight）は有効に使われることを確認する。
  it('keeps an earlier valid record when a later tail is torn', () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'torn-after-flight', [
      inFlight('p1', NOW),
    ]);
    appendFileSync(ledgerPath, '{"v":1,"promptId":"p2', 'utf8');

    expect(
      scanRestartRecoveries({
        sessionService: root.sessionService,
        sessionIds: ['torn-after-flight'],
        sinceMs: WINDOW_START,
      }).items,
    ).toEqual([
      {
        sessionId: 'torn-after-flight',
        lastActivityAt: new Date(NOW).toISOString(),
        interruption: 'in_flight',
      },
    ]);
  });

  // 【補足】at が Date の表現範囲（±8.64e15 ms）を超える値だと toISOString() が例外を投げるため、
  // そのレコードは無視され、結果としてセッションも列挙されないことを確認する。
  it('skips a record whose timestamp cannot become an ISO string', () => {
    const root = makeScanRoot();
    writeLedger(root, 'out-of-range', [inFlight('p1', Number.MAX_VALUE)]);

    expect(
      scanRestartRecoveries({
        sessionService: root.sessionService,
        sessionIds: ['out-of-range'],
        sinceMs: WINDOW_START,
      }).items,
    ).toEqual([]);
  });

  // 【補足】次の 2 テストは終了コードの安全化。台帳由来の code は API 応答として外部に返るため、
  // 安全な形式（英小文字始まり・最大 64 文字・英数字/_/-）に合わない値（65 文字、改行を含む等）は
  // そのまま出さず、汎用の 'interrupted' に置き換える。
  it('falls back to `interrupted` for an oversized terminal code', () => {
    const root = makeScanRoot();
    writeLedger(root, 'long-code', [
      inFlight('p1', NOW - 1000),
      terminal('p1', NOW, 'interrupted', 'x'.repeat(65)),
    ]);

    expect(
      scanRestartRecoveries({
        sessionService: root.sessionService,
        sessionIds: ['long-code'],
        sinceMs: WINDOW_START,
      }).items,
    ).toEqual([
      {
        sessionId: 'long-code',
        lastActivityAt: new Date(NOW).toISOString(),
        interruption: 'interrupted',
      },
    ]);
  });

  it('falls back to `interrupted` for a code with control characters', () => {
    const root = makeScanRoot();
    writeLedger(root, 'bad-code', [
      inFlight('p1', NOW - 1000),
      terminal('p1', NOW, 'interrupted', 'bad\ncode'),
    ]);

    expect(
      scanRestartRecoveries({
        sessionService: root.sessionService,
        sessionIds: ['bad-code'],
        sinceMs: WINDOW_START,
      }).items,
    ).toEqual([
      {
        sessionId: 'bad-code',
        lastActivityAt: new Date(NOW).toISOString(),
        interruption: 'interrupted',
      },
    ]);
  });

  // 【補足】最新レコードが期間の開始（sinceMs）より 1 ms でも古ければ対象外。
  it('drops an entry older than the window', () => {
    const root = makeScanRoot();
    writeLedger(root, 'old', [inFlight('p1', WINDOW_START - 1)]);

    expect(
      scanRestartRecoveries({
        sessionService: root.sessionService,
        sessionIds: ['old'],
        sinceMs: WINDOW_START,
      }).items,
    ).toEqual([]);
  });

  // 【補足】台帳は追記専用なので、ファイルの更新時刻（mtime）が期間より古ければ中身を読まずに除外できる（高速化）。
  // utimesSync で mtime を過去に書き換え、中身は期間内の in_flight でも除外されることを確認する。
  it('drops a ledger whose mtime is older than the window without reading it', () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'stale', [inFlight('p1', NOW)]);
    const old = new Date(WINDOW_START - 60_000);
    utimesSync(ledgerPath, old, old);

    expect(
      scanRestartRecoveries({
        sessionService: root.sessionService,
        sessionIds: ['stale'],
        sinceMs: WINDOW_START,
      }).items,
    ).toEqual([]);
  });

  // 【補足】入力のセッション ID の順序に関係なく、lastActivityAt の新しい順に並ぶことを確認する。
  it('sorts newest first', () => {
    const root = makeScanRoot();
    writeLedger(root, 'older', [inFlight('p1', NOW - 2000)]);
    writeLedger(root, 'newer', [inFlight('p1', NOW)]);
    writeLedger(root, 'middle', [inFlight('p1', NOW - 1000)]);

    expect(
      scanRestartRecoveries({
        sessionService: root.sessionService,
        sessionIds: ['older', 'newer', 'middle'],
        sinceMs: WINDOW_START,
      }).items.map((item) => item.sessionId),
    ).toEqual(['newer', 'middle', 'older']);
  });

  // 【補足】上限（MAX_RESTART_RECOVERY_ITEMS = 200）を 1 件超えると、新しい順の先頭 200 件だけを返して truncated: true。
  // ちょうど上限件数なら truncated: false（境界値の確認）。index が小さいほど新しいので s0 が先頭になる。
  it('truncates beyond the per-workspace cap', () => {
    const root = makeScanRoot();
    const sessionIds = Array.from(
      { length: MAX_RESTART_RECOVERY_ITEMS + 1 },
      (_, index) => `s${index}`,
    );
    for (const [index, sessionId] of sessionIds.entries()) {
      writeLedger(root, sessionId, [inFlight('p1', NOW - index * 1000)]);
    }

    const result = scanRestartRecoveries({
      sessionService: root.sessionService,
      sessionIds,
      sinceMs: WINDOW_START,
    });
    expect(result.truncated).toBe(true);
    expect(result.items).toHaveLength(MAX_RESTART_RECOVERY_ITEMS);
    expect(result.items[0]?.sessionId).toBe('s0');
    expect(result.items.at(-1)?.sessionId).toBe(
      `s${MAX_RESTART_RECOVERY_ITEMS - 1}`,
    );

    const exact = scanRestartRecoveries({
      sessionService: root.sessionService,
      sessionIds: sessionIds.slice(0, MAX_RESTART_RECOVERY_ITEMS),
      sinceMs: WINDOW_START,
    });
    expect(exact.truncated).toBe(false);
    expect(exact.items).toHaveLength(MAX_RESTART_RECOVERY_ITEMS);
  });
});
