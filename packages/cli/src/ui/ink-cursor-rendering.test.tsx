/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 端末 UI ライブラリ Ink（React で CLI 画面を描くライブラリ。
// このリポジトリでは patches/ink+7.0.3.patch で手を加えた版を使用）が、入力欄のハードウェアカーソル
// （端末が実際に点滅表示するカーソル）を正しい位置に出し直せるかを検証する結合テスト。
// 入力欄（ui/components/BaseTextInput.tsx）は useCursor().setCursorPosition() でカーソル位置を Ink に伝え、
// Ink は画面を書き出すたびに末尾へ「カーソルを上へ N 行・X 列へ移動・カーソル表示」という
// ANSI エスケープシーケンスを付ける。この位置がずれると、日本語 IME の変換候補が別の場所に出るなどの不具合になる。
// 検証の観点:
// 1. 入力欄以外（兄弟コンポーネントや Static 出力）だけが更新されても、カーソル位置が出し直される
// 2. 全画面モード（出力行数 >= 端末行数）では末尾改行が無いぶん、上移動量が 1 行少なくなる
// 3. カーソルの持ち主が消えた/非表示にした後は、カーソルを復活させない
// 4. 出力が変わらなければ何も書き込まない
// describe.each で incrementalRendering（差分だけ書き換える描画方式）の false/true 両方に同じテストを流す。
import { act, useRef, useState, type ReactNode } from 'react';
import ansiEscapes from 'ansi-escapes';
import {
  Box,
  render,
  Static,
  Text,
  type DOMElement,
  type Instance,
  useBoxMetrics,
  useCursor,
} from 'ink';
import { afterEach, describe, expect, it } from 'vitest';
import { getPhysicalCursorPosition } from './components/BaseTextInput.js';

const SHOW_CURSOR = '\u001B[?25h';
// 【補足】SHOW_CURSOR はカーソルを表示する ANSI エスケープシーケンス（DECTCEM の \e[?25h）。
// mountedApps は描画中の Ink アプリを記録し、テストが途中で失敗しても afterEach で確実にアンマウントするためのもの
// （残すと次のテストの出力に混ざったり、タイマーが残ってテストが終わらなくなる）。
const mountedApps = new Set<Instance>();

afterEach(async () => {
  for (const app of mountedApps) {
    await act(async () => {
      app.unmount();
    });
    await app.waitUntilRenderFlush();
  }
  mountedApps.clear();
});

// 【補足】本物の端末の代わりに使う疑似 stdout を作る。
// Object.create(process.stdout, {...}) で process.stdout をプロトタイプに持つオブジェクトを作り、
// columns/rows/isTTY/write だけを上書きする（Java でいう匿名サブクラスで一部メソッドをオーバーライドする感覚）。
// isTTY: true にしないと Ink が「端末ではない」と判断してカーソル制御を出力しないため必須。
// write は書かれた文字列を chunks に溜めるだけで、read() で連結して取り出し、reset() で空にする。
// rows を小さくすると、出力が端末の高さを超える「全画面モード（fullscreen）」の挙動を再現できる。
function createTestStdout(rows = 24): {
  stdout: NodeJS.WriteStream;
  read: () => string;
  reset: () => void;
} {
  let chunks: string[] = [];
  const stdout = Object.create(process.stdout, {
    columns: { value: 80 },
    rows: { value: rows },
    isTTY: { value: true },
    write: {
      value(
        chunk: string | Uint8Array,
        encodingOrCallback?: BufferEncoding | (() => void),
        callback?: () => void,
      ) {
        chunks.push(String(chunk));
        const done =
          typeof encodingOrCallback === 'function'
            ? encodingOrCallback
            : callback;
        done?.();
        return true;
      },
    },
  }) as NodeJS.WriteStream;

  return {
    stdout,
    read: () => chunks.join(''),
    reset: () => {
      chunks = [];
    },
  };
}

// 【補足】Ink がフレーム末尾に付けるはずのカーソル制御文字列を組み立てる。
// 「visibleLines 行ぶん上へ戻る → x 列目へ移動 → カーソル表示」の順。
// 通常モードでは出力の最後に改行があり、端末のカーソルは最終行の「次の行」にいる。
// そのため y=0（先頭行）へ戻るには表示行数ぶん（visibleLines）上へ移動する。
function expectedCursorSuffix(visibleLines: number, x = 2): string {
  return (
    ansiEscapes.cursorUp(visibleLines) + ansiEscapes.cursorTo(x) + SHOW_CURSOR
  );
}

// 【補足】Ink アプリを描画（render）し、最初のフレームが stdout に書き出されるまで待つヘルパー。
// act() は React の状態更新・副作用をまとめて処理させるテスト用関数。
// maxFps: 1_000 で描画の間引きをほぼ無くし、patchConsole: false で console 出力の横取りを止めてテスト出力を汚さない。
// `let app!: Instance;` の `!` は「代入前に使われないことを保証する」という TypeScript への宣言（明確な代入アサーション）。
async function mount(
  node: ReactNode,
  stdout: NodeJS.WriteStream,
  incrementalRendering: boolean,
): Promise<Instance> {
  let app!: Instance;
  await act(async () => {
    app = render(node, {
      stdout,
      interactive: true,
      incrementalRendering,
      maxFps: 1_000,
      patchConsole: false,
    });
  });
  mountedApps.add(app);
  await app.waitUntilRenderFlush();
  return app;
}

// 【補足】状態更新関数（setState を呼ぶクロージャ）を act() 内で実行し、その結果の描画が書き出されるまで待つ。
async function updateAndFlush(
  app: Instance,
  update: () => void,
): Promise<void> {
  await act(async () => {
    update();
  });
  await app.waitUntilRenderFlush();
}

async function unmount(app: Instance): Promise<void> {
  await act(async () => {
    app.unmount();
  });
  await app.waitUntilRenderFlush();
  mountedApps.delete(app);
}

// 【補足】実際の入力欄と同じく getPhysicalCursorPosition()（BaseTextInput.tsx）で「遅延評価のカーソル座標」を渡すコンポーネント。
// 返される座標は x/y が getter になっており、Ink がレイアウト計算（Yoga）を終えてから読んだ時点の
// 絶対位置で計算される。そのため上にある要素の行数が変わっても、正しい行を指せるかを検証できる。
// Box 内の 1 行目が "border"、2 行目が "input" で、カーソルは "input" 行（Box 先頭 + 1 行）の prefixWidth=2 列目を指す。
function LazyCursorOwner() {
  const ref = useRef<DOMElement | null>(null);
  const { hasMeasured } = useBoxMetrics(ref);
  useCursor().setCursorPosition(
    getPhysicalCursorPosition(ref.current, {
      hasMeasured,
      showCursor: true,
      cursorVisualRow: 0,
      cursorVisualCol: 0,
      scrollVisualRow: 0,
      linesToRender: [''],
      prefixWidth: 2,
    }),
  );
  return (
    <Box ref={ref} flexDirection="column">
      <Text>border</Text>
      <Text>input</Text>
    </Box>
  );
}

describe.each([false, true])(
  'Ink cursor rendering (incrementalRendering: %s)',
  (incrementalRendering) => {
    // 【補足】カーソルの持ち主（CursorOwner）は再描画されず、兄弟の Footer だけが 1 行 → 2 行に増えた場合でも、
    // Ink がカーソル位置を出し直す（reassert）ことを確認する。
    // cursorRenderCount が 1 のままなのは「CursorOwner が再レンダーされていない」ことの確認。
    // 更新後は input + footer-a + footer-b の 3 行なので、上へ 3 行戻るシーケンスが出るはず。
    it('reasserts the cursor after a sibling-only update', async () => {
      const capture = createTestStdout();
      let updateFooter!: () => void;
      let cursorRenderCount = 0;

      function CursorOwner() {
        cursorRenderCount++;
        useCursor().setCursorPosition({ x: 2, y: 0 });
        return <Text>input</Text>;
      }

      function Footer() {
        const [multiline, setMultiline] = useState(false);
        updateFooter = () => setMultiline(true);
        return <Text>{multiline ? 'footer-a\nfooter-b' : 'footer'}</Text>;
      }

      const app = await mount(
        <Box flexDirection="column">
          <CursorOwner />
          <Footer />
        </Box>,
        capture.stdout,
        incrementalRendering,
      );
      expect(cursorRenderCount).toBe(1);
      capture.reset();

      await updateAndFlush(app, updateFooter);

      expect(cursorRenderCount).toBe(1);
      expect(capture.read()).toContain(expectedCursorSuffix(3));
      await unmount(app);
    });

    // 【補足】遅延評価の座標（getter）が、出力を 1 回書き出すごとにちょうど 1 回だけ読まれることを確認する。
    // getter はレイアウト計算を伴うため、何度も読まれると無駄が多く、逆に読まれなければ古い座標のままになる。
    it('resolves lazy cursor coordinates once per output flush', async () => {
      const capture = createTestStdout();
      let updateFooter!: () => void;
      let xReads = 0;
      let yReads = 0;
      let cursorRenderCount = 0;

      function CursorOwner() {
        cursorRenderCount++;
        const position = useRef({
          get x() {
            xReads++;
            return 2;
          },
          get y() {
            yReads++;
            return 0;
          },
        }).current;
        useCursor().setCursorPosition(position);
        return <Text>input</Text>;
      }

      function Footer() {
        const [version, setVersion] = useState(0);
        updateFooter = () => setVersion((value) => value + 1);
        return <Text>footer-{version}</Text>;
      }

      const app = await mount(
        <Box flexDirection="column">
          <CursorOwner />
          <Footer />
        </Box>,
        capture.stdout,
        incrementalRendering,
      );
      expect(cursorRenderCount).toBe(1);
      xReads = 0;
      yReads = 0;

      await updateAndFlush(app, updateFooter);

      expect(xReads).toBe(1);
      expect(yReads).toBe(1);
      expect(cursorRenderCount).toBe(1);
      xReads = 0;
      yReads = 0;

      await updateAndFlush(app, updateFooter);

      expect(xReads).toBe(1);
      expect(yReads).toBe(1);
      expect(cursorRenderCount).toBe(1);
      await unmount(app);
    });

    // 【補足】<Static> は一度書いたら二度と書き換えない領域（会話履歴など）を出力する Ink の部品。
    // Static に項目が追加されて画面上部に履歴が流れた後も、入力欄のカーソルが出し直されることを確認する。
    it('reasserts the cursor after Static output is appended', async () => {
      const capture = createTestStdout();
      let appendStatic!: () => void;
      let cursorRenderCount = 0;

      function CursorOwner() {
        cursorRenderCount++;
        useCursor().setCursorPosition({ x: 2, y: 0 });
        return <Text>input</Text>;
      }

      function StaticOutput() {
        const [items, setItems] = useState<string[]>([]);
        appendStatic = () => setItems(['done']);
        return (
          <Static items={items}>
            {(item) => <Text key={item}>{item}</Text>}
          </Static>
        );
      }

      const app = await mount(
        <>
          <StaticOutput />
          <Box flexDirection="column">
            <CursorOwner />
            <Text>footer</Text>
          </Box>
        </>,
        capture.stdout,
        incrementalRendering,
      );
      expect(cursorRenderCount).toBe(1);
      capture.reset();

      await updateAndFlush(app, appendStatic);

      expect(cursorRenderCount).toBe(1);
      expect(capture.read()).toContain('done');
      expect(capture.read()).toContain(expectedCursorSuffix(2));
      await unmount(app);
    });

    // 【補足】端末の高さを 2 行にし、Footer が 2 行になって出力（3 行）が端末を超えると、Ink は画面全体を
    // 消去（clearTerminal）して描き直す。その場合もカーソル位置が正しく出し直されることを確認する。
    it('reasserts the cursor after a fullscreen clear and sync', async () => {
      const capture = createTestStdout(2);
      let updateFooter!: () => void;
      let cursorRenderCount = 0;

      function CursorOwner() {
        cursorRenderCount++;
        useCursor().setCursorPosition({ x: 2, y: 0 });
        return <Text>input</Text>;
      }

      function Footer() {
        const [multiline, setMultiline] = useState(false);
        updateFooter = () => setMultiline(true);
        return <Text>{multiline ? 'footer-a\nfooter-b' : 'footer'}</Text>;
      }

      const app = await mount(
        <Box flexDirection="column">
          <CursorOwner />
          <Footer />
        </Box>,
        capture.stdout,
        incrementalRendering,
      );
      expect(cursorRenderCount).toBe(1);
      capture.reset();

      await updateAndFlush(app, updateFooter);

      expect(cursorRenderCount).toBe(1);
      expect(capture.read()).toContain(ansiEscapes.clearTerminal);
      // Fullscreen mode (output >= terminal rows) omits the trailing newline,
      // so the cursor starts one line higher: moveUp = visibleLines - 1 - y.
      // 全画面モード（出力行数 >= 端末行数）では末尾の改行が省かれるため、
      // カーソルの開始位置が 1 行上になる: 上移動量 moveUp = visibleLines - 1 - y。
      // 【補足】出力は input / footer-a / footer-b の 3 行（端末は 2 行）なので moveUp = 3 - 1 - 0 = 2。
      // 末尾改行がある通常モードの計算（3 行戻る）ではなく cursorUp(2) になることを確認している。
      expect(capture.read()).toContain(expectedCursorSuffix(2));
      await unmount(app);
    });

    // 【補足】上の History が 2 行 → 1 行に縮み、全画面モード（端末 6 行に対し出力 6 行）から通常モード
    // （出力 5 行 + 末尾改行）に戻った直後に、遅延評価カーソルが正しい行を指すかを確認する。
    // 通常モードに戻ったので、末尾改行ぶんを含めて上へ 3 行（footer-b, footer-a, input）戻るのが正しく、
    // 全画面のままの計算（2 行）が使われていないことを not.toContain で確かめている。
    it('positions a lazy cursor after content above it shrinks out of fullscreen', async () => {
      const capture = createTestStdout(6);
      let shrinkHistory!: () => void;

      function History() {
        const [multiline, setMultiline] = useState(true);
        shrinkHistory = () => setMultiline(false);
        return <Text>{multiline ? 'history-a\nhistory-b' : 'history'}</Text>;
      }

      const app = await mount(
        <Box flexDirection="column">
          <History />
          <LazyCursorOwner />
          <Text>{'footer-a\nfooter-b'}</Text>
        </Box>,
        capture.stdout,
        incrementalRendering,
      );
      capture.reset();

      await updateAndFlush(app, shrinkHistory);

      const output = capture.read();
      expect(output).toContain(ansiEscapes.clearTerminal);
      expect(output).not.toContain(
        'history\nborder\ninput\nfooter-a\nfooter-b\n' +
          expectedCursorSuffix(2),
      );
      expect(output).toContain(
        'history\nborder\ninput\nfooter-a\nfooter-b\n' +
          expectedCursorSuffix(3),
      );
      await unmount(app);
    });

    it('positions the hardware cursor at the correct row in fullscreen (y > 0)', async () => {
      // Regression test for QwenLM/qwen-code#7980: in fullscreen mode the
      // output has no trailing newline, so the terminal cursor sits ON the
      // last line rather than one past it. buildCursorSuffix must account
      // for this, otherwise the hardware cursor lands one row too high.
      // QwenLM/qwen-code#7980 の回帰テスト: 全画面モードでは出力に末尾改行が無いため、端末のカーソルは
      // 最終行の「次の行」ではなく最終行の「上」に留まる。buildCursorSuffix はこれを考慮しないと、
      // ハードウェアカーソルが 1 行上にずれて表示されてしまう。
      const capture = createTestStdout(3);

      function CursorOwner() {
        // y=1 — the second row of the 3-line output. With the old bug the
        // escape sequence would move the cursor to y=0 instead.
        // y=1 — 3 行の出力の 2 行目。修正前のバグでは、エスケープシーケンスがカーソルを y=0 に移動させていた。
        useCursor().setCursorPosition({ x: 2, y: 1 });
        return <Text>input</Text>;
      }

      const app = await mount(
        <Box flexDirection="column">
          <CursorOwner />
          <Text>{'mid\nbottom'}</Text>
        </Box>,
        capture.stdout,
        incrementalRendering,
      );

      // 3 visible lines, fullscreen (3 >= 3 rows), no trailing \n.
      // Terminal cursor after write: line 2. Target: y=1.
      // Correct moveUp = 2 - 1 = 1.
      // 表示行は 3 行で全画面（3 >= 端末 3 行）、末尾 \n なし。
      // 書き出し直後の端末カーソルは 2 行目（0 始まり）にあり、目標は y=1。
      // 正しい上移動量 moveUp = 2 - 1 = 1。
      const output = capture.read();
      expect(output).toContain(
        ansiEscapes.cursorUp(1) + ansiEscapes.cursorTo(2) + SHOW_CURSOR,
      );
      // The buggy value would have been cursorUp(2) — verify it's absent.
      // バグがあった場合の値 cursorUp(2) が含まれないことを確認する。
      expect(output).not.toContain(
        ansiEscapes.cursorUp(2) + ansiEscapes.cursorTo(2) + SHOW_CURSOR,
      );
      await unmount(app);
    });

    // 【補足】文字は変わらずカーソル位置（x: 2 → 4）だけが変わった場合でも、
    // 「出力が同じだから書かない」と省略されず、新しいカーソル位置が書き出されることを確認する。
    it('preserves cursor-only position updates', async () => {
      const capture = createTestStdout();
      let moveCursor!: () => void;

      function CursorOwner() {
        const [x, setX] = useState(2);
        moveCursor = () => setX(4);
        useCursor().setCursorPosition({ x, y: 0 });
        return <Text>input</Text>;
      }

      const app = await mount(
        <Box flexDirection="column">
          <CursorOwner />
          <Text>footer</Text>
        </Box>,
        capture.stdout,
        incrementalRendering,
      );
      capture.reset();

      await updateAndFlush(app, moveCursor);

      expect(capture.read()).toContain(expectedCursorSuffix(2, 4));
      await unmount(app);
    });

    // 【補足】上と同じ「カーソル位置のみの更新」を全画面モード（端末 2 行）で確認する。
    it('preserves cursor-only position updates in fullscreen', async () => {
      const capture = createTestStdout(2);
      let moveCursor!: () => void;

      function CursorOwner() {
        const [x, setX] = useState(2);
        moveCursor = () => setX(4);
        useCursor().setCursorPosition({ x, y: 0 });
        return <Text>input</Text>;
      }

      const app = await mount(
        <Box flexDirection="column">
          <CursorOwner />
          <Text>footer</Text>
        </Box>,
        capture.stdout,
        incrementalRendering,
      );
      capture.reset();

      await updateAndFlush(app, moveCursor);

      // Fullscreen (2 lines >= 2 rows): no trailing newline, so
      // moveUp = (visibleLines - 1) - y = 1, not visibleLines - y = 2.
      // 全画面（2 行 >= 端末 2 行）では末尾改行が無いため、
      // moveUp = (visibleLines - 1) - y = 1 となる。visibleLines - y = 2 ではない。
      const output = capture.read();
      expect(output).toContain(
        ansiEscapes.cursorUp(1) + ansiEscapes.cursorTo(4) + SHOW_CURSOR,
      );
      expect(output).not.toContain(
        ansiEscapes.cursorUp(2) + ansiEscapes.cursorTo(4) + SHOW_CURSOR,
      );
      await unmount(app);
    });

    // 【補足】カーソルを x=4 に動かした後で兄弟の Footer だけを更新した場合、Ink が出し直すのは
    // 初期位置（x=2）ではなく最後に確定（commit）したカーソル位置（x=4）であることを確認する。
    it('reasserts the latest committed cursor after a later sibling update', async () => {
      const capture = createTestStdout();
      let moveCursor!: () => void;
      let updateFooter!: () => void;
      let cursorRenderCount = 0;

      function CursorOwner() {
        cursorRenderCount++;
        const [x, setX] = useState(2);
        moveCursor = () => setX(4);
        useCursor().setCursorPosition({ x, y: 0 });
        return <Text>input</Text>;
      }

      function Footer() {
        const [multiline, setMultiline] = useState(false);
        updateFooter = () => setMultiline(true);
        return <Text>{multiline ? 'footer-a\nfooter-b' : 'footer'}</Text>;
      }

      const app = await mount(
        <Box flexDirection="column">
          <CursorOwner />
          <Footer />
        </Box>,
        capture.stdout,
        incrementalRendering,
      );

      await updateAndFlush(app, moveCursor);
      expect(cursorRenderCount).toBe(2);
      capture.reset();

      await updateAndFlush(app, updateFooter);

      expect(cursorRenderCount).toBe(2);
      expect(capture.read()).toContain(expectedCursorSuffix(3, 4));
      await unmount(app);
    });

    // 【補足】入力欄より上の History が増える（grows）／減る（shrinks）場合の 2 パターンを it.each で検証する。
    // 遅延評価カーソルを使っているので、毎回レイアウト後の正しい行（上へ 2 行）を指すはずで、
    // 変化前の行数で計算した古い位置（staleCursorUp）は出力されてはならない。
    // `$direction` はテスト名にケースの direction の値を埋め込む vitest の書式。
    it.each([
      { direction: 'grows', initiallyMultiline: false, staleCursorUp: 3 },
      { direction: 'shrinks', initiallyMultiline: true, staleCursorUp: 1 },
    ])(
      'does not show a stale cursor when content above the input $direction',
      async ({ initiallyMultiline, staleCursorUp }) => {
        const capture = createTestStdout();
        let updateHistory!: () => void;

        function History() {
          const [multiline, setMultiline] = useState(initiallyMultiline);
          updateHistory = () => setMultiline(!initiallyMultiline);
          return <Text>{multiline ? 'history-a\nhistory-b' : 'history'}</Text>;
        }

        const app = await mount(
          <Box flexDirection="column">
            <History />
            <LazyCursorOwner />
            <Text>footer</Text>
          </Box>,
          capture.stdout,
          incrementalRendering,
        );
        capture.reset();

        await updateAndFlush(app, updateHistory);

        const output = capture.read();
        expect(output).not.toContain(expectedCursorSuffix(staleCursorUp));
        expect(output).toContain(expectedCursorSuffix(2));
        await unmount(app);
      },
    );

    // 【補足】兄弟が再レンダーされても描画結果の文字列が同一なら、stdout に一切書き込まない（'' のまま）ことを確認する。
    // 無駄な書き込みは端末のちらつきや、カーソル再設定による IME 表示の乱れにつながる。
    it('does not write when a sibling rerenders identical output', async () => {
      const capture = createTestStdout();
      let updateFooter!: () => void;
      let cursorRenderCount = 0;

      function CursorOwner() {
        cursorRenderCount++;
        useCursor().setCursorPosition({ x: 2, y: 0 });
        return <Text>input</Text>;
      }

      function Footer() {
        const [, setVersion] = useState(0);
        updateFooter = () => setVersion((version) => version + 1);
        return <Text>footer</Text>;
      }

      const app = await mount(
        <Box flexDirection="column">
          <CursorOwner />
          <Footer />
        </Box>,
        capture.stdout,
        incrementalRendering,
      );
      expect(cursorRenderCount).toBe(1);
      capture.reset();

      await updateAndFlush(app, updateFooter);

      expect(cursorRenderCount).toBe(1);
      expect(capture.read()).toBe('');
      await unmount(app);
    });

    // 【補足】カーソルの持ち主（CursorOwner）がアンマウントされた後に別要素が更新されても、
    // Ink が古いカーソル位置を覚えていて SHOW_CURSOR を出し直してしまわないことを確認する。
    it('does not restore a cursor after its owner unmounts', async () => {
      const capture = createTestStdout();
      let removeCursor!: () => void;
      let updateFooter!: () => void;
      let cursorRenderCount = 0;

      function CursorOwner() {
        cursorRenderCount++;
        useCursor().setCursorPosition({ x: 2, y: 0 });
        return <Text>input</Text>;
      }

      function CursorBoundary() {
        const [mounted, setMounted] = useState(true);
        removeCursor = () => setMounted(false);
        return mounted ? <CursorOwner /> : null;
      }

      function Footer() {
        const [value, setValue] = useState('footer');
        updateFooter = () => setValue('footer-updated');
        return <Text>{value}</Text>;
      }

      const app = await mount(
        <Box flexDirection="column">
          <CursorBoundary />
          <Footer />
        </Box>,
        capture.stdout,
        incrementalRendering,
      );
      await updateAndFlush(app, removeCursor);
      expect(cursorRenderCount).toBe(1);
      capture.reset();

      await updateAndFlush(app, updateFooter);

      expect(cursorRenderCount).toBe(1);
      const output = capture.read();
      expect(output).toContain('footer-updated');
      expect(output).not.toContain(SHOW_CURSOR);
      await unmount(app);
    });

    // 【補足】持ち主が setCursorPosition(undefined) でカーソルを非表示にした後も、
    // 兄弟の更新でカーソルが勝手に再表示されないことを確認する。
    it('does not restore a cursor after its owner hides it', async () => {
      const capture = createTestStdout();
      let hideCursor!: () => void;
      let updateFooter!: () => void;
      let cursorRenderCount = 0;

      function CursorOwner() {
        const [visible, setVisible] = useState(true);
        hideCursor = () => setVisible(false);
        cursorRenderCount++;
        useCursor().setCursorPosition(visible ? { x: 2, y: 0 } : undefined);
        return <Text>input</Text>;
      }

      function Footer() {
        const [value, setValue] = useState('footer');
        updateFooter = () => setValue('footer-updated');
        return <Text>{value}</Text>;
      }

      const app = await mount(
        <Box flexDirection="column">
          <CursorOwner />
          <Footer />
        </Box>,
        capture.stdout,
        incrementalRendering,
      );
      await updateAndFlush(app, hideCursor);
      expect(cursorRenderCount).toBe(2);
      capture.reset();

      await updateAndFlush(app, updateFooter);

      expect(cursorRenderCount).toBe(2);
      const output = capture.read();
      expect(output).toContain('footer-updated');
      expect(output).not.toContain(SHOW_CURSOR);
      await unmount(app);
    });
  },
);
