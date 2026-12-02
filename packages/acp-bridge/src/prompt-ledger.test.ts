/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  appendPromptLedgerRecord,
  danglingInFlightPromptIds,
  isPromptLedgerTerminalRecord,
  readPromptLedgerRecords,
  recentPromptTerminalRecords,
  type PromptLedgerRecord,
} from './prompt-ledger.js';

// 【補足】このファイルの役割: packages/acp-bridge/src/prompt-ledger.ts（プロンプト台帳＝
// セッションごとのプロンプト終了結果を記録する追記専用 JSONL ファイル）の単体テスト。
// 実ファイルシステム（OS の一時ディレクトリ）に書き込んで、次を検証する:
// - 追記と読み込みの往復（round-trip）、親ディレクトリ作成、0o600 パーミッション
// - クラッシュで途中まで書かれた行（torn tail）や不正行を読み飛ばし、次の追記で「封じる（seal）」こと
// - tailBytes による末尾ウィンドウ読み込み（長いセッションで全体を読まないための最適化）
// - danglingInFlightPromptIds / recentPromptTerminalRecords の集計ロジック
// 本番では packages/cli/src/serve/prompt-terminal-ledger.ts（読み込み・照合）と、
// その createPromptLedgerSink() 経由のブリッジ（書き込み）がこれらを使う。

// 【補足】テスト全体で共有する一時ディレクトリ。mkdtempSync はランダムな接尾辞付きの
// ディレクトリを同期的に作る。afterAll で再帰削除して後片付けする。
const tmpRoot = mkdtempSync(path.join(tmpdir(), 'prompt-ledger-test-'));
afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

// 【補足】テストケースごとに別ファイルを使うためのパス生成ヘルパー（ケース間の干渉を防ぐ）。
function ledgerPath(name: string): string {
  return path.join(tmpRoot, `${name}.ledger.jsonl`);
}

// 【補足】書き込み（append）と読み込み（read）を組み合わせ、ディスク上の形式と
// 壊れたデータへの耐性を検証するグループ。
describe('appendPromptLedgerRecord + readPromptLedgerRecords', () => {
  // 【補足】in_flight レコードの任意フィールド tailUuid（ディスパッチ時点のトランスクリプト末尾を
  // 指す目印と推測）が往復で保持されること、型が不正（数値）なら tailUuid だけが捨てられ、
  // レコード自体は残ることを検証する。
  it('round-trips the in_flight dispatch marker, dropping invalid ones', () => {
    const filePath = ledgerPath('marker');
    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p1',
      state: 'in_flight',
      tailUuid: 'rec-tail',
      at: 1,
    });
    // A non-string marker on disk must be dropped, not fatal.
    // ディスク上の文字列でない目印（marker）は、致命的エラーにせず捨てなければならない。
    // 【補足】{ flag: 'a' } は追記モード（append）。appendFileSync と同じ効果で直接不正行を書き足す。
    writeFileSync(
      filePath,
      `${JSON.stringify({ v: 1, promptId: 'p2', state: 'in_flight', tailUuid: 42, at: 2 })}\n`,
      { flag: 'a' },
    );
    expect(readPromptLedgerRecords(filePath)).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', tailUuid: 'rec-tail', at: 1 },
      { v: 1, promptId: 'p2', state: 'in_flight', at: 2 },
    ]);
  });

  // 【補足】in_flight（実行中）と terminal（completed / error などの終了）レコードが
  // 書いた順のまま、フィールドも欠けずに読み戻せることを確認する基本ケース。
  it('round-trips in_flight and terminal records in order', () => {
    const filePath = ledgerPath('roundtrip');
    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p1',
      state: 'in_flight',
      at: 1,
    });
    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p1',
      terminal: 'completed',
      stopReason: 'end_turn',
      at: 2,
    });
    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p2',
      terminal: 'error',
      code: 'daemon_shutdown',
      at: 3,
    });
    expect(readPromptLedgerRecords(filePath)).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1 },
      {
        v: 1,
        promptId: 'p1',
        terminal: 'completed',
        stopReason: 'end_turn',
        at: 2,
      },
      {
        v: 1,
        promptId: 'p2',
        terminal: 'error',
        code: 'daemon_shutdown',
        at: 3,
      },
    ]);
  });

  // 【補足】初回追記時に存在しない親ディレクトリを再帰的に作成すること
  // （mkdirSync({ recursive: true })）を検証する。無いと新規セッションで ENOENT になる。
  it('creates the parent directory on first append', () => {
    const filePath = path.join(
      tmpRoot,
      'nested',
      'dir',
      'created',
      'session.ledger.jsonl',
    );
    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p1',
      state: 'in_flight',
      at: 1,
    });
    expect(readPromptLedgerRecords(filePath)).toHaveLength(1);
  });

  it('creates the ledger owner-only, not umask-default', () => {
    if (process.platform === 'win32') return; // POSIX mode bits only. （POSIX のモードビットにのみ該当する）
    // The ledger holds per-prompt activity metadata and must follow the
    // transcript's 0o600 convention at creation instead of inheriting the
    // umask default (typically 0o644 on shared hosts).
    //
    // 日本語
    // 台帳はプロンプトごとの活動メタデータを保持するため、作成時に umask の既定値
    // （共有ホストでは通常 0o644＝他ユーザーも読める）を引き継ぐのではなく、
    // トランスクリプトと同じ 0o600（所有者のみ読み書き可）の慣例に従わなければならない。
    // 【補足】mode & 0o777 でファイル種別ビットを落とし、パーミッション部分だけを比較している。
    const filePath = path.join(tmpRoot, 'perm', 'session.ledger.jsonl');
    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p1',
      state: 'in_flight',
      at: 1,
    });
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
  });

  // 【補足】ファイルが無い（ENOENT）場合は例外ではなく空配列を返すこと。
  // まだ一度もプロンプトが無いセッションをロードしたときの挙動。
  it('treats a missing file as an empty ledger', () => {
    expect(readPromptLedgerRecords(ledgerPath('missing'))).toEqual([]);
  });

  // 【補足】様々な壊れ方の行（途中で切れた JSON、JSON でない文字列、未知のバージョン、
  // 未知の終了状態、promptId が数値）をすべて読み飛ばし、有効な p1・p2 だけを返すことを検証する。
  // 台帳は「参考証拠」なので、1 行の破損で全体が読めなくなってはならない。
  it('drops a torn tail and malformed lines, keeps valid ones', () => {
    const filePath = ledgerPath('torn-tail');
    writeFileSync(
      filePath,
      [
        JSON.stringify({ v: 1, promptId: 'p1', state: 'in_flight', at: 1 }),
        '{"v":1,"promptId":"p2","state":"in_fli', // torn mid-append （追記の途中で切れた行）
        JSON.stringify({
          v: 1,
          promptId: 'p2',
          terminal: 'completed',
          at: 2,
        }),
        'not json at all',
        JSON.stringify({ v: 2, promptId: 'p3', at: 3 }), // unknown version （未知のバージョン）
        JSON.stringify({
          v: 1,
          promptId: 'p4',
          terminal: 'bogus',
          at: 4,
        }), // unknown terminal state （未知の終了状態）
        JSON.stringify({ v: 1, promptId: 42, state: 'in_flight', at: 5 }), // bad id （不正な ID）
        '',
      ].join('\n'),
      'utf8',
    );
    const records = readPromptLedgerRecords(filePath);
    expect(records.map((record) => record.promptId)).toEqual(['p1', 'p2']);
  });

  // 【補足】末尾が改行で終わっていない（追記中にクラッシュした）ファイルに追記すると、
  // appendPromptLedgerRecord 内部の sealTornTailSync が先に改行を足して「封じる」ことを検証する。
  it('seals a torn tail so the next appended record survives', () => {
    const filePath = ledgerPath('torn-tail-seal');
    // Production crash shape: a complete record, then an append torn
    // mid-line (no trailing newline).
    // 本番でのクラッシュ時の形: 完全なレコードが 1 つあり、その後に行の途中で切れた追記が続く
    // （末尾に改行が無い）。
    writeFileSync(
      filePath,
      `${JSON.stringify({ v: 1, promptId: 'p1', state: 'in_flight', at: 1 })}\n{"v":1,"promptId":"p2","state":"in_fli`,
      'utf8',
    );

    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p2',
      terminal: 'completed',
      at: 2,
    });

    // Without the seal the new record would fuse with the torn fragment
    // into one unparseable line and BOTH would be lost; with it the torn
    // fragment stays droppable and p2's complete record survives.
    //
    // 日本語
    // 封じ（seal）が無いと、新しいレコードが破れた断片とくっついて 1 行のパース不能な行になり、
    // 両方とも失われる。封じがあれば破れた断片は捨てられるだけで、p2 の完全なレコードは残る。
    const records = readPromptLedgerRecords(filePath);
    expect(records).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1 },
      { v: 1, promptId: 'p2', terminal: 'completed', at: 2 },
    ]);
  });

  // 【補足】正常に改行で終わっているファイルには余計な改行を足さないこと（封じの過剰適用の防止）。
  it('does not add a seal when the tail is already newline-terminated', () => {
    const filePath = ledgerPath('torn-tail-clean');
    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p1',
      state: 'in_flight',
      at: 1,
    });

    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p2',
      terminal: 'completed',
      at: 2,
    });

    // No stray blank lines: exactly two records, in order. Assert the raw
    // layout too — the reader skips blank lines, so it cannot see a stray
    // seal newline; a regression that always appends one would keep every
    // read-based assertion green.
    //
    // 日本語
    // 余分な空行が無いこと: ちょうど 2 レコードが順番どおりにある。生のバイト配置も検証する —
    // 読み手は空行をスキップするので、余計な封じ用改行は読み込み結果からは見えない。
    // 常に改行を足してしまう退行（regression）があっても、読み込みベースのアサーションだけでは
    // すべて成功してしまうためである。
    // 【補足】期待サイズ = 各 JSON 文字列長 + 改行 1 バイト × 2（ASCII のみなので文字数＝バイト数）。
    expect(statSync(filePath).size).toBe(
      JSON.stringify({ v: 1, promptId: 'p1', state: 'in_flight', at: 1 })
        .length +
        1 +
        JSON.stringify({ v: 1, promptId: 'p2', terminal: 'completed', at: 2 })
          .length +
        1,
    );
    expect(readPromptLedgerRecords(filePath)).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1 },
      { v: 1, promptId: 'p2', terminal: 'completed', at: 2 },
    ]);
  });
});

// 【補足】tailBytes オプション（ファイル末尾の一定バイト数だけを読む最適化）の検証グループ。
// ウィンドウ先頭の行は途中で切れている可能性があるので常に捨てる、という契約を確認する。
describe('readPromptLedgerRecords tail window', () => {
  // 【補足】ファイルサイズ ≤ tailBytes のときは全体を読み、先頭行も捨てないこと。
  it('returns all records when the file fits inside the window', () => {
    const filePath = ledgerPath('tail-fits');
    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p1',
      state: 'in_flight',
      at: 1,
    });
    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p1',
      terminal: 'completed',
      at: 2,
    });

    expect(readPromptLedgerRecords(filePath, { tailBytes: 4096 })).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1 },
      { v: 1, promptId: 'p1', terminal: 'completed', at: 2 },
    ]);
  });

  // 【補足】同じ長さの 6 行（p0〜p5）を書き、「2 行分 + 10 バイト」のウィンドウで読む。
  // ウィンドウは p3 の行の途中から始まるため p3 は捨てられ、p4・p5 だけが返ることを検証する。
  it('reads only the trailing window and drops the torn first line', () => {
    const filePath = ledgerPath('tail-window');
    const lines: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      lines.push(
        `${JSON.stringify({
          v: 1,
          promptId: `p${i}`,
          state: 'in_flight',
          at: i,
        })}\n`,
      );
    }
    writeFileSync(filePath, lines.join(''), 'utf8');
    const lineLength = lines[0]?.length ?? 0;
    const fileSize = statSync(filePath).size;
    expect(fileSize).toBe(lineLength * 6);

    // The window starts 10 bytes into p3's line (torn) and must still yield
    // the two fully-contained trailing records.
    // ウィンドウは p3 の行の 10 バイト目から始まる（行が破れている）が、それでも完全に
    // 含まれる末尾 2 レコードは返さなければならない。
    const tailBytes = lineLength * 2 + 10;
    expect(readPromptLedgerRecords(filePath, { tailBytes })).toEqual([
      { v: 1, promptId: 'p4', state: 'in_flight', at: 4 },
      { v: 1, promptId: 'p5', state: 'in_flight', at: 5 },
    ]);
  });

  it('drops the first window line even when the window starts on a line boundary', () => {
    const filePath = ledgerPath('tail-window-aligned');
    const lines: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      lines.push(
        `${JSON.stringify({
          v: 1,
          promptId: `p${i}`,
          state: 'in_flight',
          at: i,
        })}\n`,
      );
    }
    writeFileSync(filePath, lines.join(''), 'utf8');
    const lineLength = lines[0]?.length ?? 0;

    // The window aligns exactly with p2's line start; p2 is dropped anyway
    // per the documented "always drop the first window line" contract.
    // ウィンドウはちょうど p2 の行頭に一致するが、文書化された「ウィンドウの最初の行は常に捨てる」
    // 契約に従い、p2 もやはり捨てられる。
    // 【補足】行境界かどうかを判定しない単純な実装であることを固定するテスト。呼び出し側は
    // 1 行分の余裕を持ったウィンドウサイズを指定する必要がある。
    expect(
      readPromptLedgerRecords(filePath, { tailBytes: lineLength * 2 }),
    ).toEqual([{ v: 1, promptId: 'p3', state: 'in_flight', at: 3 }]);
  });
});

// 【補足】danglingInFlightPromptIds: 「in_flight のまま終了レコードが無い」プロンプト ID の一覧を返す。
// デーモン再起動後に、終了を記録できずに中断されたプロンプトを見つけるために使われる
// （packages/cli/src/serve/prompt-terminal-ledger.ts の reconcileDanglingPromptTerminals() から呼ばれる）。
describe('danglingInFlightPromptIds', () => {
  // 【補足】p1 は completed で決着済みなので除外、p2・p3 は in_flight のままなので報告される。
  it('reports prompts whose latest record is still in_flight', () => {
    const records: PromptLedgerRecord[] = [
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1 },
      { v: 1, promptId: 'p2', state: 'in_flight', at: 2 },
      { v: 1, promptId: 'p1', terminal: 'completed', at: 3 },
      { v: 1, promptId: 'p3', state: 'in_flight', at: 4 },
    ];
    expect(danglingInFlightPromptIds(records)).toEqual(['p2', 'p3']);
  });

  // 【補足】出力順は at（時刻）ではなくファイル内の初出順であること、
  // error で決着したプロンプトも除外されることを検証する。
  it('keeps first-appearance order and drops settled prompts', () => {
    const records: PromptLedgerRecord[] = [
      { v: 1, promptId: 'later', state: 'in_flight', at: 2 },
      { v: 1, promptId: 'first', state: 'in_flight', at: 1 },
      { v: 1, promptId: 'later', terminal: 'error', code: 'x', at: 3 },
    ];
    expect(danglingInFlightPromptIds(records)).toEqual(['first']);
  });

  it('returns empty for an empty ledger', () => {
    expect(danglingInFlightPromptIds([])).toEqual([]);
  });
});

// 【補足】recentPromptTerminalRecords: 終了レコードだけを抽出し、末尾の最大 64 件
// （prompt-ledger.ts の PROMPT_TERMINALS_RESPONSE_LIMIT）に絞って返す。
// セッションのロード応答に直近の終了結果を載せるために使われる
// （packages/cli/src/serve/prompt-terminal-ledger.ts の readRecentPromptTerminals() から呼ばれる）。
describe('recentPromptTerminalRecords', () => {
  // 【補足】in_flight を除外し、ファイル順を保つこと。isPromptLedgerTerminalRecord は
  // 型ガード（戻り値型 `record is ...`）で、Java の instanceof 判定に近い役割を持つ。
  it('filters to terminals and keeps file order', () => {
    const records: PromptLedgerRecord[] = [
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1 },
      { v: 1, promptId: 'p1', terminal: 'completed', at: 2 },
      { v: 1, promptId: 'p2', state: 'in_flight', at: 3 },
      {
        v: 1,
        promptId: 'p2',
        terminal: 'interrupted',
        code: 'daemon_lost',
        at: 4,
      },
    ];
    const terminals = recentPromptTerminalRecords(records);
    expect(terminals.map((record) => record.promptId)).toEqual(['p1', 'p2']);
    expect(isPromptLedgerTerminalRecord(terminals[0])).toBe(true);
  });

  // 【補足】70 件の終了レコードから末尾 64 件（p6〜p69）だけが返ることを検証する。
  // 応答サイズの上限を守るため。
  it('returns only the trailing limit records', () => {
    const records: PromptLedgerRecord[] = [];
    for (let i = 0; i < 70; i += 1) {
      records.push({
        v: 1,
        promptId: `p${i}`,
        state: 'in_flight',
        at: i,
      });
      records.push({
        v: 1,
        promptId: `p${i}`,
        terminal: 'completed',
        at: i + 100,
      });
    }
    const terminals = recentPromptTerminalRecords(records);
    expect(terminals).toHaveLength(64);
    expect(terminals[0]?.promptId).toBe('p6');
    expect(terminals[63]?.promptId).toBe('p69');
  });
});
