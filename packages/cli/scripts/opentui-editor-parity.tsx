/** @jsxImportSource @opentui/react */
/** Native textarea regression; external process behavior has its own PTY gate. （OpenTUI ネイティブのテキスト入力欄の退行検査。外部プロセス（外部エディター）の実挙動は別の PTY ゲートで検査する。） */
// 【補足】このファイルの役割: OpenTUI 版の入力欄（OpenTuiInputPrompt、src/ui/opentui/input-prompt.tsx）が、
// Ink 版と同じキー操作で同じ編集結果になるかをヘッドレス描画で検査するスクリプト。
// scripts/tui-parity/component-parity.sh から `bun packages/cli/scripts/opentui-editor-parity.tsx` で呼ばれる。
// 検査する主な挙動:
//   1. HOME / Ctrl+A（行頭移動）、単語単位の移動（Ctrl/Alt+←→、Meta+b/f）と全角・絵文字を含む文字境界
//   2. Ctrl+K / Ctrl+U（行の削除）と Ctrl+Z / Ctrl+Shift+Z（元に戻す / やり直し）
//   3. Ctrl+P / Ctrl+N: 折り返された長い 1 行では「見た目の行」を先に移動し、先頭に着いてから履歴を呼び出す
//   4. Ctrl+R（履歴の逆方向検索）: 候補の確定・キャンセル、長い候補の省略表示と展開
//   5. Ctrl+X（外部エディターで編集）: 結果の反映と、1 回の undo で外部編集全体を戻せること
// ファイル全体がトップレベル await を使う 1 本の手続きで、失敗時は assert の例外で終了コードが非 0 になる。
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
// 【補足】下の bun:test は Bun でしか存在しないモジュール。Node 向けの tsc ビルドでは型が見つからずエラーになるため、
// 直後の特殊コメント（ts-expect-error）でそのエラーを意図的に抑止している（訳: Bun 専用のネイティブ実行器であり、
// Node のビルドには Bun のグローバル型が無い）。mock.module() でモジュールの差し替えに使う。
// @ts-expect-error Bun-only native runner; no Bun globals in the Node build.
import { mock } from 'bun:test';
import { act } from 'react';
import type { OpenTuiComposerHandle } from '../src/ui/opentui/input-submission.js';
import type { VimBuffer } from '../src/ui/hooks/vim.js';
import { TextareaRenderable, type Renderable } from '@opentui/core';
import { testRender } from '@opentui/react/test-utils';

// 【補足】HOME / QWEN_HOME / QWEN_RUNTIME_DIR を一時ディレクトリ配下に差し替え、ユーザーの実環境
// （~/.qwen の設定や履歴）を読み書きしないようにする。元の値は previousEnv に退避し、最後の finally で戻す。
const scratch = await mkdtemp(join(tmpdir(), 'qwen-native-editor-'));
const here = dirname(fileURLToPath(import.meta.url));
const keys = ['HOME', 'QWEN_HOME', 'QWEN_RUNTIME_DIR'] as const;
const previousEnv = Object.fromEntries(
  keys.map((key) => [key, process.env[key]]),
);
const nodes = (node: Renderable): Renderable[] => [
  node,
  ...node.getChildren().flatMap(nodes),
];
// 【補足】composer / buffer は React の ref と同じ { current } 形のオブジェクト。入力欄コンポーネントが
// 自身の操作用ハンドル（setText 等）と vim 用バッファをここに入れてくれるので、テスト側から直接操作できる。
// submissions には Enter で送信されたテキストが記録される。
let ui: Awaited<ReturnType<typeof testRender>> | undefined;
const submissions: string[] = [];
const composer = { current: null as OpenTuiComposerHandle | null };
const buffer = { current: null as VimBuffer | null };
// 【補足】カーソルを (row 行目, col 文字目) へ移動する補助関数。vim 用バッファの移動 API を流用している。
// `[...str].length` は文字列をコードポイント単位で数える書き方（絵文字のサロゲートペアを 1 文字と数える）。
const moveTo = (row: number, col: number) => {
  const owner = buffer.current!;
  owner.vimMoveToLine(row + 1);
  owner.vimMoveToLineStart();
  if (col >= [...owner.lines[row]].length) owner.vimAppendAtLineEnd();
  else if (col > 0) owner.vimMoveRight(col);
};
// 【補足】longHistory: 検索候補の省略表示（先頭 147 文字 + '...'）を試すための長い履歴。末尾の
// TAIL_SENTINEL が省略時に見えないこと／展開時に見えることで判定する。
// editorOutput: スタブ化した外部エディターが返す編集結果（全角・絵文字入り）。
const longHistory = 'LONG_' + 'abcdef'.repeat(24) + '_TAIL_SENTINEL';
let editorOutput = 'external 甲🙂';
try {
  for (const key of keys) {
    process.env[key] = join(scratch, key.toLowerCase());
    await mkdir(process.env[key]!, { recursive: true });
  }
  // 【補足】依存モジュールのモック。入力欄を import する「前」に差し替える必要があるので、
  // 入力欄はこの後で動的 import している。
  //   - slash-dispatch: スラッシュコマンドの読み込み（Config が必要）を空配列で置き換える
  //   - external-editor: 本物のエディターを起動せず、beforeLaunch コールバックだけ呼んで editorOutput を返す
  mock.module(resolve(here, '../src/ui/opentui/slash-dispatch.js'), () => ({
    loadInteractiveCommands: async () => [],
  }));
  mock.module(resolve(here, '../src/ui/utils/external-editor.js'), () => ({
    editTextInExternalEditor: (
      _text: string,
      options: { beforeLaunch: () => void },
    ) => {
      options.beforeLaunch();
      return editorOutput;
    },
  }));
  const { OpenTuiInputPrompt } = await import(
    '../src/ui/opentui/input-prompt.js'
  );
  await act(async () => {
    ui = await testRender(
      <OpenTuiInputPrompt
        composerHandle={composer}
        vim={{ buffer, handleInput: () => false, enabled: false }}
        userMessages={[longHistory, 'HISTORY_OLD', 'HISTORY_NEW']}
        onSubmit={(text) => {
          submissions.push(text);
          return true;
        }}
      />,
      { width: 40, height: 12, exitOnCtrlC: false },
    );
  });
  assert(ui);
  const setup = ui;
  setup.renderer.start();
  // 【補足】入力操作の共通ラッパー。act() 内で操作を実行し、続けて画面が落ち着くまで待つ。
  // key(): キー名で押下を模擬する。Ctrl+Shift+Z だけは CSI 27;6;122~（modifyOtherKeys 形式。6 = Ctrl+Shift、
  // 122 = 'z' の文字コード）という生のバイト列で送る（pressKey ではこの組み合わせを表現できないため）。
  // type(): 文字列やエスケープシーケンスを端末からの生入力として stdin に流す。
  const input = async (action: () => void | Promise<void>) => {
    await act(async () => {
      await action();
    });
    await act(async () => setup.waitForVisualIdle());
  };
  const key = (name: string, ctrl = false, shift = false) =>
    input(() => {
      if (name === 'z' && ctrl && shift) {
        setup.renderer.stdin.emit('data', Buffer.from('\x1b[27;6;122~'));
      } else setup.mockInput.pressKey(name, { ctrl, shift });
    });
  const type = (text: string) =>
    input(() => {
      setup.renderer.stdin.emit('data', Buffer.from(text));
    });
  const editor = nodes(setup.renderer.root).find(
    (node): node is TextareaRenderable => node instanceof TextareaRenderable,
  );
  assert(editor);
  const reset = (text: string) =>
    input(() => {
      composer.current!.setText(text);
    });

  // 【補足】検査 1: HOME と Ctrl+A を 2 回押しても「現在行の先頭」に留まること（2 回目でバッファ先頭へ飛ばない）。
  for (const home of ['HOME', 'a']) {
    await reset('first\nsecond');
    await key(home, home === 'a');
    await key(home, home === 'a');
    await type('X');
    assert.equal(editor.plainText, 'first\nXsecond');
  }
  // 【補足】単語移動の検査。各要素は [送る入力, 行頭から始めるか, 挿入後に期待するコードポイント位置]。
  //   \x1b[1;5D / \x1b[1;5C = Ctrl+← / Ctrl+→、\x1b[1;3D / \x1b[1;3C = Alt+← / Alt+→、
  //   \x1bb / \x1bf = Meta+b / Meta+f（Emacs 風の単語後退 / 前進）。
  // 移動後に WORD_MARK を入力し、それが期待位置に挿入されたかで、全角文字・絵文字・句読点を含む単語境界を確かめる。
  const mixed = 'alpha,甲乙🙂 beta.gamma\n下一段 zeta';
  for (const [sequence, fromStart, index] of [
    ['\x1b[1;5D', false, 25],
    ['\x1b[1;5D'.repeat(4), false, 20],
    ['\x1b[1;5C', true, 5],
    ['\x1b[1;5C'.repeat(4), true, 10],
    ['\x1b[1;3D'.repeat(2), false, 22],
    ['\x1b[1;3C'.repeat(3), true, 8],
    ['\x1bb'.repeat(4), false, 20],
    ['\x1bf'.repeat(4), true, 10],
  ] as const) {
    await reset(mixed);
    if (fromStart)
      await input(() => {
        moveTo(0, 0);
      });
    await type(sequence);
    await type('WORD_MARK');
    const points = [...mixed];
    assert.equal(
      editor.plainText,
      points.slice(0, index).join('') +
        'WORD_MARK' +
        points.slice(index).join(''),
    );
  }
  // 【補足】検査 2: Ctrl+K（行末まで削除）を 1 行目末尾で、Ctrl+U（行頭まで削除）を 2 行目先頭で押すと、
  // どちらも改行が消えて 'firstsecond' になる。Ctrl+Z で戻り、Ctrl+Shift+Z でやり直し、その後の入力位置も検査する。
  for (const direction of ['k', 'u']) {
    await reset('first\nsecond');
    await input(() =>
      moveTo(direction === 'k' ? 0 : 1, direction === 'k' ? 5 : 0),
    );
    await key(direction, true);
    assert.equal(editor.plainText, 'firstsecond');
    await key('z', true);
    assert.equal(editor.plainText, 'first\nsecond');
    await key('z', true, true);
    await type('X');
    assert.equal(editor.plainText, 'firstXsecond');
  }
  await reset('base');
  await key('ARROW_LEFT');
  await key('BACKSPACE');
  assert.equal(editor.plainText, 'bae');
  await key('z', true);
  assert.equal(editor.plainText, 'base');
  await key('z', true, true);
  assert.equal(editor.plainText, 'bae');

  // A visual row inside one logical line must move before recalling history.
  // 1 つの論理行が折り返されて複数の見た目の行になっている場合、履歴を呼び出す前に、まず見た目の行の間を移動しなければならない。
  // 【補足】e\u0301 は「e + 結合アクセント」で 1 文字に見える書記素クラスター。全角・絵文字と合わせて桁計算の難所を含めている。
  // 流れ: Ctrl+P で本文は変わらずカーソルだけ上へ → 先頭に移ってから Ctrl+P で最新履歴 → 最終行末で Ctrl+N で元の本文へ戻る。
  // 続いて端末サイズを変えても本文が保たれ、HOME を 2 回押しても見た目の行が変わらないことを確かめる。
  const wrapped = '甲🙂e\u0301'.repeat(30) + '尾';
  await reset(wrapped);
  assert(editor.editorView.getTotalVirtualLineCount() > 1);
  const offset = editor.cursorOffset;
  await key('p', true);
  assert.equal(editor.plainText, wrapped);
  assert(editor.cursorOffset < offset);
  await input(() => {
    moveTo(0, 0);
  });
  await key('p', true);
  assert.equal(editor.plainText, 'HISTORY_NEW');
  await input(() => {
    buffer.current!.vimMoveToLastLine();
    buffer.current!.vimAppendAtLineEnd();
  });
  await key('n', true);
  assert.equal(editor.plainText, wrapped);
  for (const [width, height] of [
    [24, 10],
    [80, 20],
  ]) {
    await input(() => setup.resize(width, height));
    assert.equal(editor.plainText, wrapped);
    await key('HOME');
    const row: number = editor.scrollY + editor.visualCursor.visualRow;
    await key('HOME');
    assert.equal(editor.scrollY + editor.visualCursor.visualRow, row);
  }

  // 【補足】検査 4: Ctrl+R の履歴検索。'NEW' で HISTORY_NEW だけが候補に出ることを待ち、
  // Shift+Tab で候補を入力欄に取り込む（まだ送信しない: submissions は空のまま）。続けて入力して Enter で送信。
  // 次に、一致しない検索を ESC で取り消すと、検索前のカーソル位置（'甲🙂' の後）に戻ることを確かめる。
  await reset('NEW');
  await key('r', true);
  await act(async () =>
    setup.waitForFrame(
      (frame) =>
        frame.includes('HISTORY_NEW') && !frame.includes('HISTORY_OLD'),
    ),
  );
  await key('TAB', false, true);
  assert.equal(editor.plainText, 'HISTORY_NEW');
  assert.equal(submissions.length, 0);
  await type('_tail');
  await key('RETURN');
  assert.deepEqual(submissions, ['HISTORY_NEW_tail']);
  await reset('甲🙂tail');
  await input(() => moveTo(0, 2));
  await key('r', true);
  await type('no-match');
  await key('ESCAPE');
  await act(async () => setup.waitForFrame((frame) => !frame.includes('(r:)')));
  await type('X');
  assert.equal(editor.plainText, '甲🙂Xtail');

  await input(() => setup.resize(100, 30));
  await reset('LONG_');
  await key('r', true);
  // 【補足】長い候補の表示検査。candidate() は画面の検索欄 '(r:)' より下で、選択中の候補（'> ' で始まる行）以降を返す。
  // 省略時は「先頭 147 文字 + '...' と展開可能を示す →」、Ctrl/Alt+→ で全文と ← を表示、Ctrl/Alt+← で再び省略される。
  // 展開・省略の操作中も入力欄の本文（'LONG_'）や送信履歴が変わらないことも確かめる。
  // 後半の 'TAIL_SENTINEL' 検索では、一致箇所が末尾にあるので '...' + 末尾 147 文字の形で省略されることを確認する。
  const candidate = () => {
    const rows = setup.captureCharFrame().split('(r:)').at(-1)!.split('\n');
    const start = rows.findIndex((line) => line.trimStart().startsWith('> '));
    assert(start >= 0, 'active search row must be visible');
    return rows.slice(start).join('\n');
  };
  await act(async () =>
    setup.waitForFrame((frame) => {
      const body = frame.split('(r:)').at(-1)!;
      return body.includes('→') && !body.includes('HISTORY_NEW');
    }),
  );
  const collapsed = longHistory.slice(0, 147) + '...';
  const visibleLabel = () =>
    candidate()
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .join('')
      .replace(/^> /, '')
      .replace(/ [←→]/, '');
  assert.equal(visibleLabel(), collapsed);
  assert(!candidate().includes('TAIL_SENTINEL'));
  for (const modifier of [5, 3]) {
    await type(`\x1b[1;${modifier}C`);
    assert(candidate().includes('←'));
    assert.equal(visibleLabel(), longHistory);
    await type(`\x1b[1;${modifier}D`);
    assert(candidate().includes('→'));
    assert.equal(visibleLabel(), collapsed);
    assert.equal(editor.plainText, 'LONG_');
    assert.deepEqual(submissions, ['HISTORY_NEW_tail']);
  }
  await input(() => setup.resize(40, 12));
  assert(candidate().includes('→'));
  assert.equal(visibleLabel(), collapsed);
  await key('ESCAPE');
  await act(async () => setup.waitForFrame((frame) => !frame.includes('(r:)')));
  await reset('TAIL_SENTINEL');
  await key('r', true);
  await act(async () =>
    setup.waitForFrame((frame) => {
      const body = frame.split('(r:)').at(-1)!;
      return body.includes('→') && !body.includes('LONG_');
    }),
  );
  assert.equal(visibleLabel(), '...' + longHistory.slice(-147));
  await key('ESCAPE');
  await act(async () => setup.waitForFrame((frame) => !frame.includes('(r:)')));

  // 【補足】検査 5: Ctrl+X で外部エディター（モック）を起動。戻り値が本文に入り、その後の入力や undo/redo が
  // 期待どおり動くこと、1 回の undo で外部編集全体が戻ること、外部エディターが内容を変えなかった場合は
  // undo 履歴が増えないことを確かめる。
  await reset('original');
  await key('x', true);
  assert.equal(editor.plainText, editorOutput);
  await input(() => setup.resize(40, 12));
  await type('X');
  assert.equal(editor.plainText, `${editorOutput}X`);
  await key('z', true);
  assert.equal(editor.plainText, editorOutput);
  await key('z', true);
  assert.equal(
    editor.plainText,
    'original',
    'one native undo reverses the whole external edit',
  );
  await key('z', true, true);
  assert.equal(editor.plainText, editorOutput);
  await type('Y');
  assert.equal(editor.plainText, `${editorOutput}Y`);
  await key('z', true);
  assert.equal(editor.plainText, editorOutput);
  editorOutput = editor.plainText;
  await key('x', true);
  await key('z', true);
  assert.equal(
    editor.plainText,
    'original',
    'unchanged external output adds no undo entry',
  );
  await type('_after');
  assert.equal(editor.plainText, 'original_after');
} catch (error) {
  // 【補足】失敗時は、原因を調べやすいよう最後の画面内容を出力してから例外を投げ直す。
  // finally ではレンダラーの破棄・一時ディレクトリ削除・環境変数の復元を必ず行う。
  if (ui) console.error(ui.captureCharFrame());
  throw error;
} finally {
  try {
    if (ui) {
      await act(async () => ui!.renderer.destroy());
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
    for (const key of keys) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
  }
}
console.log(
  'PASS: native editing, visual history, search and external-edit undo',
);
