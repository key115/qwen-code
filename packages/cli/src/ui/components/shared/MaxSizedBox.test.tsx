/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MaxSizedBox（子要素を最大幅・最大高さに収め、はみ出した行を
// 「... first N lines hidden ...」のように省略表示するコンテナ。ツール出力や差分表示で使われる）のテスト。
// 主な検証内容:
//   1) 高さ超過時の省略（上側を隠す既定動作 / overflowDirection="bottom" で下側を隠す）
//   2) 幅超過時の単語折り返し、全角文字・絵文字の表示幅（全角/絵文字は幅 2）を考慮した折り返し
//   3) 折り返さない <Text> の「…」による切り詰め
//   4) テキスト選択（コピー）時に、ソフト折り返しは 1 行に戻し、本来の改行・空白・タブは保持すること
//   5) 省略発生を OverflowContext に登録し「ctrl+s で全表示」ヒントを出す仕組み（後半の describe）
import type React from 'react';
import { render } from 'ink-testing-library';
import {
  OverflowProvider,
  useOverflowState,
} from '../../contexts/OverflowContext.js';
import { MaxSizedBox, setMaxSizedBoxDebugging } from './MaxSizedBox.js';
import { Box, Text } from 'ink';
import { describe, it, expect, vi } from 'vitest';
import { getScreenBuffer } from '../../selection/screen-buffer.js';
import { getSelectedText } from '../../selection/selection-text.js';

// 【補足】描画された画面バッファ全体を選択した場合に、コピーされるテキストを取得するヘルパー。
// マウスでの範囲選択（selection/selection-text.ts）と同じ処理を通すので、「見た目」ではなく
// 「ユーザーがコピーしたときに得られる文字列」を検証できる。
function selectedFrameText(stdout: NodeJS.WriteStream): string {
  const frame = getScreenBuffer(stdout)!.frame!;
  return getSelectedText(frame, {
    sx: 0,
    sy: 0,
    ex: frame.width - 1,
    ey: frame.height - 1,
  });
}

describe('<MaxSizedBox />', () => {
  // Make sure MaxSizedBox logs errors on invalid configurations.
  // This is useful for debugging issues with the component.
  // It should be set to false in production for performance and to avoid
  // cluttering the console if there are ignorable issues.
  //
  // 日本語
  // 不正な構成のとき MaxSizedBox がエラーをログ出力するようにする。
  // コンポーネントの問題をデバッグするのに役立つ。
  // 本番環境では、性能のため、また無視してよい問題でコンソールを散らかさないため、false にしておくべき。
  setMaxSizedBoxDebugging(true);

  it('renders children without truncation when they fit', () => {
    const { lastFrame } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={80} maxHeight={10}>
          <Box>
            <Text>Hello, World!</Text>
          </Box>
        </MaxSizedBox>
      </OverflowProvider>,
    );
    expect(lastFrame()).equals('Hello, World!');
  });

  // 【補足】maxHeight=2 のうち 1 行は省略メッセージに使うため、3 行中 2 行が隠れ、最新の Line 3 だけ残る。
  // 既定では上側（古い行）を隠す。ツール出力などは末尾の方が重要なため。
  it('hides lines when content exceeds maxHeight', () => {
    const { lastFrame } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={80} maxHeight={2}>
          <Box>
            <Text>Line 1</Text>
          </Box>
          <Box>
            <Text>Line 2</Text>
          </Box>
          <Box>
            <Text>Line 3</Text>
          </Box>
        </MaxSizedBox>
      </OverflowProvider>,
    );
    expect(lastFrame()).equals(`... first 2 lines hidden ...
Line 3`);
  });

  it('hides lines at the end when content exceeds maxHeight and overflowDirection is bottom', () => {
    const { lastFrame } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={80} maxHeight={2} overflowDirection="bottom">
          <Box>
            <Text>Line 1</Text>
          </Box>
          <Box>
            <Text>Line 2</Text>
          </Box>
          <Box>
            <Text>Line 3</Text>
          </Box>
        </MaxSizedBox>
      </OverflowProvider>,
    );
    expect(lastFrame()).equals(`Line 1
... last 2 lines hidden ...`);
  });

  it('wraps text that exceeds maxWidth', () => {
    const { lastFrame } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={10} maxHeight={5}>
          <Box>
            <Text wrap="wrap">This is a long line of text</Text>
          </Box>
        </MaxSizedBox>
      </OverflowProvider>,
    );

    expect(lastFrame()).equals(`This is a
long line
of text`);
  });

  // 【補足】幅 5 で 'hello world' は画面上 2 行に折り返されるが、コピー時には元の 1 行に戻す（ソフト折り返し）。
  // 一方、別の <Box> による行区切り（ハードな行境界）は改行として残す。
  it('rejoins soft wraps while preserving hard row boundaries', () => {
    const { stdout } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={5} maxHeight={10}>
          <Box>
            <Text wrap="wrap">hello world</Text>
          </Box>
          <Box>
            <Text>next</Text>
          </Box>
        </MaxSizedBox>
      </OverflowProvider>,
    );

    expect(selectedFrameText(stdout as unknown as NodeJS.WriteStream)).toBe(
      'hello world\nnext',
    );
  });

  // 【補足】下側を省略した場合、切り取られた本文と「... last N lines hidden ...」の行を
  // コピー時に連結してしまわないこと（コピー結果が画面表示と一致すること）。
  it('does not join clipped content to the bottom overflow banner', () => {
    const { stdout, lastFrame } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={5} maxHeight={2} overflowDirection="bottom">
          <Box>
            <Text wrap="wrap">abcdefghijklm</Text>
          </Box>
        </MaxSizedBox>
      </OverflowProvider>,
    );

    expect(selectedFrameText(stdout as unknown as NodeJS.WriteStream)).toBe(
      lastFrame(),
    );
  });

  it.each([
    ['multiple spaces', 'hello  world'],
    ['a tab', 'hello\tworld'],
  ])('preserves %s when wrapping', (_name, source) => {
    // 【補足】折り返し位置にある連続空白やタブが、コピー時に失われたり 1 つに潰れたりしないこと。%s には各行の 1 列目が入る。
    const { stdout } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={5} maxHeight={10}>
          <Box>
            <Text wrap="wrap">{source}</Text>
          </Box>
        </MaxSizedBox>
      </OverflowProvider>,
    );

    expect(selectedFrameText(stdout as unknown as NodeJS.WriteStream)).toBe(
      source,
    );
  });

  // 【補足】行番号のような左側の溝（gutter。selectable={false} の Text）と、折り返し 2 行目以降の
  // 位置合わせ用に合成された空白はコピー対象に含めないこと。
  it('excludes a gutter and synthesized continuation padding', () => {
    const { stdout } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={8} maxHeight={10}>
          <Box>
            <Text wrap="truncate-end" selectable={false}>
              {'1 '}
            </Text>
            <Text wrap="wrap">long content</Text>
          </Box>
        </MaxSizedBox>
      </OverflowProvider>,
    );

    expect(selectedFrameText(stdout as unknown as NodeJS.WriteStream)).toBe(
      'long content',
    );
  });

  // 【補足】折り返さないラベル（'No Wrap: '）の右側で、折り返すテキストがラベル幅ぶん字下げされて続くこと。
  it('handles mixed wrapping and non-wrapping segments', () => {
    const multilineText = `This part will wrap around.
And has a line break.
  Leading spaces preserved.`;
    const { lastFrame } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={20} maxHeight={20}>
          <Box>
            <Text>Example</Text>
          </Box>
          <Box>
            <Text>No Wrap: </Text>
            <Text wrap="wrap">{multilineText}</Text>
          </Box>
          <Box>
            <Text>Longer No Wrap: </Text>
            <Text wrap="wrap">This part will wrap around.</Text>
          </Box>
        </MaxSizedBox>
      </OverflowProvider>,
    );

    expect(lastFrame()).equals(
      `Example
No Wrap: This part
         will wrap
         around.
         And has a
         line break.
           Leading
         spaces
         preserved.
Longer No Wrap: This
                part
                will
                wrap
                arou
                nd.`,
    );
  });

  // 【補足】幅より長い単語は文字単位で分割する。結果が maxHeight を超えるので、先頭行は
  // 省略メッセージが幅 5 に切り詰められた「... …」になっている。
  it('handles words longer than maxWidth by splitting them', () => {
    const { lastFrame } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={5} maxHeight={5}>
          <Box>
            <Text wrap="wrap">Supercalifragilisticexpialidocious</Text>
          </Box>
        </MaxSizedBox>
      </OverflowProvider>,
    );

    expect(lastFrame()).equals(`... …
istic
expia
lidoc
ious`);
  });

  it('does not truncate when maxHeight is undefined', () => {
    const { lastFrame } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={80} maxHeight={undefined}>
          <Box>
            <Text>Line 1</Text>
          </Box>
          <Box>
            <Text>Line 2</Text>
          </Box>
        </MaxSizedBox>
      </OverflowProvider>,
    );
    expect(lastFrame()).equals(`Line 1
Line 2`);
  });

  it('shows plural "lines" when more than one line is hidden', () => {
    const { lastFrame } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={80} maxHeight={2}>
          <Box>
            <Text>Line 1</Text>
          </Box>
          <Box>
            <Text>Line 2</Text>
          </Box>
          <Box>
            <Text>Line 3</Text>
          </Box>
        </MaxSizedBox>
      </OverflowProvider>,
    );
    expect(lastFrame()).equals(`... first 2 lines hidden ...
Line 3`);
  });

  it('shows plural "lines" when more than one line is hidden and overflowDirection is bottom', () => {
    const { lastFrame } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={80} maxHeight={2} overflowDirection="bottom">
          <Box>
            <Text>Line 1</Text>
          </Box>
          <Box>
            <Text>Line 2</Text>
          </Box>
          <Box>
            <Text>Line 3</Text>
          </Box>
        </MaxSizedBox>
      </OverflowProvider>,
    );
    expect(lastFrame()).equals(`Line 1
... last 2 lines hidden ...`);
  });

  it('renders an empty box for empty children', () => {
    const { lastFrame } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={80} maxHeight={10}></MaxSizedBox>
      </OverflowProvider>,
    );
    // Expect an empty string or a box with nothing in it.
    // Ink renders an empty box as an empty string.
    //
    // 日本語
    // 空文字列、または中身のないボックスになることを期待する。
    // Ink は空のボックスを空文字列として描画する。
    expect(lastFrame()).equals('');
  });

  it('wraps text with multi-byte unicode characters correctly', () => {
    const { lastFrame } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={5} maxHeight={5}>
          <Box>
            <Text wrap="wrap">你好世界</Text>
          </Box>
        </MaxSizedBox>
      </OverflowProvider>,
    );

    // "你好" has a visual width of 4. "世界" has a visual width of 4.
    // With maxWidth=5, it should wrap after the second character.
    //
    // 日本語
    // "你好" の表示幅は 4（全角 1 文字 = 幅 2）。"世界" も表示幅 4。
    // maxWidth=5 なので、2 文字目の後で折り返されるはず。
    expect(lastFrame()).equals(`你好
世界`);
  });

  it('wraps text with multi-byte emoji characters correctly', () => {
    const { lastFrame } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={5} maxHeight={5}>
          <Box>
            <Text wrap="wrap">🐶🐶🐶🐶🐶</Text>
          </Box>
        </MaxSizedBox>
      </OverflowProvider>,
    );

    // Each "🐶" has a visual width of 2.
    // With maxWidth=5, it should wrap every 2 emojis.
    //
    // 日本語
    // "🐶" はそれぞれ表示幅 2。
    // maxWidth=5 なので、絵文字 2 つごとに折り返されるはず。
    expect(lastFrame()).equals(`🐶🐶
🐶🐶
🐶`);
  });

  // 【補足】以下 4 つは、折り返さない <Text>（ラベル）が幅に収まらない場合に末尾を「…」で切り詰める動作の検証。
  it('falls back to an ellipsis when width is extremely small', () => {
    const { lastFrame } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={2} maxHeight={2}>
          <Box>
            <Text>No</Text>
            <Text wrap="wrap">wrap</Text>
          </Box>
        </MaxSizedBox>
      </OverflowProvider>,
    );

    expect(lastFrame()).equals('N…');
  });

  it('truncates long non-wrapping text with ellipsis', () => {
    const { lastFrame } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={3} maxHeight={2}>
          <Box>
            <Text>ABCDE</Text>
            <Text wrap="wrap">wrap</Text>
          </Box>
        </MaxSizedBox>
      </OverflowProvider>,
    );

    expect(lastFrame()).equals('AB…');
  });

  it('truncates non-wrapping text containing line breaks', () => {
    const { lastFrame } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={3} maxHeight={2}>
          <Box>
            <Text>{'A\nBCDE'}</Text>
            <Text wrap="wrap">wrap</Text>
          </Box>
        </MaxSizedBox>
      </OverflowProvider>,
    );

    expect(lastFrame()).equals(`A\n…`);
  });

  it('truncates emoji characters correctly with ellipsis', () => {
    const { lastFrame } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={3} maxHeight={2}>
          <Box>
            <Text>🐶🐶🐶</Text>
            <Text wrap="wrap">wrap</Text>
          </Box>
        </MaxSizedBox>
      </OverflowProvider>,
    );

    expect(lastFrame()).equals(`🐶…`);
  });

  it('shows ellipsis for multiple rows with long non-wrapping text', () => {
    const { lastFrame } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={3} maxHeight={3}>
          <Box>
            <Text>AAA</Text>
            <Text wrap="wrap">first</Text>
          </Box>
          <Box>
            <Text>BBB</Text>
            <Text wrap="wrap">second</Text>
          </Box>
          <Box>
            <Text>CCC</Text>
            <Text wrap="wrap">third</Text>
          </Box>
        </MaxSizedBox>
      </OverflowProvider>,
    );

    expect(lastFrame()).equals(`AA…\nBB…\nCC…`);
  });

  it('accounts for additionalHiddenLinesCount', () => {
    const { lastFrame } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={80} maxHeight={2} additionalHiddenLinesCount={5}>
          <Box>
            <Text>Line 1</Text>
          </Box>
          <Box>
            <Text>Line 2</Text>
          </Box>
          <Box>
            <Text>Line 3</Text>
          </Box>
        </MaxSizedBox>
      </OverflowProvider>,
    );
    // 1 line is hidden by overflow, 5 are additionally hidden.
    // 溢れによって隠れた行に、追加で 5 行（呼び出し側が事前に削った行数）が加算される。
    // 【注意: 実装との差異】英語コメントは「溢れで 1 行」とあるが、実際は Line 1・Line 2 の 2 行が隠れ、2 + 5 = 7 行と表示される。
    // 【補足】additionalHiddenLinesCount は、呼び出し側が MaxSizedBox に渡す前にすでに切り捨てた行数を表示に含めるためのもの。
    expect(lastFrame()).equals(`... first 7 lines hidden ...
Line 3`);
  });

  // 【補足】Fragment（<>...</>。余計な要素を作らずに子をまとめる React の記法）の中身も展開して行として扱うこと。
  it('handles React.Fragment as a child', () => {
    const { lastFrame } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={80} maxHeight={10}>
          <>
            <Box>
              <Text>Line 1 from Fragment</Text>
            </Box>
            <Box>
              <Text>Line 2 from Fragment</Text>
            </Box>
          </>
          <Box>
            <Text>Line 3 direct child</Text>
          </Box>
        </MaxSizedBox>
      </OverflowProvider>,
    );
    expect(lastFrame()).equals(`Line 1 from Fragment
Line 2 from Fragment
Line 3 direct child`);
  });

  // 【補足】改行を含む 1 つの <Text> でも行単位で切り詰められること。maxHeight=10 のうち 1 行が省略表示、
  // 残り 9 行（Line 22〜30）が表示されるので、隠れるのは 21 行。
  it('clips a long single text child from the top', () => {
    const THIRTY_LINES = Array.from(
      { length: 30 },
      (_, i) => `Line ${i + 1}`,
    ).join('\n');

    const { lastFrame } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={80} maxHeight={10}>
          <Box>
            <Text>{THIRTY_LINES}</Text>
          </Box>
        </MaxSizedBox>
      </OverflowProvider>,
    );

    const expected = [
      '... first 21 lines hidden ...',
      ...Array.from({ length: 9 }, (_, i) => `Line ${22 + i}`),
    ].join('\n');

    expect(lastFrame()).equals(expected);
  });

  it('clips a long single text child from the bottom', () => {
    const THIRTY_LINES = Array.from(
      { length: 30 },
      (_, i) => `Line ${i + 1}`,
    ).join('\n');

    const { lastFrame } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={80} maxHeight={10} overflowDirection="bottom">
          <Box>
            <Text>{THIRTY_LINES}</Text>
          </Box>
        </MaxSizedBox>
      </OverflowProvider>,
    );

    const expected = [
      ...Array.from({ length: 9 }, (_, i) => `Line ${i + 1}`),
      '... last 21 lines hidden ...',
    ].join('\n');

    expect(lastFrame()).equals(expected);
  });

  // Regression for #6809: when MaxSizedBox renders all its rows (maxHeight
  // undefined — the "show more lines" mode) while a pending-region ancestor
  // clamps the column height, Ink's default flexShrink=1 compresses the rows
  // and stacks several at the same Y, leaving only every Nth line visible.
  // The ancestor chain mirrors the live confirmation dialog: a maxHeight
  // backstop wrapping a padded content box with a flexGrow/overflow body.
  //
  // 日本語
  // #6809 の回帰テスト: MaxSizedBox が全行を描画している（maxHeight が undefined、つまり
  // 「もっと表示」モード）ときに、保留領域（pending region）の祖先要素が列の高さを制限すると、
  // Ink の既定値 flexShrink=1 によって行が圧縮され、複数行が同じ Y 座標に重なって N 行おきにしか
  // 見えなくなっていた。
  // 祖先要素の構成は実際の確認ダイアログを再現している: maxHeight による最終防衛の枠の中に、
  // パディング付きの内容ボックス、さらに flexGrow/overflow を持つ本体が入る。
  // 【補足】Ink のレイアウトは CSS Flexbox（Yoga エンジン）に準拠しており、flexShrink=1 だと
  // 親の高さが足りないとき子が縮められる。MaxSizedBox 側で行に flexShrink={0} を固定して防いでいる。
  it('keeps rows sequential when an ancestor clamps the column height (#6809)', () => {
    const rows = Array.from({ length: 60 }, (_, i) => (
      <Box key={i}>
        <Text>{`line ${i + 1}`}</Text>
      </Box>
    ));

    const { lastFrame } = render(
      <OverflowProvider>
        <Box
          flexDirection="column"
          flexShrink={0}
          maxHeight={24}
          overflow="hidden"
        >
          <Box flexDirection="column" padding={1} width={80}>
            <Box flexGrow={1} flexShrink={1} overflow="hidden" marginBottom={1}>
              <MaxSizedBox maxWidth={80} maxHeight={undefined}>
                {rows}
              </MaxSizedBox>
            </Box>
          </Box>
        </Box>
      </OverflowProvider>,
    );

    const frame = lastFrame()!;
    const gutters: number[] = [];
    for (const line of frame.split('\n')) {
      const match = line.match(/^\s*line (\d+)/);
      if (match) gutters.push(Number(match[1]));
    }
    // Without the flexShrink={0} pin, the gutters are sparse (e.g. 1, 4, 7…)
    // because the rows are compressed onto shared lines. With the pin they
    // remain a contiguous prefix.
    //
    // 日本語
    // flexShrink={0} の固定がないと、行が同じ画面行に圧縮されるため、見える番号が飛び飛びになる
    // （例: 1, 4, 7…）。固定があれば 1 から連続した番号の並びになる。
    expect(gutters).toEqual(
      Array.from({ length: gutters.length }, (_, i) => i + 1),
    );
  });
});

// 【補足】OverflowContext に登録された「溢れているボックス」の数を画面に出すテスト用部品。
// 実アプリではこの数が 1 以上のとき「ctrl+s で全表示」のヒントが出る。Context が無ければ -1 を表示する。
const OverflowProbe: React.FC = () => {
  const state = useOverflowState();
  return <Text>{`overflowing:${state ? state.overflowingIds.size : -1}`}</Text>;
};

// ink flushes the post-effect re-render on its own throttle, which can take
// longer than any fixed sleep under load, so poll for the expected frame
// with a bounded timeout instead (repo convention; see AuthDialog.test.tsx).
//
// 日本語
// Ink は副作用（useEffect）後の再描画を独自の間引き（throttle）で反映するため、負荷が高いと
// 固定時間の sleep より長くかかることがある。そこで上限付きのタイムアウトで期待するフレームを
// ポーリングする（リポジトリの慣例。AuthDialog.test.tsx を参照）。
const WAIT_FOR_OPTIONS = { timeout: 2000, interval: 10 };

// 【補足】省略が起きたことを OverflowContext に登録する処理（#10640）の検証。登録は useEffect 内で行われるので
// 描画直後には反映されず、vi.waitFor で待つ必要がある。
describe('<MaxSizedBox /> overflow registration (#10640)', () => {
  it('registers overflow so the ctrl+s hint shows when lines are hidden', async () => {
    const { lastFrame } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={80} maxHeight={2}>
          <Box>
            <Text>Line 1</Text>
          </Box>
          <Box>
            <Text>Line 2</Text>
          </Box>
          <Box>
            <Text>Line 3</Text>
          </Box>
        </MaxSizedBox>
        <OverflowProbe />
      </OverflowProvider>,
    );
    await vi.waitFor(() => {
      expect(lastFrame()).toContain('... first 2 lines hidden ...');
    }, WAIT_FOR_OPTIONS);
    await vi.waitFor(() => {
      expect(lastFrame()).toContain('overflowing:1');
    }, WAIT_FOR_OPTIONS);
  });

  // 【補足】registerOverflow={false} は、省略表示はするが ctrl+s ヒントの対象にはしたくない場合
  // （例: 別の手段で全文を見られる箇所）に使う【推測】。
  it('keeps the hidden-lines marker but skips registration when registerOverflow is false', async () => {
    const { lastFrame } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={80} maxHeight={2} registerOverflow={false}>
          <Box>
            <Text>Line 1</Text>
          </Box>
          <Box>
            <Text>Line 2</Text>
          </Box>
          <Box>
            <Text>Line 3</Text>
          </Box>
        </MaxSizedBox>
        <OverflowProbe />
      </OverflowProvider>,
    );
    await vi.waitFor(() => {
      expect(lastFrame()).toContain('... first 2 lines hidden ...');
    }, WAIT_FOR_OPTIONS);
    // Negative assertion: the registration must never land, and
    // waitFor-toContain cannot prove an absence (it passes trivially while
    // the content stays missing). Poll a bounded window instead, failing
    // fast if the probe ever flips to 1, then assert it stayed at zero.
    //
    // 日本語
    // 否定の検証: 登録は一度も起きてはならない。しかし waitFor と toContain の組み合わせでは
    // 「起きないこと」を証明できない（内容が無いままでも即座に合格してしまう）。
    // そこで 300ms の決まった時間だけポーリングし、プローブが 1 になった瞬間に失敗させ、
    // 最後に 0 のままであることを確認する。
    const deadline = Date.now() + 300;
    while (Date.now() < deadline) {
      expect(lastFrame()).not.toContain('overflowing:1');
      await new Promise((resolve) =>
        setTimeout(resolve, WAIT_FOR_OPTIONS.interval),
      );
    }
    // Truncation and its marker are unchanged ...
    // 切り詰めとその省略表示は変わらない……
    expect(lastFrame()).toContain('... first 2 lines hidden ...');
    expect(lastFrame()).toContain('Line 3');
    // ... but the box no longer advertises lines to the ctrl+s hint.
    // ……が、このボックスはもう ctrl+s ヒントに隠れた行があることを知らせない。
    expect(lastFrame()).toContain('overflowing:0');
  });

  it('drops a stale registration when registerOverflow flips to false', async () => {
    const { lastFrame, rerender } = render(
      <OverflowProvider>
        <MaxSizedBox maxWidth={80} maxHeight={2}>
          <Box>
            <Text>Line 1</Text>
          </Box>
          <Box>
            <Text>Line 2</Text>
          </Box>
          <Box>
            <Text>Line 3</Text>
          </Box>
        </MaxSizedBox>
        <OverflowProbe />
      </OverflowProvider>,
    );
    await vi.waitFor(() => {
      expect(lastFrame()).toContain('overflowing:1');
    }, WAIT_FOR_OPTIONS);

    rerender(
      <OverflowProvider>
        <MaxSizedBox maxWidth={80} maxHeight={2} registerOverflow={false}>
          <Box>
            <Text>Line 1</Text>
          </Box>
          <Box>
            <Text>Line 2</Text>
          </Box>
          <Box>
            <Text>Line 3</Text>
          </Box>
        </MaxSizedBox>
        <OverflowProbe />
      </OverflowProvider>,
    );
    // The probe showed overflowing:1 above, so polling down to zero waits
    // for a real transition (the stale registration being dropped).
    //
    // 日本語
    // 直前でプローブが overflowing:1 を示しているので、0 になるまでポーリングすれば
    // 実際の状態遷移（古い登録が取り消されること）を待つことになる。
    // 【補足】props の切り替え時に登録を解除し忘れると、ヒントが出続けるバグになる。
    await vi.waitFor(() => {
      expect(lastFrame()).toContain('overflowing:0');
    }, WAIT_FOR_OPTIONS);
  });
});
