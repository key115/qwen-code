/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach } from 'vitest';
import { Box, Text } from 'ink';
import { render } from 'ink-testing-library';
import { getScreenBuffer } from './screen-buffer.js';
import { getSelectedText } from './selection-text.js';

// 【補足】このファイルの役割: ./screen-buffer.ts の ScreenBuffer（Ink が合成した画面フレームを
// セル単位で読み、選択範囲を渡すブリッジ）と、そのフレームから ./selection-text.ts の
// getSelectedText() でコピー用テキストを復元する処理を、実際に Ink で描画して検証する。
// ink-testing-library の render() は仮想の stdout に描画するので、本物の端末なしで
// フレーム（cells: 文字セルの 2 次元配列、boundaries: 行末が「折り返し(soft)」か「本当の改行(hard)」か）
// を確認できる。getFrameController 等はリポジトリの patches/ink+7.0.3.patch で Ink に追加された API。
// 主な観点:
//   1. 全角文字（CJK・絵文字）が「先頭セル + 空のスペーサーセル」で表現されること
//   2. 選択ハイライトが描画前に付与・解除され、同じ文字列の別箇所に漏れないこと
//   3. 折り返し（soft）と明示的改行（hard）を区別し、コピー時に元テキストを正しく復元すること
//   4. 選択不可セル（selectable={false}）やクリッピング領域外が境界情報を汚さないこと

/** The background escape the patched renderer appends to selected cells. （パッチ済みレンダラーが選択セルに付ける背景色エスケープシーケンス） */
// 【補足】文字列の先頭には見えない ESC 文字（\x1b）が入っている。256 色パレットの 240 番（灰色）背景。
const SELECTION_BG = '[48;5;240m';

// 【補足】ReturnType<typeof render> は「render 関数の戻り値の型」を取り出す TypeScript のユーティリティ型。
type Rendered = ReturnType<typeof render>;

// 【補足】各テストで描画したインスタンスを保持し、afterEach でアンマウントして後片付けする
// （アンマウントしないと Ink のリスナー等が残り、次のテストに影響する）。
let current: Rendered | undefined;

afterEach(() => {
  current?.unmount();
  current = undefined;
});

describe('ScreenBuffer (Ink frame-controller M0)', () => {
  // 【補足】getScreenBuffer() が stdout からフレームを取得でき、行テキストとセル単位の
  // 読み取りができることを確認する基本テスト。`as unknown as NodeJS.WriteStream` はテスト用の
  // 偽 stdout を本物の型として扱うための二段キャスト（Java の強制キャストに近い）。
  // `buffer!` の `!` は「null/undefined ではない」とコンパイラに伝える非 null アサーション。
  it('exposes the composited frame as addressable cells', () => {
    current = render(<Text>hello 中文</Text>);
    const buffer = getScreenBuffer(
      current.stdout as unknown as NodeJS.WriteStream,
    );

    expect(buffer).toBeDefined();
    expect(buffer!.dimensions.height).toBeGreaterThan(0);
    expect(buffer!.lineText(0)).toBe('hello 中文');
    expect(buffer!.getCellAt(0, 0)?.value).toBe('h');
  });

  it('handles wide characters with a leading cell and a spacer', () => {
    current = render(<Text>hello 中文</Text>);
    const buffer = getScreenBuffer(
      current.stdout as unknown as NodeJS.WriteStream,
    )!;

    // "hello " occupies columns 0-5; the first wide glyph starts at column 6.
    // "hello "（空白込み）は 0〜5 列を占め、最初の全角文字は 6 列目から始まる。
    const wide = buffer.getCellAt(6, 0);
    expect(wide?.value).toBe('中');
    expect(wide?.fullWidth).toBe(true);
    // The trailing half of a wide glyph is an empty spacer cell.
    // 全角文字の後半（7 列目）は空文字のスペーサーセルになる。
    // 【補足】こうしておくと、選択テキストを連結したとき全角文字が二重に出力されない。
    expect(buffer.getCellAt(7, 0)?.value).toBe('');
  });

  // 【補足】setSelection() で範囲を渡すと、端末へ出力する文字列（lastFrame）に選択背景色が
  // 入り、null を渡すと消えることを確認する。座標は sx/sy=開始列/行、ex/ey=終了列/行（両端含む）。
  it('highlights the selected range before serialization and clears it', () => {
    current = render(<Text>hello world</Text>);
    const buffer = getScreenBuffer(
      current.stdout as unknown as NodeJS.WriteStream,
    )!;

    expect(current.lastFrame()).not.toContain(SELECTION_BG);

    buffer.setSelection({ sx: 0, sy: 0, ex: 4, ey: 0 });
    expect(current.lastFrame()).toContain(SELECTION_BG);

    buffer.setSelection(null);
    expect(current.lastFrame()).not.toContain(SELECTION_BG);
  });

  it('does not leak the highlight onto identical text elsewhere on screen', () => {
    // "abc" appears twice; selecting the first must not highlight the second.
    // "abc" が 2 回出現する。1 つ目を選択しても 2 つ目がハイライトされてはいけない。
    // 【補足】文字列一致ではなく「座標」でハイライトしていることを保証する回帰テスト。
    current = render(<Text>abc{'\n'}abc</Text>);
    const buffer = getScreenBuffer(
      current.stdout as unknown as NodeJS.WriteStream,
    )!;

    buffer.setSelection({ sx: 0, sy: 0, ex: 2, ey: 0 });
    const frame = current.lastFrame() ?? '';
    const [firstLine, secondLine] = frame.split('\n');

    expect(firstLine).toContain(SELECTION_BG);
    expect(secondLine).not.toContain(SELECTION_BG);
  });

  it('publishes exactly one frame per distinct selection change (no loop, deduped)', () => {
    current = render(<Text>hello world</Text>);
    const buffer = getScreenBuffer(
      current.stdout as unknown as NodeJS.WriteStream,
    )!;

    // 【補足】subscribe() はフレームが公開（再描画）されるたびに呼ばれる。ドラッグ中は
    // マウス移動イベントが大量に来るため、同じ選択で再描画しないこと（重複排除）と、
    // 再描画→フレーム更新→再度 setSelection… という無限ループにならないことを確認する。
    let publishes = 0;
    buffer.subscribe(() => {
      publishes++;
    });

    buffer.setSelection({ sx: 0, sy: 0, ex: 2, ey: 0 });
    expect(publishes).toBe(1);

    // Identical selection is deduplicated: no extra render.
    // 同一の選択は重複排除され、追加の描画は起きない。
    buffer.setSelection({ sx: 0, sy: 0, ex: 2, ey: 0 });
    expect(publishes).toBe(1);

    // A different selection renders once more.
    // 異なる選択ならもう 1 回だけ描画される。
    buffer.setSelection({ sx: 0, sy: 0, ex: 4, ey: 0 });
    expect(publishes).toBe(2);
  });

  // 【補足】幅 5 の Box に "hello world" を描くと Ink が単語折り返しし、画面上は
  // "hello" / ""（空白だけの行）/ "world" の 3 行になる。frame.boundaries は各行末の境界情報で、
  // kind='soft' は「折り返しによる見た目だけの改行」、joiner はコピー時に改行の代わりに入れる文字。
  // 1 行目の境界は joiner=' '（折り返しで省かれた空白を復元）、2 行目は joiner=''。
  // 結果として全選択コピーで元の 'hello world' に戻ることを確認する。
  it('publishes soft boundaries and preserves omitted whitespace', () => {
    current = render(
      <Box width={5}>
        <Text>hello world</Text>
      </Box>,
    );
    const frame = getScreenBuffer(
      current.stdout as unknown as NodeJS.WriteStream,
    )!.frame!;

    expect(
      frame.cells.map((row) =>
        row
          .map((cell) => cell.value)
          .join('')
          .trimEnd(),
      ),
    ).toEqual(['hello', '', 'world']);
    expect(frame.cells[1].every((cell) => !cell.selectable)).toBe(true);
    expect(frame.boundaries[0].find(Boolean)).toMatchObject({
      kind: 'soft',
      joiner: ' ',
    });
    expect(frame.boundaries[1].find(Boolean)).toMatchObject({
      kind: 'soft',
      joiner: '',
    });
    expect(
      getSelectedText(frame, {
        sx: 0,
        sy: 0,
        ex: frame.width - 1,
        ey: frame.height - 1,
      }),
    ).toBe('hello world');
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest 相当）。%s にはテーブルの
  // 1 列目が入る。折り返し位置の連続空白やタブが、コピー時に元のまま復元されることを確認する。
  it.each([
    ['multiple spaces', 'hello  world'],
    ['a tab', 'hello\tworld'],
  ])('preserves %s across a direct Ink word wrap', (_name, source) => {
    current = render(
      <Box width={5}>
        <Text>{source}</Text>
      </Box>,
    );
    const frame = getScreenBuffer(
      current.stdout as unknown as NodeJS.WriteStream,
    )!.frame!;

    expect(
      getSelectedText(frame, {
        sx: 0,
        sy: 0,
        ex: frame.width - 1,
        ey: frame.height - 1,
      }),
    ).toBe(source);
  });

  // 【補足】幅 2 という極端に狭い Box で、行頭インデントや空白だけの内容が折り返されても
  // 失われないことを確認する（コードやインデント付き出力のコピーで重要）。
  it.each([
    ['leading indentation', '   hello'],
    ['whitespace-only content', '   '],
  ])('preserves wrapped %s', (_name, source) => {
    current = render(
      <Box width={2}>
        <Text>{source}</Text>
      </Box>,
    );
    const frame = getScreenBuffer(
      current.stdout as unknown as NodeJS.WriteStream,
    )!.frame!;

    expect(
      getSelectedText(frame, {
        sx: 0,
        sy: 0,
        ex: frame.width - 1,
        ey: frame.height - 1,
      }),
    ).toBe(source);
  });

  // 【補足】背景色付き Box は余白を空白セルで塗りつぶすが、その塗りつぶし用の空白は
  // コピー結果に含めない（'hi' だけになる）ことを確認する。
  it('keeps renderer background fill out of selected text', () => {
    current = render(
      <Box width={5} backgroundColor="blue">
        <Text>hi</Text>
      </Box>,
    );
    const frame = getScreenBuffer(
      current.stdout as unknown as NodeJS.WriteStream,
    )!.frame!;

    expect(
      getSelectedText(frame, {
        sx: 0,
        sy: 0,
        ex: frame.width - 1,
        ey: frame.height - 1,
      }),
    ).toBe('hi');
  });

  // 【補足】"hello" はちょうど幅 5 なので、見た目上は折り返しと区別がつかない。
  // それでも元テキストの '\n' による改行は kind='hard'（joiner='\n'）として記録され、
  // コピー時に改行が保たれることを確認する。
  it('distinguishes explicit hard newlines from exact-width wraps', () => {
    current = render(
      <Box width={5}>
        <Text>{'hello\nworld'}</Text>
      </Box>,
    );
    const frame = getScreenBuffer(
      current.stdout as unknown as NodeJS.WriteStream,
    )!.frame!;

    expect(frame.boundaries[0].find(Boolean)).toMatchObject({
      kind: 'hard',
      joiner: '\n',
    });
    expect(
      getSelectedText(frame, {
        sx: 0,
        sy: 0,
        ex: frame.width - 1,
        ey: frame.height - 1,
      }),
    ).toBe('hello\nworld');
  });

  // 【補足】空行や空白だけの行が、コピー時に削られたり詰められたりしないことを確認する。
  it('preserves empty and whitespace-only hard lines', () => {
    const source = 'alpha\n\n   \nomega';
    current = render(<Text>{source}</Text>);
    const frame = getScreenBuffer(
      current.stdout as unknown as NodeJS.WriteStream,
    )!.frame!;

    expect(
      getSelectedText(frame, {
        sx: 0,
        sy: 0,
        ex: frame.width - 1,
        ey: frame.height - 1,
      }),
    ).toBe(source);
  });

  // 【補足】色付き（ANSI スタイル付き）の中国語・絵文字が折り返されても、全角文字が
  // 重複・欠落せず元の文字列に戻ることを確認する。
  it('rejoins styled CJK and emoji text without duplicating wide cells', () => {
    const source = '你好 世界🙂';
    current = render(
      <Box width={5}>
        <Text color="cyan">{source}</Text>
      </Box>,
    );
    const frame = getScreenBuffer(
      current.stdout as unknown as NodeJS.WriteStream,
    )!.frame!;

    expect(
      getSelectedText(frame, {
        sx: 0,
        sy: 0,
        ex: frame.width - 1,
        ey: frame.height - 1,
      }),
    ).toBe(source);
  });

  // 【補足】selectionFlow は「同じ論理テキストの続き」を示す ID（パッチ済み Ink の独自プロパティ）。
  // 同じ行に別々のフロー a・b が並ぶと、行末の soft 境界がどちらのフローの続きか曖昧になる。
  // その場合は安全側に倒して改行を残す（'AB\nCD'）ことを確認する。
  it('keeps a newline when sibling flows make a boundary ambiguous', () => {
    current = render(
      <Box flexDirection="column">
        <Box>
          <Text selectionFlow="a" selectionBreakAfter="soft">
            A
          </Text>
          <Text selectionFlow="b" selectionBreakAfter="soft">
            B
          </Text>
        </Box>
        <Box>
          <Text selectionFlow="a">C</Text>
          <Text selectionFlow="b">D</Text>
        </Box>
      </Box>,
    );
    const frame = getScreenBuffer(
      current.stdout as unknown as NodeJS.WriteStream,
    )!.frame!;

    expect(
      getSelectedText(frame, {
        sx: 0,
        sy: 0,
        ex: frame.width - 1,
        ey: frame.height - 1,
      }),
    ).toBe('AB\nCD');
  });

  // 【補足】"abc" が付けた境界情報（claim）の上に、絶対配置の "xyz" が後から上書き描画された場合、
  // 古い境界情報は無効になる（すべて null）ことを確認する。残っていると画面に見えない
  // テキストの境界でコピー結果が壊れる。
  it('clears a boundary claim when a later write overlaps it', () => {
    current = render(
      <Box width={3} height={1}>
        <Text selectionBreakAfter="soft">abc</Text>
        <Box position="absolute">
          <Text selectable={false}>xyz</Text>
        </Box>
      </Box>,
    );
    const frame = getScreenBuffer(
      current.stdout as unknown as NodeJS.WriteStream,
    )!.frame!;

    expect(
      frame.cells[0]
        .map((cell) => cell.value)
        .join('')
        .trimEnd(),
    ).toBe('xyz');
    expect(frame.boundaries[0].every((claim) => claim === null)).toBe(true);
  });

  // 【補足】overflow="hidden" で切り取られて見えない位置（marginLeft=3 で幅 3 の外）の
  // テキストは、境界情報も公開しないことを確認する。
  it('does not publish a boundary outside a clipping rectangle', () => {
    current = render(
      <Box width={3} height={1} overflow="hidden">
        <Box position="absolute" marginLeft={3}>
          <Text selectionBreakAfter="soft">abc</Text>
        </Box>
      </Box>,
    );
    const frame = getScreenBuffer(
      current.stdout as unknown as NodeJS.WriteStream,
    )!.frame!;

    expect(frame.boundaries[0].every((claim) => claim === null)).toBe(true);
  });

  // 【補足】"abcde" を左に 2 列ずらして（marginLeft=-2）幅 3 で切り取ると "cde" が見え、
  // さらに 0 列目は選択不可の "X" で上書きされるので、選択可能に見えるのは "de"。
  // 境界情報は見えている 1〜2 列目だけに付き（[false, true, true]）、次行の "fgh"（同じフロー）と
  // joiner=' ' でつながって 'de fgh' になることを確認する。
  it('covers visible text after left clipping with boundary claims', () => {
    current = render(
      <Box width={3} height={2} flexDirection="column">
        <Box width={3} height={1} overflow="hidden">
          <Box position="absolute" marginLeft={-2}>
            <Text
              selectionFlow="flow"
              selectionBreakAfter="soft"
              selectionJoiner=" "
            >
              abcde
            </Text>
          </Box>
          <Box position="absolute">
            <Text selectable={false}>X</Text>
          </Box>
        </Box>
        <Text selectionFlow="flow">fgh</Text>
      </Box>,
    );
    const frame = getScreenBuffer(
      current.stdout as unknown as NodeJS.WriteStream,
    )!.frame!;

    expect(frame.boundaries[0].slice(0, 3).map(Boolean)).toEqual([
      false,
      true,
      true,
    ]);
    expect(
      getSelectedText(frame, {
        sx: 0,
        sy: 0,
        ex: frame.width - 1,
        ey: frame.height - 1,
      }),
    ).toBe('de fgh');
  });

  // 【補足】Box の幅が 5 でも、"hi" の境界情報は実際に描かれた 2 セル分だけに付くことを確認する
  // （余白セルまで境界扱いすると、余白クリックで誤った連結が起きる）。
  it('limits boundary claims to the rendered text width', () => {
    current = render(
      <Box width={5}>
        <Text selectionBreakAfter="soft">hi</Text>
      </Box>,
    );
    const frame = getScreenBuffer(
      current.stdout as unknown as NodeJS.WriteStream,
    )!.frame!;

    expect(frame.boundaries[0].filter(Boolean)).toHaveLength(2);
  });

  // 【補足】<Text> に付けた selectionFlow / selectionBreakAfter / selectionJoiner / selectable
  // といったプロパティ（描画側＝producer が指定する情報）が、フレームのセル（flowId, selectable）と
  // 境界情報に正しく反映されることを確認する。
  it('propagates selectability and producer-supplied boundaries', () => {
    current = render(
      <Box flexDirection="column">
        <Text
          selectionFlow="flow"
          selectionBreakAfter="soft"
          selectionJoiner=" "
        >
          hello
        </Text>
        <Text selectionFlow="flow">world</Text>
        <Text selectable={false}> gutter</Text>
      </Box>,
    );
    const frame = getScreenBuffer(
      current.stdout as unknown as NodeJS.WriteStream,
    )!.frame!;

    expect(frame.boundaries[0].find(Boolean)).toMatchObject({
      kind: 'soft',
      joiner: ' ',
    });
    expect(frame.cells[0][0].flowId).toBe(frame.cells[1][0].flowId);
    expect(frame.cells[2].every((cell) => !cell.selectable)).toBe(true);
  });
});
