/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import stringWidth from 'string-width';
import type { SessionRegistryRecord } from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: packages/cli/src/commands/sessions/ps.ts（`qwen sessions ps`）の単体テスト。
// `qwen sessions ps` は Unix の ps のセッション版で、次の 2 種類を一覧表示する:
//   - 稼働中セッションのレジストリ記録（core の listLiveSessions()。各 qwen プロセスが自分を登録したもの）
//   - Agent View が管理している（ownership: 'managed'）セッションの状態（listAgentViewSessionStates()）
// 主な検証内容:
// 1. 表形式の列位置・経過時間（AGE）表示・長い値の切り詰め（全角文字の表示幅も考慮）
// 2. --json の JSON Lines 出力。値は加工せず生のまま出すが、受信箱の認証トークン（ipcToken）だけは必ず除く
// 3. 他プロセスが書いたレジストリ記録に含まれる制御文字・双方向テキスト制御文字を、表では無害化する
// 4. Agent View の状態が読めなくても、レジストリ側の一覧は出し続ける（部分的な失敗でコマンド全体を止めない）
// core パッケージ全体をモックにしているのは、本物の一括エクスポート（barrel）を読み込むと遅くなるため。

// 【補足】モック用の関数。vi.mock のファクトリ内ではアロー関数で包んで呼び出し時に参照するので、
// vi.hoisted() を使わなくても初期化前参照にならない。

const listLiveSessions = vi.fn();
const listAgentViewSessionStates = vi.fn();
const ignoreBrokenPipe = vi.fn();

vi.mock('@qwen-code/qwen-code-core', () => ({
  listLiveSessions: (...args: unknown[]) => listLiveSessions(...args),
  // Stated rather than imported: this suite mocks the whole package to
  // stay a fast command test, and pulling the real barrel in for one pure
  // function would undo that. What the function *means* — an absent kind
  // is the interactive UI, an unknown one is shown as written — is pinned
  // where it lives, in the registry's own suite; here it only has to be
  // something to lay out in a column.
  // このテストは高速に実行できるようパッケージ全体を差し替えている。
  // 純粋関数1つのために実際の一括エクスポートを読み込むのを避け、必要な振る舞いをここに記す。
  // 種類を省略したら対話 UI、未知の種類なら元の表記のままという意味は、レジストリ自身のテストで確認する。
  // ここでは表の列に配置できる値が用意できればよい。
  describeSessionKind: (kind: string | undefined) =>
    kind === undefined || kind.length === 0 ? 'tui' : kind,
}));

vi.mock('../../agent-view/supervisor-store.js', () => ({
  listAgentViewSessionStates: (...args: unknown[]) =>
    listAgentViewSessionStates(...args),
}));

// 【補足】ignoreBrokenPipe は `qwen sessions ps | head` で読み手が先に閉じても EPIPE で落ちないようにする保護処理。
// 出力は配列に溜めて検証する。
const stdout: string[] = [];
const stderr: string[] = [];

vi.mock('../../utils/stdioHelpers.js', () => ({
  ignoreBrokenPipe,
  writeStdoutLine: (line: string) => stdout.push(line),
  writeStderrLine: (line: string) => stderr.push(line),
}));

const { psCommand, formatAge, NAME_COL, KIND_COL, PID_COL, AGE_COL } =
  await import('./ps.js');

// 【補足】レジストリ記録 1 件のファクトリ。既定は「90 秒前に起動した PID 4242 のセッション」。
// Partial<T> は T の全プロパティを省略可能にした型で、上書きしたい項目だけ渡せる。
function record(
  over: Partial<SessionRegistryRecord> = {},
): SessionRegistryRecord {
  return {
    schemaVersion: 1,
    pid: 4242,
    procStart: '123',
    pidNs: null,
    sessionId: 'sess-1',
    cwd: '/w/app',
    name: 'app-ab',
    startedAt: Date.now() - 90_000,
    qwenVersion: '1.0.0',
    ...over,
  };
}

// 【補足】Agent View の状態ファイル 1 件分のファクトリ。ownership が 'managed' のものだけが一覧に出る。
function managedState(
  over: { ownership?: string; sessionId?: string; cwd?: string } = {},
): Record<string, unknown> {
  const {
    ownership = 'managed',
    sessionId = 'managed-1',
    cwd = '/w/svc',
  } = over;
  return { ownership, sessionId, activeCwd: cwd };
}

// 【補足】yargs を通さずにコマンドのハンドラーを直接呼ぶヘルパー。
async function run(argv: Record<string, unknown>): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (psCommand.handler as any)(argv);
}

// 【補足】各テスト前に出力バッファとモックをリセットし、既定では Agent View の管理対象は 0 件とする。
beforeEach(() => {
  stdout.length = 0;
  stderr.length = 0;
  listLiveSessions.mockReset();
  listAgentViewSessionStates.mockReset();
  ignoreBrokenPipe.mockReset();
  listAgentViewSessionStates.mockResolvedValue([]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// 【補足】formatAge(ミリ秒) は経過時間を '5s' / '1m' / '3h' / '2d' のような短い表記にする関数。
describe('formatAge', () => {
  it('scales the unit with the magnitude', () => {
    expect(formatAge(5_000)).toBe('5s');
    expect(formatAge(90_000)).toBe('1m');
    expect(formatAge(3 * 3600_000)).toBe('3h');
    expect(formatAge(50 * 3600_000)).toBe('2d');
  });

  // 【補足】時計のずれなどで起動時刻が未来になっていても、負の値ではなく 0s と表示する。
  it('clamps a record from the future to zero rather than showing a negative age', () => {
    expect(formatAge(-10_000)).toBe('0s');
  });

  // 【補足】単位の切り替わり境界（60 秒、60 分、24 時間）ちょうどで次の単位になり、その直前は前の単位のままであること。
  it('changes unit exactly at the boundary, never one step late', () => {
    expect(formatAge(59_999)).toBe('59s');
    expect(formatAge(60_000)).toBe('1m');
    expect(formatAge(3_599_000)).toBe('59m');
    expect(formatAge(3_600_000)).toBe('1h');
    expect(formatAge(24 * 3_600_000 - 1_000)).toBe('23h');
    expect(formatAge(24 * 3_600_000)).toBe('1d');
  });
});

describe('qwen sessions ps', () => {
  // 【補足】ヘッダー行（NAME KIND PID AGE DIRECTORY）とデータ行が出ることの基本確認。
  it('prints a table of live sessions', async () => {
    listLiveSessions.mockResolvedValue([record()]);
    await run({ json: false });

    expect(stdout[0]).toMatch(/^NAME\s+KIND\s+PID\s+AGE\s+DIRECTORY$/);
    expect(stdout[1]).toContain('app-ab');
    expect(stdout[1]).toContain('4242');
    expect(stdout[1]).toContain('/w/app');
  });

  it('puts every column at its declared offset', async () => {
    // `toContain` cannot tell a laid-out table from four values joined by
    // one space, and it cannot see the age at all. Pin the whole row.
    // toContain ではきちんと整列した表と4つの値を空白1個ずつでつないだ文字列を区別できず、経過時間の検証もできない。
    // そのため行全体を比較する。
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      listLiveSessions.mockResolvedValue([
        record({ startedAt: Date.now() - 5_000, kind: 'serve' }),
      ]);
      await run({ json: false });
    } finally {
      vi.useRealTimers();
    }

    expect(stdout[0]).toBe(
      'NAME'.padEnd(NAME_COL) +
        'KIND'.padEnd(KIND_COL) +
        'PID'.padEnd(PID_COL) +
        'AGE'.padEnd(AGE_COL) +
        'DIRECTORY',
    );
    expect(stdout[1]).toBe(
      'app-ab'.padEnd(NAME_COL) +
        'serve'.padEnd(KIND_COL) +
        '4242'.padEnd(PID_COL) +
        '5s'.padEnd(AGE_COL) +
        '/w/app',
    );
    expect([NAME_COL, KIND_COL, PID_COL, AGE_COL]).toEqual([22, 10, 9, 10]);
  });

  // 【補足】kind を持たない（古い形式の）記録は対話 UI（tui）として表示する。
  it('shows a record with no kind as the interactive UI', async () => {
    listLiveSessions.mockResolvedValue([record()]);
    await run({ json: false });
    expect(stdout[1].slice(NAME_COL, NAME_COL + KIND_COL)).toBe(
      'tui'.padEnd(KIND_COL),
    );
  });

  it('truncates an over-long kind instead of shifting the columns after it', async () => {
    // A newer build can write a kind up to sixteen characters, which is
    // wider than this column: without the truncation the PID, AGE and
    // DIRECTORY cells of that one row would all slide right.
    // 新しいビルドはこの列より長い最大16文字の種類名を書き込める。
    // 切り詰めないと、その行だけ PID、AGE、DIRECTORY が右へずれる。
    listLiveSessions.mockResolvedValue([record({ kind: 'abcdefghijklmnop' })]);
    await run({ json: false });
    expect(stringWidth(stdout[1].slice(0, NAME_COL + KIND_COL))).toBe(
      NAME_COL + KIND_COL,
    );
    expect(stdout[1]).toContain('abcdefg…');
    expect(stdout[1].slice(NAME_COL + KIND_COL)).toBe(
      '4242'.padEnd(PID_COL) + formatAge(90_000).padEnd(AGE_COL) + '/w/app',
    );
  });

  // 【補足】どちらの一覧も 0 件なら、空の表ではなく分かりやすい 1 行のメッセージを出す。
  it('says so plainly when nothing is registered', async () => {
    listLiveSessions.mockResolvedValue([]);
    await run({ json: false });
    expect(stdout).toEqual([
      'No Qwen Code sessions are registered or managed right now.',
    ]);
  });

  // 【補足】Agent View の管理対象は永続的な記録で、プロセスが生きている保証がないため PID と AGE は '-' にする。
  // ownership が 'adopting'（引き継ぎ中）のものは表示しない。
  it('lists managed records without claiming process liveness', async () => {
    listLiveSessions.mockResolvedValue([]);
    listAgentViewSessionStates.mockResolvedValue([
      managedState(),
      managedState({ ownership: 'adopting', sessionId: 'adopting-1' }),
    ]);
    await run({ json: false });

    expect(stdout).toEqual([
      'NAME'.padEnd(NAME_COL) +
        'KIND'.padEnd(KIND_COL) +
        'PID'.padEnd(PID_COL) +
        'AGE'.padEnd(AGE_COL) +
        'DIRECTORY',
      'managed-1'.padEnd(NAME_COL) +
        'managed'.padEnd(KIND_COL) +
        '-'.padEnd(PID_COL) +
        '-'.padEnd(AGE_COL) +
        '/w/svc',
    ]);
  });

  // 【補足】--json ではヘッダー行を出さず、1 セッション 1 行の JSON だけを出す。
  it('emits one JSON object per line with no header', async () => {
    listLiveSessions.mockResolvedValue([record(), record({ pid: 7 })]);
    await run({ json: true });

    expect(stdout).toHaveLength(2);
    expect(JSON.parse(stdout[0]).pid).toBe(4242);
    expect(JSON.parse(stdout[1]).pid).toBe(7);
  });

  // 【補足】出力の保護処理（ignoreBrokenPipe）が、Agent View の状態を読むより前に設定されることを
  // 呼び出し順の記録で確認する。状態読み込みが失敗してもレジストリの JSON は出力される。
  it('installs the output error guard before reading the managed store', async () => {
    // Both mocks only record that they ran; every expectation is raised
    // afterwards, in the test body. An expectation thrown from inside a
    // mock implementation rides out on the rejection that
    // `readManagedSessions` deliberately catches, so it is swallowed
    // along with the error and the case passes with the guard deleted.
    // 2つの代替実装は呼び出しを記録するだけにし、検証は後からテスト本体で行う。
    // 代替実装の中でアサーションを行うと、失敗が readManagedSessions の意図的に捕捉する拒否と一緒に処理され、保護処理を取り除いてもテストが通ってしまう。
    const rec = record();
    const order: string[] = [];
    ignoreBrokenPipe.mockImplementation(() => {
      order.push('guard');
    });
    listLiveSessions.mockResolvedValue([rec]);
    listAgentViewSessionStates.mockImplementation(() => {
      order.push('store');
      return Promise.reject(new Error('broken store'));
    });

    await run({ json: true });

    expect(order).toEqual(['guard', 'store']);
    expect(stdout).toEqual([JSON.stringify(rec)]);
  });

  // 【補足】Agent View の状態が読めない場合は、警告を stderr に出したうえで（エラー文の改行・タブは除去）
  // レジストリの JSON は stdout にそのまま出す。部分的な障害で一覧全体が使えなくなるのを避けるため。
  it('keeps registry JSON available when the supervisor store cannot be read', async () => {
    const rec = record();
    listLiveSessions.mockResolvedValue([rec]);
    listAgentViewSessionStates.mockRejectedValue(new Error('broken\n\tstore'));
    await run({ json: true });

    expect(stdout).toEqual([JSON.stringify(rec)]);
    expect(stderr).toEqual([
      'Managed sessions could not be listed: brokenstore',
    ]);
  });

  it('emits each record as one whole line of JSON Lines', async () => {
    // JSON Lines is line-delimited by definition: a pretty-printed record
    // still round-trips through JSON.parse but breaks every consumer that
    // reads it a line at a time, and drops no field on the way.
    // JSON Lines は1行ごとにレコードを区切る形式。
    // インデント付き JSON も JSON.parse なら復元できるが、1行ずつ読む側では壊れる。
    // 出力時にフィールドが落ちないことも確かめる。
    const rec = record();
    // Snapshotted before the run: the mock hands the handler the object
    // itself, so computing the expectation afterwards would observe the
    // very object the handler (mutatingly) emitted and could never catch
    // an in-place field deletion.
    // 期待値のスナップショットは実行前に取る。
    // 代替実装がオブジェクト自体をハンドラーに渡すので、後で期待値を作るとハンドラーが出力時に変更したものを参照し、元のオブジェクトからのフィールド削除を検出できない。
    const expected = JSON.stringify(rec);
    listLiveSessions.mockResolvedValue([rec]);
    await run({ json: true });

    expect(stdout).toEqual([expected]);
    expect(stdout[0]).not.toContain('\n');
  });

  // 【補足】同じ sessionId でも、管理対象（managed: true 付きの簡易レコード）とレジストリ記録は
  // 1 つにまとめず別々の行として出す。管理対象の行が先。
  it('keeps managed and registry records separate in JSON', async () => {
    const rec = record({ sessionId: 'managed-1' });
    listLiveSessions.mockResolvedValue([rec]);
    listAgentViewSessionStates.mockResolvedValue([managedState()]);
    await run({ json: true });

    expect(stdout.map((line) => JSON.parse(line))).toEqual([
      { sessionId: 'managed-1', cwd: '/w/svc', managed: true },
      rec,
    ]);
  });

  it('carries the kind into the JSON output, unfiltered', async () => {
    // This is the surface an aggregator reads to tell a user's own
    // terminals from sessions something else is driving, so the field has
    // to survive the projection the token strip does.
    // 複数のセッションを集計する側はこの項目を見て、利用者の端末と別のプログラムが操作しているセッションを区別する。
    // トークンを除いて出力する際も、このフィールドは残す必要がある。
    listLiveSessions.mockResolvedValue([record({ kind: 'external' })]);
    await run({ json: true });
    expect(JSON.parse(stdout[0]).kind).toBe('external');
  });

  // 【補足】セキュリティ上重要なテスト。レジストリ記録には受信箱（IPC ソケット）に接続するための
  // 認証トークン ipcToken が入っているが、これを出力すると誰でもセッションを操作できてしまうため必ず除く。
  // 接続先の ipcPath は残す。
  it('strips the inbox auth token from the JSON output', async () => {
    listLiveSessions.mockResolvedValue([
      record({ ipcPath: '/tmp/a.sock', ipcToken: 'secret-token' }),
    ]);
    await run({ json: true });

    const emitted = JSON.parse(stdout[0]);
    expect(emitted.ipcPath).toBe('/tmp/a.sock');
    expect(emitted).not.toHaveProperty('ipcToken');
    expect(stdout[0]).not.toContain('secret-token');
  });

  // 【補足】--json で 0 件なら何も出さない（案内文を JSON として解析させないため）。
  it('prints nothing on stdout for an empty JSON listing', async () => {
    listLiveSessions.mockResolvedValue([]);
    await run({ json: true });
    expect(stdout).toEqual([]);
  });

  // 【補足】レジストリ記録は他のプロセスが書いたもので信頼できない。名前や cwd に含まれる
  // ESC・CR・LF・TAB を表示前に除き、端末の表示を乱したり偽装したりできないようにする。
  it('neutralizes control sequences coming from another process record', async () => {
    listLiveSessions.mockResolvedValue([
      record({ name: 'ev\x1b[31mil\r', cwd: '/w/a\nb\tc' }),
    ]);
    await run({ json: false });

    const row = stdout[1];
    expect(row).not.toContain('\x1b');
    expect(row).not.toContain('\r');
    expect(row).not.toContain('\n');
    // sanitizeTerminalText deliberately preserves TAB for multi-line
    // render sites; the one-line table cell drops it on top — a literal
    // TAB in a cwd (legal in POSIX filenames) would otherwise expand to
    // the next tab stop and misalign every column after AGE.
    // 複数行表示用の sanitizeTerminalText は TAB を意図的に残すので、表の1行分のセルではさらに取り除く。
    // POSIX のファイル名で許されるタブが cwd に含まれると、次のタブ位置まで広がって AGE より後の列がずれる。
    expect(row).not.toContain('\t');
  });

  // 【補足】Unicode の双方向テキスト制御文字（U+202A〜U+202E、U+2066〜U+2069）は表示上の文字順を入れ替えられるため、
  // パスを別物に見せかけることができる（いわゆる Trojan Source 型の偽装）。表示用の表では取り除く。
  it('strips bidi overrides that would reorder the rendered row', async () => {
    listLiveSessions.mockResolvedValue([
      record({ name: 'a\u202Eb', cwd: '/w/\u202Dsafe\u2069' }),
    ]);
    await run({ json: false });

    expect(stdout[1]).not.toMatch(/[\u202A-\u202E\u2066-\u2069]/);
    expect(stdout[1]).toContain('/w/safe');
  });

  it('emits --json values raw, leaving terminal sanitization to the consumer', async () => {
    // The contract the docs state: JSON output is data, not display.
    // Bidi overrides that the table path strips must round-trip here —
    // sanitizing them would rewrite the recorded path for every tooling
    // consumer and diverge from the sibling `sessions list --json`.
    // ドキュメントにあるとおり JSON はデータの出力。
    // 表では除く双方向テキストの上書き指示も、JSON では元のまま往復できるようにする。
    // ここで整形すると他のツールが受け取る記録済みパスを書き換え、sessions list --json とも食い違う。
    listLiveSessions.mockResolvedValue([record({ cwd: '/w/\u202Ereorder' })]);
    await run({ json: true });

    expect(JSON.parse(stdout[0]).cwd).toBe('/w/\u202Ereorder');
  });

  // 【補足】長すぎる名前は省略記号（…, U+2026）付きで切り詰め、後ろの列（PID）も表示されたままであること。
  it('truncates an over-long name instead of breaking the columns', async () => {
    listLiveSessions.mockResolvedValue([record({ name: 'x'.repeat(80) })]);
    await run({ json: false });
    expect(stdout[1]).toContain('\u2026');
    expect(stdout[1]).toContain('4242');
  });

  it('truncates the name two cells short of its column, leaving a gutter', async () => {
    // The gutter is what keeps a maximally long name from touching the PID
    // beside it; truncating to the full column width would remove it.
    // 名前が最大長でも隣の PID に接しないよう余白を残す。
    // 列幅いっぱいまで使うとこの余白がなくなる。
    listLiveSessions.mockResolvedValue([record({ name: 'x'.repeat(80) })]);
    await run({ json: false });

    expect(stdout[1].slice(0, NAME_COL)).toBe(`${'x'.repeat(19)}\u2026  `);
  });

  // 【補足】yargs の option() だけを持つ偽オブジェクトを builder に渡し、--json が既定 false の真偽値オプションとして
  // 定義されていることを確認する。
  it('declares --json as a boolean that is off by default', async () => {
    const options: Record<string, unknown> = {};
    const yargs = {
      option: vi.fn((key: string, config: unknown) => {
        options[key] = config;
        return yargs;
      }),
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (psCommand.builder as any)(yargs);

    expect(psCommand.command).toBe('ps');
    expect(options['json']).toMatchObject({ type: 'boolean', default: false });
  });

  // 【補足】全角（CJK）の長い名前でも列幅を表示セル単位で計算し、PID 列の開始位置がずれないこと。
  it('keeps a CJK name inside its column instead of shifting the row', async () => {
    listLiveSessions.mockResolvedValue([record({ name: '项目'.repeat(20) })]);
    await run({ json: false });

    // Padding is measured in terminal cells, not code units: a 2-cell CJK
    // character must not push the PID column one cell right per character.
    // 余白はコード単位ではなく端末の表示セルで測る。
    // 2セルを使う CJK 文字があるたびに PID 列が1セルずれるのを防ぐ。
    const row = stdout[1];
    expect(stringWidth(row.slice(0, row.indexOf('4242')))).toBe(
      NAME_COL + KIND_COL,
    );
  });
});
