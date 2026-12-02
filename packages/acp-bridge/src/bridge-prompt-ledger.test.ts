/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ブリッジがプロンプト台帳（prompt ledger。packages/acp-bridge/src/prompt-ledger.ts）へ
// 書き込むレコードを検証する。台帳はセッションごとの追記専用 JSONL で、プロンプト受け付け時に `in_flight`、
// 終了時に終了（terminal）レコード（completed / cancelled / error）を 1 件ずつ書く。デーモン再起動後の
// コールドロードで「このプロンプトはどう終わったか」を答えるために serve 層
// （packages/cli/src/serve/prompt-terminal-ledger.ts）が読む。
// ブリッジ側の書き込みは session-control-plane.ts の appendPromptLedgerBestEffort（ベストエフォート）で、
// 本番では packages/cli/src/serve/run-qwen-serve.ts が createPromptLedgerSink() の結果を promptLedger に渡す。
// ここではシンク（PromptLedgerSink）をメモリ上の配列に記録する偽物に差し替えて、書かれた内容を検査する。
import { describe, expect, it } from 'vitest';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';
import type { PromptLedgerSink } from './bridgeOptions.js';
import type { PromptLedgerRecord } from './prompt-ledger.js';

// 【補足】appendSync で受け取ったレコードを配列に貯めるだけのテスト用シンクを作る。
// 戻り値の型注釈 `{ records: ...; sink: ... }` は無名のオブジェクト型（Java なら小さな DTO クラスに相当）。
function recordingLedger(): {
  records: PromptLedgerRecord[];
  sink: PromptLedgerSink;
} {
  const records: PromptLedgerRecord[] = [];
  return {
    records,
    sink: {
      appendSync: (_sessionId, record) => {
        records.push(record);
      },
    },
  };
}

// 【補足】終了レコード（`terminal` プロパティを持つもの）だけを取り出す。
// `(record): record is Extract<...>` は型ガード（type predicate）で、filter 後の配列要素の型を
// ユニオン型 PromptLedgerRecord のうち terminal を持つ型に絞り込む。`'terminal' in record` は
// プロパティの有無で判定する JavaScript の in 演算子。
function terminalRecords(records: readonly PromptLedgerRecord[]) {
  return records.filter(
    (record): record is Extract<PromptLedgerRecord, { terminal: string }> =>
      'terminal' in record,
  );
}

describe('bridge prompt terminal ledger writes', () => {
  // 【補足】正常系: sendPrompt() を呼んだ直後（await する前）に in_flight レコードが既に書かれていること、
  // つまり受け付けが同期的な先行書き込み（write-ahead）であること。完了後に completed 終了レコード
  // （stopReason 付き）が 1 件だけ書かれることを確認する。`expect.any(Number)` は値を問わず数値であればよいという照合子。
  it('appends in_flight at admission and completed at settle', async () => {
    const handle = makeChannel();
    const ledger = recordingLedger();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      promptLedger: ledger.sink,
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const running = bridge.sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'hello' }],
        },
        undefined,
        { promptId: 'p-ledger-1' },
      );
      const inFlight = ledger.records.filter(
        (record) => !('terminal' in record),
      );
      expect(inFlight).toHaveLength(1);
      expect(inFlight[0]?.promptId).toBe('p-ledger-1');

      const result = await running;
      expect(result.stopReason).toBe('end_turn');
      expect(terminalRecords(ledger.records)).toEqual([
        {
          v: 1,
          promptId: 'p-ledger-1',
          terminal: 'completed',
          stopReason: 'end_turn',
          at: expect.any(Number),
        },
      ]);
    } finally {
      await bridge.shutdown();
    }
  });

  // 【補足】シンクが transcriptTailUuid() を実装していれば、その戻り値（受け付け時点のトランスクリプト末尾の UUID）が
  // in_flight レコードの tailUuid に刻まれることを確認する。コールドロード時の照合で「どこまで処理されたか」の目印になる。
  it('stamps the dispatch marker from the sink into the in_flight record', async () => {
    const handle = makeChannel();
    const records: PromptLedgerRecord[] = [];
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      promptLedger: {
        appendSync: (_sessionId, record) => {
          records.push(record);
        },
        transcriptTailUuid: () => 'tail-at-admission',
      },
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'hello' }],
        },
        undefined,
        { promptId: 'p-marker' },
      );
      expect(records).toContainEqual({
        v: 1,
        promptId: 'p-marker',
        state: 'in_flight',
        tailUuid: 'tail-at-admission',
        at: expect.any(Number),
      });
    } finally {
      await bridge.shutdown();
    }
  });

  // 【補足】transcriptTailUuid() が例外を投げても、プロンプトの受け付け・実行は止まらず、
  // tailUuid なしの in_flight レコードになることを確認する（目印はベストエフォート）。
  it('keeps admitting when the dispatch marker lookup fails', async () => {
    const handle = makeChannel();
    const records: PromptLedgerRecord[] = [];
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      promptLedger: {
        appendSync: (_sessionId, record) => {
          records.push(record);
        },
        transcriptTailUuid: () => {
          throw new Error('transcript unreadable');
        },
      },
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const result = await bridge.sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'hello' }],
        },
        undefined,
        { promptId: 'p-no-marker' },
      );
      expect(result.stopReason).toBe('end_turn');
      expect(records).toContainEqual({
        v: 1,
        promptId: 'p-no-marker',
        state: 'in_flight',
        at: expect.any(Number),
      });
    } finally {
      await bridge.shutdown();
    }
  });

  // 【補足】永遠に終わらない prompt（`new Promise(() => {})`）を実行中に shutdown したとき、
  // 未決着のプロンプトが error / code='daemon_shutdown' の終了レコードとしてフラッシュされることを確認する。
  // `void running.catch(...)` は、拒否（reject）された Promise を未処理のまま放置して
  // unhandled rejection 警告が出ないよう、あらかじめハンドラーを付けておくイディオム。
  it('persists the daemon_shutdown error terminal when shutdown flushes a pending prompt', async () => {
    const handle = makeChannel({
      promptImpl: () => new Promise(() => {}),
    });
    const ledger = recordingLedger();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      promptLedger: ledger.sink,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const running = bridge.sendPrompt(
      session.sessionId,
      {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'long work' }],
      },
      undefined,
      { promptId: 'p-ledger-2' },
    );
    void running.catch(() => undefined);
    await bridge.shutdown();
    await running.catch(() => undefined);
    expect(terminalRecords(ledger.records)).toEqual([
      {
        v: 1,
        promptId: 'p-ledger-2',
        terminal: 'error',
        code: 'daemon_shutdown',
        at: expect.any(Number),
      },
    ]);
  });

  // 【補足】1 つ目が実行中のため 2 つ目がキューで待機している状態でも、両方の in_flight が受け付け順に
  // 記録されること、shutdown で両方とも daemon_shutdown の終了レコードになることを確認する。
  // キュー待ちのプロンプトが台帳から漏れると、再起動後にその結果が「不明」になってしまう。
  it('records in_flight for queued admissions and flushes both on shutdown', async () => {
    const handle = makeChannel({
      promptImpl: () => new Promise(() => {}),
    });
    const ledger = recordingLedger();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      promptLedger: ledger.sink,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const first = bridge.sendPrompt(
      session.sessionId,
      {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'never resolves' }],
      },
      undefined,
      { promptId: 'p-queued-a' },
    );
    void first.catch(() => undefined);
    const second = bridge.sendPrompt(
      session.sessionId,
      {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'queued behind' }],
      },
      undefined,
      { promptId: 'p-queued-b' },
    );
    void second.catch(() => undefined);

    // Admission is synchronous (write-ahead): both in_flight records are
    // on the ledger before either prompt settles — the queued one included.
    // 日本語訳: 受け付けは同期的（先行書き込み: write-ahead）なので、どちらのプロンプトも決着する前に、
    // キュー待ちのものも含めて 2 件の in_flight レコードが台帳に載っている。
    const inFlight = ledger.records.filter((record) => !('terminal' in record));
    expect(inFlight).toHaveLength(2);
    expect(inFlight.map((record) => record.promptId)).toEqual([
      'p-queued-a',
      'p-queued-b',
    ]);

    await bridge.shutdown();
    await first.catch(() => undefined);
    await second.catch(() => undefined);

    const terminals = terminalRecords(ledger.records);
    expect(terminals.map((record) => record.promptId).sort()).toEqual([
      'p-queued-a',
      'p-queued-b',
    ]);
    for (const terminal of terminals) {
      expect(terminal.terminal).toBe('error');
      expect(terminal.code).toBe('daemon_shutdown');
    }
  });

  // 【補足】エージェントが stopReason 'cancelled' を返したとき、終了レコードが terminal='cancelled'
  // （stopReason フィールド無し）に対応付けられることを確認する。
  it('maps a cancelled stopReason to a cancelled terminal record', async () => {
    const handle = makeChannel({
      promptImpl: () => ({ stopReason: 'cancelled' }),
    });
    const ledger = recordingLedger();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      promptLedger: ledger.sink,
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'stop early' }],
        },
        undefined,
        { promptId: 'p-ledger-3' },
      );
      expect(terminalRecords(ledger.records)).toEqual([
        {
          v: 1,
          promptId: 'p-ledger-3',
          terminal: 'cancelled',
          at: expect.any(Number),
        },
      ]);
    } finally {
      await bridge.shutdown();
    }
  });

  // 【補足】シンクの appendSync が例外（例: ディスク満杯）を投げても、プロンプト実行は正常に完了することを確認する。
  // 台帳は補助的な記録なので、その失敗で本来の処理を壊してはならない。
  it('keeps prompt execution working when the ledger sink throws', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      promptLedger: {
        appendSync: () => {
          throw new Error('disk full');
        },
      },
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const result = await bridge.sendPrompt(session.sessionId, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'hello' }],
      });
      expect(result.stopReason).toBe('end_turn');
    } finally {
      await bridge.shutdown();
    }
  });

  // 【補足】promptLedger を設定しない構成（台帳機能なし）でも問題なく動くことを確認する。
  it('writes nothing when no ledger sink is configured', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.sendPrompt(session.sessionId, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'hello' }],
      });
      // No assertion target beyond "does not throw"; the interesting
      // guarantee is that omitting the sink is valid, exercised by every
      // other bridge test that never configures one.
      // 日本語訳: 「例外を投げない」以上の検証対象は無い。重要な保証はシンクの省略が正当であることで、
      // これはシンクを一切設定しない他のすべてのブリッジテストでも実際に確かめられている。
      expect(bridge.sessionCount).toBe(1);
    } finally {
      await bridge.shutdown();
    }
  });
});
