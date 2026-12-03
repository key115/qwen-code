/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: editorUtils.ts のテスト。入力欄の内容などを外部エディター（VS Code、Cursor、vim、nano など）で
// 編集する機能のうち、次の 2 つを検証する。
// - resolveExternalEditor: 設定・環境変数（$VISUAL / $EDITOR）・インストール状況から、起動するエディターと引数を決める。
//   GUI エディターには編集完了まで待たせる --wait を付け、端末エディター（isTerminal: true）は端末を引き渡して起動する。
// - relaunchActiveExternalEditor: GUI エディターで編集中に、閉じてしまったウィンドウを開き直す
//   （contexts/KeypressContext.tsx で入力ロック中に Ctrl+X が押されたときに呼ばれる）。
// openFileInEditor は components/shared/text-buffer.ts などから呼ばれる「ファイルを開いて閉じるまで待つ」本体。
// 実際のプロセスは起動せず、child_process とコアのエディター存在チェックをモックする。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EditorType } from '@qwen-code/core';
import { coreEvents } from '@qwen-code/core';
import { spawn, spawnSync } from 'node:child_process';
import {
  openFileInEditor,
  relaunchActiveExternalEditor,
  resolveExternalEditor,
} from './editorUtils.js';

// 【補足】spawn（非同期でプロセス起動）と spawnSync（同期起動）をモックする。spawnSync は常に正常終了扱い。
vi.mock('node:child_process', () => ({
  spawn: vi.fn(),
  spawnSync: vi.fn(() => ({ error: null, status: 0 })),
}));

// 【補足】vi.hoisted() は中のコードを vi.mock より前に実行させる。vi.mock のファクトリは import より先に動くため、
// そこで参照するモック関数はこの方法で先に作っておく必要がある。vi.fn<(引数) => 戻り値>() で型付きのモックになる。
const { isEditorAvailableMock, commandExistsMock } = vi.hoisted(() => ({
  isEditorAvailableMock: vi.fn<(editor: string | undefined) => boolean>(),
  commandExistsMock: vi.fn<(cmd: string) => boolean>(),
}));

// 【補足】コアの本物を読み込み、エディターの存在確認（isEditorAvailable）とコマンドの存在確認（commandExists）だけを差し替える。
vi.mock('@qwen-code/core', async () => {
  const actual =
    await vi.importActual<typeof import('@qwen-code/core')>(
      '@qwen-code/core',
    );
  return {
    ...actual,
    isEditorAvailable: isEditorAvailableMock,
    commandExists: commandExistsMock,
  };
});

/** Pretend only these editors are installed. `raw` covers vi/nano, which have no EditorType. */
// 指定したエディターだけがインストール済みであると仮定する。
// 対応する EditorType がない vi と nano は raw で扱う。
// 【補足】isEditorAvailable は設定で選べるエディター種別（EditorType）用、commandExists は vi / nano など
// 種別のない生のコマンド名用。テストごとにこの関数で「どのエディターが入っている環境か」を作る。
function installed(editors: EditorType[] = [], raw: string[] = []) {
  const set = new Set<string>(editors);
  const rawSet = new Set(raw);
  isEditorAvailableMock.mockImplementation((editor) => set.has(editor ?? ''));
  commandExistsMock.mockImplementation((cmd) => rawSet.has(cmd));
}

// 【補足】判定に影響する環境変数。テストを実行するマシンの設定に左右されないよう、各テストの前に消して後で戻す。
const EDITOR_ENV_KEYS = [
  'EDITOR',
  'VISUAL',
  'VSCODE_GIT_ASKPASS_NODE',
  'VSCODE_GIT_ASKPASS_MAIN',
] as const;

// 【補足】エディターの選び方の優先順位は「設定で指定したエディター → $VISUAL → $EDITOR → 自動検出（probing）」。
describe('resolveExternalEditor', () => {
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = {};
    for (const key of EDITOR_ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    installed();
  });

  afterEach(() => {
    for (const key of EDITOR_ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    vi.restoreAllMocks();
  });

  // 【補足】設定で選んだエディターの扱い。vim には -i NONE（viminfo を読み書きしない）を付ける。
  describe('preferred editor', () => {
    it('uses the preferred editor and marks a GUI editor as non-terminal', () => {
      installed(['cursor']);
      expect(resolveExternalEditor('cursor')).toEqual({
        executable: 'cursor',
        args: ['--wait'],
        isTerminal: false,
        displayName: 'Cursor',
      });
    });

    it('passes -i NONE to vim to skip the viminfo file', () => {
      installed(['vim']);
      expect(resolveExternalEditor('vim')).toEqual({
        executable: 'vim',
        args: ['-i', 'NONE'],
        isTerminal: true,
        displayName: 'Vim',
      });
    });

    it('falls through when the preferred editor is not installed', () => {
      // zed configured but absent; code is what is actually on the machine.
      // 設定された zed は存在せず、このマシンに実際に入っているのは code。
      installed(['vscode']);
      expect(resolveExternalEditor('zed')).toMatchObject({
        executable: 'code',
        isTerminal: false,
      });
    });
  });

  // 【補足】環境変数で指定されたエディターの扱い。値はコマンド名でもフルパスでも引数付き（"code -w"）でもよいので、
  // パスの一部ではなく実行ファイル名（basename）で種類を判定する必要がある。
  describe('$VISUAL / $EDITOR', () => {
    it('prefers VISUAL over EDITOR', () => {
      process.env['VISUAL'] = 'nano';
      process.env['EDITOR'] = 'vim';
      expect(resolveExternalEditor()).toMatchObject({ executable: 'nano' });
    });

    it('does not mistake a path containing "code" for a GUI editor', () => {
      // The substring-matching bug: /home/me/code/bin/nvim contains "code",
      // gets --wait, and exits immediately.
      // 部分文字列で照合していた不具合。
      // /home/me/code/bin/nvim に「code」が含まれるため --wait が渡され、すぐに終了していた。
      process.env['EDITOR'] = '/home/me/code/bin/nvim';
      expect(resolveExternalEditor()).toEqual({
        executable: '/home/me/code/bin/nvim',
        args: ['-i', 'NONE'],
        isTerminal: true,
        displayName: 'nvim',
      });
    });

    // 【補足】ディレクトリ名に "vi" を含んでいても、実行ファイル名が nano なら vim 用の引数を付けない。
    it('does not pass -i NONE to a nano living under a "vi" directory', () => {
      // nano's -i is autoindent and NONE would become a second file to open.
      // nano の -i は自動インデントを指定する。
      // NONE は、新たに開く 2 番目のファイルとして扱われてしまう。
      process.env['EDITOR'] = '/home/vi/bin/nano';
      expect(resolveExternalEditor()).toEqual({
        executable: '/home/vi/bin/nano',
        args: [],
        isTerminal: true,
        displayName: 'nano',
      });
    });

    // 【補足】GUI エディターは起動するとすぐ戻ってしまうため、編集完了まで待つ --wait が必要。付け忘れると編集前に終わってしまう。
    it('adds --wait to a GUI editor that lacks it', () => {
      process.env['EDITOR'] = 'code';
      expect(resolveExternalEditor()).toEqual({
        executable: 'code',
        args: ['--wait'],
        isTerminal: false,
        displayName: 'code',
      });
    });

    it('does not duplicate a wait flag the user already supplied', () => {
      process.env['EDITOR'] = 'code -w';
      expect(resolveExternalEditor()).toMatchObject({ args: ['-w'] });
    });

    it('uses -w for sublime', () => {
      process.env['EDITOR'] = 'subl';
      expect(resolveExternalEditor()).toMatchObject({ args: ['-w'] });
    });

    it('does not inject --wait into editors that do not support it', () => {
      // notepad/gedit are GUI apps but reject --wait, which would turn a launch
      // into an instant non-zero exit — the same failure this issue is about.
      // notepad と gedit は GUI アプリだが --wait は受け付けない。
      // 渡すと起動直後に非ゼロのコードで終了し、この問題と同じ失敗が起きる。
      for (const name of ['notepad', 'notepad++', 'gedit']) {
        process.env['EDITOR'] = name;
        expect(resolveExternalEditor()).toMatchObject({ args: [] });
      }
    });

    // 【補足】知らないコマンドは端末エディターとして扱う（端末を引き渡して起動し、終了まで待つ安全側の扱い）。
    it('treats an unknown command as a terminal editor', () => {
      process.env['EDITOR'] = '/usr/local/bin/my-editor-wrapper';
      expect(resolveExternalEditor()).toMatchObject({
        args: [],
        isTerminal: true,
      });
    });

    // 【補足】空白だけの EDITOR は未設定とみなし、自動検出に進む。
    it('ignores an empty EDITOR and falls through to probing', () => {
      process.env['EDITOR'] = '   ';
      installed(['vscode']);
      expect(resolveExternalEditor()).toMatchObject({ executable: 'code' });
    });
  });

  // 【補足】設定も環境変数もないときの自動検出。優先順位は「今動いている IDE（askpass のパスで判定）→ GUI エディター →
  // vim → vi → nano →（Windows なら）notepad」。
  // VSCODE_GIT_ASKPASS_* は VS Code 系 IDE の統合端末で設定される環境変数で、そのパスから Cursor や Windsurf を見分ける。
  describe('probing', () => {
    it('prefers the host IDE reported by the askpass path over VS Code', () => {
      // Cursor's integrated terminal: TERM_PROGRAM is 'vscode' and
      // CURSOR_TRACE_ID is unset, so only the askpass path identifies it.
      // Cursor の統合端末では TERM_PROGRAM が 'vscode' で CURSOR_TRACE_ID は未設定になるため、askpass のパスだけが識別の手掛かりになる。
      process.env['VSCODE_GIT_ASKPASS_NODE'] =
        '/Applications/Cursor.app/Contents/Frameworks/Cursor Helper.app/Contents/MacOS/Cursor Helper';
      installed(['vscode','cursor','vim']);
      expect(resolveExternalEditor()).toEqual({
        executable: 'cursor',
        args: ['--wait'],
        isTerminal: false,
        displayName: 'Cursor',
      });
    });

    it('recognises Windsurf from the askpass path', () => {
      process.env['VSCODE_GIT_ASKPASS_MAIN'] =
        '/Applications/Windsurf.app/Contents/Resources/app/extensions/git/dist/askpass-main.js';
      installed(['vscode','windsurf']);
      expect(resolveExternalEditor()).toMatchObject({
        executable: 'windsurf',
      });
    });

    it('picks a GUI editor over vim when both are installed', () => {
      // The bug: falling back to vi forces the terminal handoff, which is the
      // path that breaks. A GUI editor needs no handoff at all.
      // vi に切り替えると、不具合のある端末の引き渡し経路を強制してしまう。
      // GUI エディターには端末を引き渡す必要がない。
      installed(['vscode','vim']);
      expect(resolveExternalEditor()).toMatchObject({
        executable: 'code',
        isTerminal: false,
      });
    });

    it('falls back to vim when no GUI editor is installed', () => {
      installed(['vim']);
      expect(resolveExternalEditor()).toEqual({
        executable: 'vim',
        args: ['-i', 'NONE'],
        isTerminal: true,
        displayName: 'Vim',
      });
    });

    it('falls back to vi on a box that has vi but not vim', () => {
      // editorCommands.vim only lists 'vim', so the EditorType probe misses a
      // minimal SSH target that ships vi. Without this tail it reports "no
      // editor available" while a usable one sits on PATH.
      // editorCommands.vim には 'vim' しかなく、EditorType の検出では vi だけが入った最小限の SSH 環境を見落とす。
      // 末尾の照合がなければ、PATH 上に使えるエディターがあっても「no editor available」と報告する。
      installed([], ['vi']);
      expect(resolveExternalEditor()).toEqual({
        executable: 'vi',
        args: ['-i', 'NONE'],
        isTerminal: true,
        displayName: 'vi',
      });
    });

    it('falls back to nano when neither vim nor vi exist', () => {
      installed([], ['nano']);
      expect(resolveExternalEditor()).toMatchObject({
        executable: 'nano',
        args: [],
        isTerminal: true,
      });
    });

    // 【補足】何もない環境（ここでは macOS を装う）では undefined を返し、呼び出し側が「エディターがない」と通知する。
    // process.platform を一時的に書き換え、try/finally で必ず元に戻す。
    it('returns undefined when nothing is available', () => {
      const platform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      try {
        expect(resolveExternalEditor()).toBeUndefined();
      } finally {
        Object.defineProperty(process, 'platform', { value: platform });
      }
    });

    // 【補足】Windows には notepad が必ずあるので、最後の手段として使う。
    it('falls back to notepad on win32 when nothing is available', () => {
      const platform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      try {
        expect(resolveExternalEditor()).toMatchObject({
          executable: 'notepad',
          isTerminal: false,
        });
      } finally {
        Object.defineProperty(process, 'platform', { value: platform });
      }
    });
  });
});

/** A stand-in for a spawned editor whose lifecycle the test drives. */
// テストから起動・終了を制御できる、起動済みエディターの代替実装。
// 【補足】spawn が返す ChildProcess の偽物。on('close' | 'error', cb) で登録されたハンドラーを保存し、
// テストから close(終了コード) / fail(エラー) を呼んでプロセスの終了や起動失敗を好きなタイミングで再現する。
// `as never` は TypeScript の型チェックを通すためのキャストで、実行時には影響しない。
function fakeChild() {
  const handlers = new Map<string, (arg: never) => void>();
  return {
    child: {
      stderr: { on: vi.fn() },
      on: vi.fn((event: string, cb: (arg: never) => void) => {
        handlers.set(event, cb);
      }),
    },
    close: (status: number) => handlers.get('close')?.(status as never),
    fail: (err: Error) => handlers.get('error')?.(err as never),
  };
}

// 【補足】GUI エディターで編集中に、ユーザーがウィンドウを閉じてしまった場合などに同じファイルを開き直す機能のテスト。
// 編集中は CLI の入力がロックされている（エディターでの編集と端末への入力が混ざらないようにするため）。
describe('relaunchActiveExternalEditor', () => {
  const spawnMock = vi.mocked(spawn);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(spawnSync).mockReturnValue({
      error: null,
      status: 0,
    } as unknown as ReturnType<typeof spawnSync>);
    installed(['cursor', 'vim']);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Starts a GUI session and hands back the control to end it. */
  // GUI セッションを開始し、それを終了するための手段を返す。
  // 【補足】openFileInEditor の Promise（finished）は await せず保持し、各テストの最後に editor.close(0) で終わらせてから待つ。
  function startGuiSession() {
    const editor = fakeChild();
    spawnMock.mockReturnValueOnce(
      editor.child as unknown as ReturnType<typeof spawn>,
    );
    // Synchronous up to its internal await, so the session slot is populated
    // and the editor spawned by the time this returns.
    // 内部の await に到達するまでは同期的に動くため、呼び出しから戻る時点でセッションの枠には値が入り、エディターも起動している。
    const finished = openFileInEditor('/tmp/buffer.md', null, undefined, 'cursor');
    return { editor, finished };
  }

  // 【補足】再起動では 2 回目の spawn が同じエディター・同じ引数・同じファイルで呼ばれる。
  // stdio の 'ignore' は子プロセスの入出力を CLI の端末につながないという指定（GUI なので端末は不要。stderr だけはエラー収集用に pipe）。
  it('reopens the same file in the same editor', async () => {
    const { editor, finished } = startGuiSession();
    spawnMock.mockReturnValueOnce(
      fakeChild().child as unknown as ReturnType<typeof spawn>,
    );

    relaunchActiveExternalEditor();

    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(spawnMock).toHaveBeenLastCalledWith(
      'cursor',
      ['--wait', '/tmp/buffer.md'],
      expect.objectContaining({ stdio: ['ignore', 'ignore', 'pipe'] }),
    );

    editor.close(0);
    await finished;
  });

  it('emits no editor events, which would fail the input gate open', async () => {
    // The gate unlocks on ANY Closed event. A relaunch that emitted its own
    // pair would release it while the first editor is still on screen, which
    // is the echo bug the gate exists to prevent.
    // Closed イベントはどれを受け取っても入力ロックを解除する。
    // 再起動時にも独立した開始・終了のイベントを発行すると、最初のエディターが画面に残ったままロックが外れ、入力が重複して現れる。
    // ロックはこの不具合を防ぐためにある。
    const { editor, finished } = startGuiSession();
    const emitSpy = vi.spyOn(coreEvents, 'emit');
    spawnMock.mockReturnValueOnce(
      fakeChild().child as unknown as ReturnType<typeof spawn>,
    );

    relaunchActiveExternalEditor();

    expect(emitSpy).not.toHaveBeenCalled();

    editor.close(0);
    await finished;
  });

  // 【補足】編集中のセッションがなければ何もしない。
  it('does nothing when no editor session is live', () => {
    relaunchActiveExternalEditor();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  // 【補足】編集が終わった後に呼ばれても、終了済みのセッションを開き直さない。
  it('does nothing once the session has ended', async () => {
    const { editor, finished } = startGuiSession();
    editor.close(0);
    await finished;
    spawnMock.mockClear();

    relaunchActiveExternalEditor();

    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('surfaces a failed relaunch once, without rejecting', async () => {
    // Nothing awaits this call — it runs inside the keypress pipeline — so a
    // launch failure has to be reported, never thrown.
    // この呼び出しはキー入力の処理内で実行され、完了を待つ処理がない。
    // 起動失敗は例外を投げずに報告する必要がある。
    const feedbackSpy = vi
      .spyOn(coreEvents, 'emitFeedback')
      .mockImplementation(() => {});
    const { editor, finished } = startGuiSession();
    const relaunched = fakeChild();
    spawnMock.mockReturnValueOnce(
      relaunched.child as unknown as ReturnType<typeof spawn>,
    );

    expect(() => relaunchActiveExternalEditor()).not.toThrow();
    relaunched.fail(new Error('ENOENT'));

    expect(feedbackSpy).toHaveBeenCalledTimes(1);
    expect(feedbackSpy).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('Failed to reopen Cursor'),
      expect.any(Error),
    );

    editor.close(0);
    await finished;
  });

  it('only logs when the reopened window exits non-zero', async () => {
    // That just means this extra window was dismissed; the session's own child
    // is what reports real failures.
    // 単に追加のウィンドウが閉じられたことを示す。
    // 実際の失敗を報告するのはセッション自身の子プロセス。
    const feedbackSpy = vi
      .spyOn(coreEvents, 'emitFeedback')
      .mockImplementation(() => {});
    const { editor, finished } = startGuiSession();
    const relaunched = fakeChild();
    spawnMock.mockReturnValueOnce(
      relaunched.child as unknown as ReturnType<typeof spawn>,
    );

    relaunchActiveExternalEditor();
    relaunched.close(1);

    expect(feedbackSpy).not.toHaveBeenCalled();

    editor.close(0);
    await finished;
  });

  it('swallows a synchronous spawn throw', async () => {
    // This runs inside internal_eventEmitter.emit('input', ...), which
    // re-throws listener exceptions — an uncaught crash in exactly the state
    // this feature exists to make survivable. spawn throws synchronously on a
    // malformed executable, which $EDITOR can supply.
    // この処理は internal_eventEmitter.emit('input', ...) の内側で実行され、リスナーの例外は再送出される。
    // 例外を捕捉しないと、まさにこの機能が継続できるようにした状態で異常終了してしまう。
    // $EDITOR に不正な実行ファイルが指定された場合、spawn は同期的に例外を投げる。
    const { editor, finished } = startGuiSession();
    spawnMock.mockImplementationOnce(() => {
      throw new TypeError('ERR_INVALID_ARG_TYPE');
    });

    expect(() => relaunchActiveExternalEditor()).not.toThrow();

    editor.close(0);
    await finished;
  });

  // 【補足】端末エディター（vim）の場合は再起動の対象となるセッションを記録しない。
  it('records no session for a terminal editor, so there is nothing to reopen', async () => {
    // The terminal path suspends stdin outright; no key can reach the gate.
    // 端末エディターの経路では標準入力を完全に一時停止するため、入力制限の判定までキーが届かない。
    await openFileInEditor('/tmp/buffer.md', null, undefined, 'vim');
    spawnMock.mockClear();

    relaunchActiveExternalEditor();

    expect(spawnMock).not.toHaveBeenCalled();
  });
});
