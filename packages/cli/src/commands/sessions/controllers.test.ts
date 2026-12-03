/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// 【補足】このファイルの役割: packages/cli/src/commands/sessions/controllers.ts
// （`qwen sessions controllers add|list|remove`）の単体テスト。
// 「コントローラー」はセッションの外にあるプログラム（例: 音声入力のブリッジ）で、発行したトークンを使って
// 利用者のセッションを操作できる。トークンは認証情報なので、テストでは特に次を重視している:
// 1. 平文トークンは add の時に決まった場所へ 1 度だけ表示し、ハッシュ（tokenHash）はどの出力にも出さない
// 2. ラベルに含まれる端末制御文字（エスケープシーケンス）を除去してから表示する（端末表示の乗っ取り防止）
// 3. 失敗時はエラーメッセージを stderr に出し、終了コード 1 で終わる
// レジストリの読み書き（core の addPeerController 等）はモックにし、ファイルには触れない。

// 【補足】core の関数をモックするための関数。vi.mock のファクトリ内ではアロー関数で包んで遅延参照しているため、
// ここでは vi.hoisted() を使わずに普通の const で定義できる（ファクトリ実行時ではなく呼び出し時に参照される）。

const addPeerController = vi.fn();
const listPeerControllers = vi.fn();
const removePeerController = vi.fn();

// 【補足】core の PeerControllerError の代用品。code（'invalid-label' など）付きの「想定内のエラー」で、
// ハンドラーはこれをファイルパスを付けずにそのまま表示する。普通の Error との扱いの違いを検証するために使う。
// コンストラクタ引数の `readonly code` は TypeScript の「パラメータプロパティ」で、宣言と代入を兼ねる省略記法。
class FakePeerControllerError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'PeerControllerError';
  }
}

vi.mock('@qwen-code/qwen-code-core', () => ({
  addPeerController: (...args: unknown[]) => addPeerController(...args),
  listPeerControllers: (...args: unknown[]) => listPeerControllers(...args),
  removePeerController: (...args: unknown[]) => removePeerController(...args),
  getPeerControllerRegistryPath: () => '/home/u/.qwen/peer-controllers.json',
  MAX_CONTROLLER_LABEL_CHARS: 40,
  PeerControllerError: FakePeerControllerError,
}));

// 【補足】出力ヘルパーをモックし、標準出力・標準エラーに書かれた行を配列に溜めて検証する。
const stdout: string[] = [];
const stderr: string[] = [];

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: (line: string) => stdout.push(line),
  writeStderrLine: (line: string) => stderr.push(line),
}));

// 【補足】テスト対象はモック定義の後で動的 import する（ESM ではトップレベル await が使える）。
// これにより controllers.js が読み込む core と stdioHelpers は上のモックに置き換わった状態になる。
const {
  controllersCommand,
  handleAdd,
  handleControllerList,
  handleRemove,
  ID_COL,
  LABEL_COL,
} = await import('./controllers.js');
const { MAX_CONTROLLER_LABEL_CHARS } = await import(
  '@qwen-code/qwen-code-core'
);

// 【補足】テスト用のトークン（qpc_ + 64 桁）と、レジストリが同時更新され続けて保存できなかったときのエラー文。
const TOKEN = `qpc_${'a'.repeat(64)}`;
const REGISTRY_CHANGED =
  '/home/u/.qwen/peer-controllers.json kept changing while this write was in progress; nothing was saved. Try again.';

// 【補足】レジストリに保存される 1 件分のコントローラー記録を作るファクトリ。tokenHash は出力に出てはいけない値。
function record(over: Record<string, unknown> = {}) {
  return {
    id: 'c_0123abcd',
    label: 'voice bridge',
    tokenHash: 'f'.repeat(64),
    createdAt: Date.parse('2026-09-05T02:33:00Z'),
    ...over,
  };
}

let exitCode: number | undefined;

beforeEach(() => {
  stdout.length = 0;
  stderr.length = 0;
  exitCode = undefined;
  addPeerController.mockReset();
  listPeerControllers.mockReset();
  removePeerController.mockReset();
  // The handlers call process.exit on failure; intercept rather than
  // tear the worker down, and let the code after it run as it would.
  // ハンドラーは失敗時に process.exit を呼ぶ。
  // テストワーカー全体を終了させず、本来の流れで後続のコードを実行できるように、この呼び出しを捕捉する。
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exitCode = code;
    return undefined as never;
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('controllers add', () => {
  // 【補足】add の通常表示: 追加完了メッセージと「一度しか表示しない」旨、トークン単体、外部プログラムに
  // 貼り付ける auth メッセージの例（JSON）が出ること。split で 3 要素 = トークンがちょうど 2 回出現する。
  it('prints the token exactly once, with the auth line to paste', async () => {
    addPeerController.mockResolvedValue({ record: record(), token: TOKEN });

    await handleAdd({ label: 'voice bridge' });

    expect(addPeerController).toHaveBeenCalledWith('voice bridge');
    const out = stdout.join('\n');
    expect(out).toContain('Controller "voice bridge" added (c_0123abcd).');
    expect(out).toContain('shown once');
    // Once as the bare token, once inside the example auth line — and
    // nowhere else, so a user who scrolls past cannot recover it.
    // トークン単体と認証の記入例に1回ずつ表示する。
    // それ以外には表示せず、表示を見過ごした人が後から取り出せないようにする。
    expect(out.split(TOKEN)).toHaveLength(3);
    expect(out).toContain(`{"msgV":1,"type":"auth","token":"${TOKEN}"}`);
    expect(exitCode).toBeUndefined();
  });

  // 【補足】トークンを発行すると何が許可されるかの説明文を確認する。例えば crossSessionMessaging 設定を
  // オフにすると使えない（変更後は再起動が必要）こと、メッセージごとの確認なしで操作できることなど。
  // 認証情報を発行する以上、影響範囲を利用者に明示する必要があるため。
  it('says what the grant does to the gate', async () => {
    addPeerController.mockResolvedValue({ record: record(), token: TOKEN });
    await handleAdd({ label: 'voice bridge' });
    const out = stdout.join('\n');
    expect(out).toContain('agents.crossSessionMessaging turned off');
    expect(out).toContain('restarted after changing that setting');
    expect(out).toContain('ipcPath');
    expect(out).toContain('OpenTUI');
    expect(out).toContain('without per-message review');
    expect(out).toContain('agents.crossSessionInbound');
  });

  // 【補足】ラベルに ESC（\u001b）や改行が入っていても、そのまま端末に出さないこと。
  // エスケープシーケンスは画面の行消去などを起こせるので、表示を偽装される恐れがある。
  it('sanitizes a label before printing it', async () => {
    addPeerController.mockResolvedValue({
      record: record({ label: '\u001b[2Kvoice\nbridge' }),
      token: TOKEN,
    });
    await handleAdd({ label: 'voice bridge' });
    expect(stdout.join('\n')).not.toContain('\u001b');
    expect(stdout.join('\n')).not.toContain('voice\nbridge');
    expect(exitCode).toBeUndefined();
  });

  // 【補足】--json ではスクリプトから扱えるよう JSON 1 行だけを出し、tokenHash は含めないこと。
  it('emits one JSON object with --json', async () => {
    const created = record();
    addPeerController.mockResolvedValue({ record: created, token: TOKEN });

    await handleAdd({ label: 'voice bridge', json: true });

    expect(stdout).toHaveLength(1);
    expect(JSON.parse(stdout[0])).toEqual({
      id: created.id,
      label: created.label,
      token: TOKEN,
      createdAt: created.createdAt,
    });
    // The stored hash is a credential's shadow; it is projected away.
    // 保存したハッシュは認証情報から派生した値なので、出力項目から除く。
    expect(stdout[0]).not.toContain('tokenHash');
  });

  // 【補足】ラベルが不正（空白のみ）な場合、core のエラーメッセージを `Error: ...` としてそのまま出し、終了コード 1。
  it('reports a rejected label as the error it is', async () => {
    addPeerController.mockRejectedValue(
      new FakePeerControllerError(
        'A controller needs a label.',
        'invalid-label',
      ),
    );

    await handleAdd({ label: '  ' });

    expect(stdout).toHaveLength(0);
    expect(stderr.join('\n')).toBe('Error: A controller needs a label.');
    expect(exitCode).toBe(1);
  });

  // 【補足】他プロセスがレジストリを書き換え続けて保存できなかった場合も、そのメッセージをそのまま出す。
  it('reports a registry that kept changing as the error it is', async () => {
    addPeerController.mockRejectedValue(
      new FakePeerControllerError(REGISTRY_CHANGED, 'registry-changed'),
    );

    await handleAdd({ label: 'voice bridge' });

    expect(stdout).toHaveLength(0);
    expect(stderr.join('\n')).toBe(`Error: ${REGISTRY_CHANGED}`);
    expect(exitCode).toBe(1);
  });

  // 【補足】想定外の I/O エラー（読み取り専用ファイルシステム等）では、原因を調べられるよう
  // レジストリのファイルパスと元のエラー内容の両方を表示する。
  it('names the file when the write itself fails', async () => {
    addPeerController.mockRejectedValue(new Error('EROFS: read-only'));

    await handleAdd({ label: 'voice bridge' });

    expect(stderr.join('\n')).toContain('/home/u/.qwen/peer-controllers.json');
    expect(stderr.join('\n')).toContain('EROFS');
    expect(exitCode).toBe(1);
  });
});

describe('controllers list', () => {
  // 【補足】登録が 0 件なら、追加方法（コマンド例）を案内する。
  it('says how to add one when the list is empty', async () => {
    listPeerControllers.mockResolvedValue([]);
    await handleControllerList({});
    expect(stdout.join('\n')).toBe(
      'No trusted controllers. Add one with: qwen sessions controllers add --label <name>',
    );
  });

  // 【補足】一覧は ID / LABEL / CREATED の表形式。ハッシュは出さず、列幅（ID_COL + LABEL_COL）で桁がそろうこと。
  it('prints a table and never the hash', async () => {
    listPeerControllers.mockResolvedValue([
      record(),
      record({ id: 'c_89abcdef', label: 'dictation' }),
    ]);

    await handleControllerList({});

    expect(stdout[0].startsWith('ID')).toBe(true);
    expect(stdout[0]).toContain('LABEL');
    expect(stdout[0]).toContain('CREATED');
    expect(stdout[1]).toContain('c_0123abcd');
    expect(stdout[1]).toContain('voice bridge');
    expect(stdout[1]).toContain('2026-09-05');
    expect(stdout.join('\n')).not.toContain('f'.repeat(64));
    // The label column is padded, so the CREATED cells line up.
    // ラベル列を空白で埋め、CREATED の各セルの位置をそろえる。
    expect(stdout[1].indexOf('2026-09-05')).toBe(ID_COL + LABEL_COL);
  });

  // 【補足】レジストリ JSON を手で編集して制御文字が混入した場合も、一覧表示では除去されること。
  it('strips an escape sequence a hand edit put in a label', async () => {
    listPeerControllers.mockResolvedValue([record({ label: '[2Kvoice' })]);
    await handleControllerList({});
    expect(stdout.join('\n')).not.toContain('');
    expect(stdout.join('\n')).toContain('voice');
  });

  // 【補足】上限長（MAX_CONTROLLER_LABEL_CHARS）ちょうどのラベルは切り詰めずに全文表示すること。
  // 末尾 1 文字だけが違う 2 つのラベルが、切り詰めで同じ表示になって区別できなくなるのを防ぐ。
  it('shows the full label at the supported length limit', async () => {
    const shared = 'x'.repeat(MAX_CONTROLLER_LABEL_CHARS - 1);
    listPeerControllers.mockResolvedValue([
      record({ label: `${shared}a` }),
      record({ id: 'c_89abcdef', label: `${shared}b` }),
    ]);
    await handleControllerList({});
    expect(stdout.join('\n')).toContain(`${shared}a`);
    expect(stdout.join('\n')).toContain(`${shared}b`);
  });

  // 【補足】全角文字（表示幅 2 列）で上限長のラベルでも同様に全文表示されること。
  // 文字数と表示幅が異なるため、幅で切り詰める実装だと末尾が欠けてしまう。
  it('keeps admissible wide labels distinguishable', async () => {
    const shared = '語'.repeat(MAX_CONTROLLER_LABEL_CHARS - 1);
    listPeerControllers.mockResolvedValue([
      record({ label: `${shared}a` }),
      record({ id: 'c_89abcdef', label: `${shared}b` }),
    ]);
    await handleControllerList({});
    expect(stdout.join('\n')).toContain(`${shared}a`);
    expect(stdout.join('\n')).toContain(`${shared}b`);
  });

  // 【補足】--json では 1 コントローラーにつき 1 行の JSON（JSON Lines 形式）を出し、ハッシュは含めない。
  it('emits one JSON line per controller without hashes', async () => {
    listPeerControllers.mockResolvedValue([
      record(),
      record({ id: 'c_89abcdef', label: 'dictation' }),
    ]);
    await handleControllerList({ json: true });
    expect(stdout).toHaveLength(2);
    expect(JSON.parse(stdout[0])).toEqual({
      id: 'c_0123abcd',
      label: 'voice bridge',
      createdAt: record().createdAt,
    });
    expect(JSON.parse(stdout[1])).toMatchObject({
      id: 'c_89abcdef',
      label: 'dictation',
    });
    expect(stdout.join('\n')).not.toContain('tokenHash');
    expect(exitCode).toBeUndefined();
  });

  // 【補足】--json で 0 件なら何も出さない（案内文も出さない）。スクリプトが案内文を JSON として解析して失敗しないように。
  it('emits no JSON lines for an empty list', async () => {
    listPeerControllers.mockResolvedValue([]);
    await handleControllerList({ json: true });
    expect(stdout).toEqual([]);
    expect(exitCode).toBeUndefined();
  });

  // 【補足】作成日時が Date で扱えない範囲の値（手編集などで壊れた値）でも例外にせず unknown と表示する。
  it('renders an out-of-range creation time as unknown', async () => {
    listPeerControllers.mockResolvedValue([
      record({ createdAt: Number.MAX_VALUE }),
    ]);
    await handleControllerList({});
    expect(stdout.join('\n')).toContain('unknown');
  });

  // 【補足】レジストリが読めない（権限エラー等）ときはエラーを出して終了コード 1。
  it('reports an unreadable registry and exits nonzero', async () => {
    listPeerControllers.mockRejectedValue(new Error('EACCES'));
    await handleControllerList({});
    expect(stderr.join('\n')).toContain('EACCES');
    expect(exitCode).toBe(1);
  });

  // 【補足】PeerControllerError のメッセージには既にパスが含まれるので、さらにパスを付け足さず 1 行だけ出す。
  it('does not duplicate the path in a structured read error', async () => {
    listPeerControllers.mockRejectedValue(
      new FakePeerControllerError(
        'Cannot read /home/u/.qwen/peer-controllers.json: it is not valid JSON.',
        'invalid-registry',
      ),
    );
    await handleControllerList({});
    expect(stderr).toEqual([
      'Error: Cannot read /home/u/.qwen/peer-controllers.json: it is not valid JSON.',
    ]);
    expect(exitCode).toBe(1);
  });
});

describe('controllers remove', () => {
  // 【補足】remove の成功時は失効したコントローラー名を表示し、「次の接続から有効」と効果のタイミングを伝える。
  it('confirms the revocation and when it takes effect', async () => {
    removePeerController.mockResolvedValue(record());

    await handleRemove({ id: 'c_0123abcd' });

    expect(removePeerController).toHaveBeenCalledWith('c_0123abcd');
    const out = stdout.join('\n');
    expect(out).toContain('Removed controller "voice bridge" (c_0123abcd).');
    // A credential file is normally read at startup; say that this one
    // is not, or the user will restart their sessions for nothing.
    // 資格情報のファイルは起動時に読むのが一般的だが、このファイルはそうではない。
    // 利用者が不要なセッション再起動をしないように明記する。
    expect(out).toContain('next connection');
    expect(exitCode).toBeUndefined();
  });

  // 【補足】存在しない ID（core が null を返す）なら、エラーと `controllers list` で確認する案内を出して終了コード 1。
  it('exits nonzero for an id nothing holds', async () => {
    removePeerController.mockResolvedValue(null);

    await handleRemove({ id: 'c_99999999' });

    expect(stdout).toHaveLength(0);
    expect(stderr.join('\n')).toContain(
      'no controller has the id "c_99999999"',
    );
    expect(stderr.join('\n')).toContain('controllers list');
    expect(exitCode).toBe(1);
  });

  // 【補足】削除時の書き込み失敗も、ファイルパスと元のエラーを表示する。
  it('reports a failed write', async () => {
    removePeerController.mockRejectedValue(new Error('EROFS'));
    await handleRemove({ id: 'c_0123abcd' });
    expect(stderr.join('\n')).toContain('/home/u/.qwen/peer-controllers.json');
    expect(stderr.join('\n')).toContain('EROFS');
    expect(exitCode).toBe(1);
  });

  // 【補足】remove でもレジストリの競合エラーはメッセージをそのまま出す。
  it('reports a registry that kept changing as the error it is', async () => {
    removePeerController.mockRejectedValue(
      new FakePeerControllerError(REGISTRY_CHANGED, 'registry-changed'),
    );

    await handleRemove({ id: 'c_0123abcd' });

    expect(stdout).toHaveLength(0);
    expect(stderr.join('\n')).toBe(`Error: ${REGISTRY_CHANGED}`);
    expect(exitCode).toBe(1);
  });

  // 【補足】失効確認メッセージ中のラベルも制御文字を除去して表示する。
  it('sanitizes a label before confirming revocation', async () => {
    removePeerController.mockResolvedValue(
      record({ label: '\u001b[2Kvoice\nbridge' }),
    );
    await handleRemove({ id: 'c_0123abcd' });
    expect(stdout.join('\n')).not.toContain('\u001b');
    expect(stdout.join('\n')).not.toContain('voice\nbridge');
    expect(exitCode).toBeUndefined();
  });
});

describe('controllers command wiring', () => {
  // 【補足】yargs の配線（wiring）の確認。偽の yargs オブジェクトを builder に渡し、
  // 1. add / list / 'remove <id>' の 3 サブコマンドがこの順で登録される
  // 2. add の --label が必須の文字列オプションになっている
  // 3. サブコマンド未指定時のエラーメッセージ
  // 4. 各サブコマンドの handler が対応する core 関数を正しい引数で呼ぶ
  // を検証する。
  it('registers and dispatches every subcommand', async () => {
    const add = { option: vi.fn().mockReturnThis() };
    type Definition = {
      command: string;
      builder?: (args: typeof add) => unknown;
      handler?: (args: Record<string, unknown>) => Promise<void>;
    };
    const definitions: Definition[] = [];
    const root = {
      command: vi.fn((definition: Definition) => {
        definitions.push(definition);
        if (definition.command === 'add') definition.builder?.(add);
        return root;
      }),
      demandCommand: vi.fn().mockReturnThis(),
      version: vi.fn().mockReturnThis(),
    };

    const builder = controllersCommand.builder;
    if (typeof builder !== 'function') throw new Error('builder is required');
    builder(root as never);

    expect(root.command.mock.calls.map(([entry]) => entry.command)).toEqual([
      'add',
      'list',
      'remove <id>',
    ]);
    expect(add.option).toHaveBeenCalledWith(
      'label',
      expect.objectContaining({ demandOption: true, type: 'string' }),
    );
    expect(root.demandCommand).toHaveBeenCalledWith(
      1,
      'You need at least one command before continuing.',
    );

    addPeerController.mockResolvedValue({ record: record(), token: TOKEN });
    listPeerControllers.mockResolvedValue([]);
    removePeerController.mockResolvedValue(record());
    await definitions.find((entry) => entry.command === 'add')!.handler!({
      label: 'voice',
    });
    await definitions.find((entry) => entry.command === 'list')!.handler!({});
    await definitions.find((entry) => entry.command === 'remove <id>')!
      .handler!({ id: 'c_1' });
    expect(addPeerController).toHaveBeenCalledWith('voice');
    expect(listPeerControllers).toHaveBeenCalledOnce();
    expect(removePeerController).toHaveBeenCalledWith('c_1');
  });
});
