/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen board` コマンド（packages/cli/src/commands/board.ts）の
// CLI 振る舞いと、board/render.ts の renderBoard() の表示を検証するテスト。
// ボードの永続化を担う core（'@qwen-code/qwen-code-core/board'）は丸ごとモックに差し替え、
// ここでは「引数の検証」「core への受け渡し」「終了コード（process.exitCode）」
// 「端末出力のサニタイズ」「標準出力の排出待ち（drain）と EPIPE の扱い」だけを確認する。
import yargs from 'yargs';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';

// 【補足】vi.hoisted() は vi.mock() より先に評価される値を作る仕組み。vi.mock() のファクトリは
// import より前（モジュール読み込み時）に実行されるため、通常の const を参照できない。
// ここで作ったモック関数群を各テストから mockResolvedValue などで振る舞いを変えて使う。
const core = vi.hoisted(() => ({
  answerAsk: vi.fn(),
  assertSafeName: vi.fn(),
  claimBoardTask: vi.fn(),
  completeBoardTask: vi.fn(),
  createAsk: vi.fn(),
  createBoardTask: vi.fn(),
  declineAsk: vi.fn(),
  getAsk: vi.fn(),
  listAsks: vi.fn(),
  listBoardTasks: vi.fn(),
  pruneAsks: vi.fn(),
  pruneBoardTasks: vi.fn(),
}));

vi.mock('@qwen-code/qwen-code-core/board', () => core);

import { boardCommand } from '../board.js';
import { renderBoard } from './render.js';

const TASK_ID = 't-00000000-0000-4000-8000-000000000001';
const ASK_ID = 'a-00000000-0000-4000-8000-000000000002';

// 【補足】空白区切りのコマンド文字列を本物の boardCommand で解析・実行するヘルパー。
// exitProcess(false) で process.exit を抑止し、fail(false) で yargs の検証エラー時の
// 既定動作（ヘルプ表示と終了）を無効にする。ハンドラー完了まで await する。
async function parse(command: string): Promise<void> {
  await yargs(command.split(' '))
    .command(boardCommand)
    .exitProcess(false)
    .fail(false)
    .parseAsync();
}

// Real stdout invokes the write callback once the chunk is flushed, and `emit`
// waits for it, so a faithful stub has to invoke it too.
// 実際の標準出力はデータを送り出した後に書き込みのコールバックを呼び、emit はその完了を待つ。
// テスト用の代替実装も同じタイミングでコールバックを呼ぶ必要がある。
function stubWrite(): typeof process.stdout.write {
  return ((
    _chunk: unknown,
    encodingOrCb?: unknown,
    cb?: (err?: Error | null) => void,
  ) => {
    const done = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
    (done as ((err?: Error | null) => void) | undefined)?.(null);
    return true;
  }) as unknown as typeof process.stdout.write;
}

// 【補足】write のスパイに渡された全チャンクを連結し、実際に出力された文字列全体を得る。
function written(spy: MockInstance<typeof process.stdout.write>): string {
  return spy.mock.calls.map((call) => String(call[0])).join('');
}

describe('board CLI', () => {
  let stdout: MockInstance<typeof process.stdout.write>;
  let stderr: MockInstance<typeof process.stderr.write>;

  // 【補足】各テスト前にモックを初期化し、stdout/stderr の write をスパイで置き換える
  // （実際の端末には出力しない）。process.exitCode もテスト間で漏れないようリセットする。
  // 一覧系はデフォルトで空配列を返す。
  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    stdout = vi.spyOn(process.stdout, 'write').mockImplementation(stubWrite());
    stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    core.listBoardTasks.mockResolvedValue([]);
    core.listAsks.mockResolvedValue([]);
  });

  afterEach(() => {
    stdout.mockRestore();
    stderr.mockRestore();
    process.exitCode = undefined;
  });

  // 【補足】--board を省くと標準エラーに案内を出し、終了コード 1 になること（暗黙の既定ボードは無い）。
  it('requires an explicit board', async () => {
    await parse('board show');
    expect(stderr).toHaveBeenCalledWith('Pass --board <name>.\n');
    expect(process.exitCode).toBe(1);
  });

  // 【補足】更新系（task 作成）で --as の値が createdBy として core に渡り、
  // --json 指定時は戻り値が JSON 1 行で出力されること。write の第 2 引数が関数
  // （書き込み完了コールバック）であることも確認し、emit() が排出を待つ形で書いていることを担保する。
  it('requires and forwards the actor for mutations', async () => {
    core.createBoardTask.mockResolvedValue({ id: TASK_ID, subject: 'check' });
    await parse('board task check --board demo --as author --json');
    expect(core.createBoardTask).toHaveBeenCalledWith({
      board: 'demo',
      createdBy: 'author',
      subject: 'check',
      owner: undefined,
    });
    expect(stdout).toHaveBeenCalledWith(
      `${JSON.stringify({ id: TASK_ID, subject: 'check' })}\n`,
      expect.any(Function),
    );
  });

  // 【補足】answer サブコマンドで --as の値が回答者として answerAsk に渡ること。
  it('passes the declared actor when answering', async () => {
    core.answerAsk.mockResolvedValue({ id: ASK_ID, state: 'answered' });
    await parse(`board answer ${ASK_ID} yes --board demo --as web --json`);
    expect(core.answerAsk).toHaveBeenCalledWith('demo', ASK_ID, 'web', 'yes');
  });

  // 【補足】ask --wait の結果状態と終了コードの対応表（board.ts の --wait ループ）を検証する。
  // answered → 未設定（0）、declined → 2、timeout → 3。it.each は表形式のパラメータ化テスト。
  // `as const` で配列をリテラル型のタプルとして扱わせている。
  it.each([
    ['answered', undefined],
    ['declined', 2],
    ['timeout', 3],
  ] as const)('maps an ask %s outcome to exit code %s', async (state, code) => {
    core.createAsk.mockResolvedValue({ id: ASK_ID, to: 'web' });
    core.getAsk.mockResolvedValue({ id: ASK_ID, state, answer: 'yes' });
    await parse(
      'board ask web question --board demo --as api --wait --timeout 1 --ttl 1 --json',
    );
    expect(process.exitCode).toBe(code);
  });

  // 【補足】--timeout 0 で待機がすぐ切れ、ask が open のままなら終了コード 4（ask 自体は残る）。
  it('uses exit code 4 when the local wait ends first', async () => {
    core.createAsk.mockResolvedValue({ id: ASK_ID, to: 'web' });
    core.getAsk.mockResolvedValue({ id: ASK_ID, state: 'open' });
    await parse(
      'board ask web question --board demo --as api --wait --timeout 0 --ttl 1',
    );
    expect(process.exitCode).toBe(4);
  });

  // 【補足】待機中に ask が削除された（getAsk が null）場合は not found エラーとして終了コード 1。
  it('reports an ask removed while waiting as missing', async () => {
    core.createAsk.mockResolvedValue({ id: ASK_ID, to: 'web' });
    core.getAsk.mockResolvedValue(null);
    await parse(
      'board ask web question --board demo --as api --wait --timeout 0 --ttl 1',
    );
    expect(stderr).toHaveBeenCalledWith(`Ask "${ASK_ID}" not found.\n`);
    expect(process.exitCode).toBe(1);
  });

  // 【補足】件名やエラーメッセージに含まれる端末制御シーケンス（ESC や BEL）が出力に残らないこと。
  // '\x1b]52;c;...\x07' は OSC 52（クリップボード書き込み）で、悪意あるデータが端末を
  // 操作するのを防ぐためのセキュリティ検証。
  it('sanitizes human output and errors', async () => {
    core.createBoardTask.mockResolvedValue({
      id: TASK_ID,
      subject: 'check\x1b]52;c;pw\x07',
    });
    await parse('board task check --board demo --as author');
    expect(written(stdout)).not.toContain('\x1b');
    expect(written(stdout)).not.toContain('\x07');

    core.listBoardTasks.mockRejectedValue(new Error('bad\x1b]52;c;pw\x07'));
    await parse('board show --board demo');
    expect(stderr.mock.calls.flat().join('')).not.toContain('\x1b');
    expect(stderr.mock.calls.flat().join('')).not.toContain('\x07');
  });

  // 【補足】show の表示はヘッダー＋項目ごとに 1 行の複数行を保ちつつ、件名内の改行は空白に
  // 平坦化し、制御シーケンスは除去されること（emit は改行を残し、各項目は oneLine で 1 行化）。
  it('keeps the show panel multi-line while still sanitizing it', async () => {
    core.listBoardTasks.mockResolvedValue([
      {
        id: TASK_ID,
        subject: 'first\nsecond',
        status: 'in_progress',
        owner: 'worker',
      },
      {
        id: 't-00000000-0000-4000-8000-000000000003',
        subject: 'third\x1b]52;c;pw\x07',
        status: 'pending',
        owner: null,
      },
    ]);
    await parse('board show --board demo');
    const out = written(stdout);
    expect(out.trim().split('\n')).toHaveLength(3);
    expect(out).toContain('first second');
    expect(out).not.toContain('\x1b');
    expect(out).not.toContain('\x07');
  });

  // 【補足】ask --wait で得た回答は複数行のまま出力されること（回答本文は 1 行化しない）。
  it('prints a multi-line ask answer without flattening it', async () => {
    core.createAsk.mockResolvedValue({ id: ASK_ID, to: 'web' });
    core.getAsk.mockResolvedValue({
      id: ASK_ID,
      state: 'answered',
      answer: 'line one\nline two',
    });
    await parse(
      'board ask web question --board demo --as api --wait --timeout 1 --ttl 1',
    );
    expect(stdout).toHaveBeenCalledWith(
      'line one\nline two\n',
      expect.any(Function),
    );
  });

  // 【補足】prune の --older-than に負数を渡すと、削除処理（pruneAsks）を呼ぶ前に拒否すること。
  it('rejects a negative prune cutoff before deleting', async () => {
    await parse('board prune --board demo --as human --older-than -1');
    expect(core.pruneAsks).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  // 【補足】--timeout が負数や非数値なら、ask を作成する前に検証エラーにすること
  // （副作用が起きる前に入力を弾く）。
  it.each(['-5', 'abc'])(
    'rejects --timeout %s before creating the ask',
    async (timeout) => {
      await parse(
        `board ask web question --board demo --as api --wait --timeout=${timeout}`,
      );
      expect(core.createAsk).not.toHaveBeenCalled();
      expect(stderr).toHaveBeenCalledWith(
        '--timeout must be a finite number >= 0.\n',
      );
      expect(process.exitCode).toBe(1);
    },
  );

  // 【補足】write のコールバックをすぐ呼ばないモックで「パイプへの書き込みが未完了」の状態を作り、
  // その間はハンドラー（parse の Promise）が完了しないことを確認する。
  // setImmediate を 1 回待ってイベントループを進めてから settled を見る。
  // flush() でコールバックを呼ぶと初めて完了する。
  it('waits for stdout to drain before the handler resolves', async () => {
    let flush: (() => void) | undefined;
    stdout.mockImplementation(((
      _chunk: unknown,
      cb?: (err?: Error | null) => void,
    ) => {
      flush = () => cb?.(null);
      return false;
    }) as unknown as typeof process.stdout.write);

    let settled = false;
    const parsed = parse('board show --board demo --json').then(() => {
      settled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    // `parseArguments` calls process.exit once this resolves, so it must not
    // resolve while a pipe write is still queued.
    // この処理が完了すると parseArguments が process.exit を呼ぶため、パイプへの書き込みがキューに残っている間は完了させない。
    expect(settled).toBe(false);
    expect(flush).toBeDefined();

    flush?.();
    await parsed;
    expect(settled).toBe(true);
  });

  // 【補足】`qwen board show | head` のように読み手が先に閉じた（EPIPE）場合は、
  // エラーを出さず終了コードも設定しないこと。stream の 'error' イベントも発火させ、
  // 未捕捉例外にならないこと（board.ts の emit() が空リスナーを登録している）も間接的に確認する。
  it('stops quietly when the reader closes the pipe', async () => {
    const epipe: NodeJS.ErrnoException = new Error('write EPIPE');
    epipe.code = 'EPIPE';
    stdout.mockImplementation(((
      _chunk: unknown,
      cb?: (err?: Error | null) => void,
    ) => {
      // Real stdout reports a closed reader to the callback and then re-emits
      // it on the stream.
      // 実際の標準出力では、読み手が閉じたことをコールバックに伝えた後、同じエラーがストリームでも通知される。
      cb?.(epipe);
      process.stdout.emit('error', epipe);
      return false;
    }) as unknown as typeof process.stdout.write);

    await parse('board show --board demo --json');
    expect(written(stderr)).toBe('');
    expect(process.exitCode).toBeUndefined();
  });

  // 【補足】EPIPE 以外の書き込みエラー（ENOSPC: ディスク容量不足）は握りつぶさず、
  // 標準エラーに出して終了コード 1 にすること。
  it('reports a write failure that is not a closed reader', async () => {
    const enospc: NodeJS.ErrnoException = new Error('no space left on device');
    enospc.code = 'ENOSPC';
    stdout.mockImplementation(((
      _chunk: unknown,
      cb?: (err?: Error | null) => void,
    ) => {
      cb?.(enospc);
      return false;
    }) as unknown as typeof process.stdout.write);

    await parse('board show --board demo --json');
    expect(written(stderr)).toContain('no space left on device');
    expect(process.exitCode).toBe(1);
  });
});

// 【補足】renderBoard() の単体テスト。タスク ID は省略せず完全な形で表示し（そのままコピーして
// claim/done などに使えるように）、件名の改行は空白にして 1 項目 1 行に収めることを確認する。
describe('board rendering', () => {
  it('keeps full actionable ids and one line per item', () => {
    const output = renderBoard({
      board: 'demo',
      tasks: [
        {
          schemaVersion: 1,
          id: TASK_ID,
          subject: 'first\nsecond',
          createdBy: 'author',
          owner: 'worker',
          status: 'in_progress',
          createdAt: 1,
          updatedAt: 1,
          notes: [],
        },
      ],
      asks: [],
    });
    expect(output).toContain(TASK_ID);
    expect(output).toContain('first second');
    expect(output.split('\n')).toHaveLength(2);
  });
});
