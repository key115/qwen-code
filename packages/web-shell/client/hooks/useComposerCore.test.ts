import { describe, expect, it } from 'vitest';
import {
  buildComposerPrompt,
  buildComposerPromptWithInlineTagPlacements,
  computeCaretTarget,
  getComposerTagDisplay,
  getComposerTagLabel,
  getComposerTagValue,
  getFollowupCompletion,
  replaceInlineTagPlacements,
  serializeComposerTag,
} from './useComposerCore';

// 【補足】このファイルの役割: useComposerCore.ts（Web Shell の入力欄を管理するフック）
// から export されている純粋関数（DOM や React を使わない関数）の単体テスト。
// - computeCaretTarget: スマホ等のタッチ端末で表示される編集用方向キー（↑↓→）を押した
//   ときのキャレット（カーソル）移動先を計算する。
// - getFollowupCompletion: AI が提案する「次の質問候補（follow-up）」を入力補完として
//   出し続けてよいかの判定。
// - serializeComposerTag など: 入力欄に付けたタグ（ファイル・モード等のチップ）を、
//   送信するプロンプト文字列へ変換する処理。
// 【補足】JavaScript の文字列は UTF-16 単位で数えるため、絵文字 '😀' は長さ 2
// （サロゲートペア）、家族の絵文字 '👨‍👩‍👧‍👦' は長さ 11 になる。テスト中の期待値の
// オフセットはこの単位で書かれている（Java の String.length() と同じ考え方）。

// 【補足】computeCaretTarget(text, start, end, direction, lineStarts?, preferredColumn?,
// selectionDirection?) の検証。start/end は選択範囲（同じなら単なるカーソル位置）、
// 戻り値は移動後のカーソル位置（文字列内オフセット）。
describe('touch editing-key caret targets', () => {
  it('moves right one character and clamps at the document end', () => {
    expect(computeCaretTarget('abc', 1, 1, 'right')).toBe(2);
    expect(computeCaretTarget('abc', 3, 3, 'right')).toBe(3);
  });

  it('collapses a selection to its end when moving right', () => {
    expect(computeCaretTarget('abc', 0, 2, 'right')).toBe(2);
  });

  // 【補足】例: 'aa\nbbb\ncc' で位置 6（2 行目 bbb の末尾、列 3）から ↑ → 1 行目は
  // 長さ 2 なので列 2（位置 2）に丸められる。
  it('keeps the column across lines and clamps to shorter lines', () => {
    expect(computeCaretTarget('aa\nbbb\ncc', 6, 6, 'up')).toBe(2);
    expect(computeCaretTarget('aaaa\nbb\ncccc', 10, 10, 'up')).toBe(7);
    expect(computeCaretTarget('aa\nbbb', 1, 1, 'down')).toBe(4);
  });

  it('clamps to the document edges when leaving the first or last line', () => {
    expect(computeCaretTarget('aa\nbb', 1, 1, 'up')).toBe(0);
    expect(computeCaretTarget('aa\nbb', 4, 4, 'down')).toBe(5);
  });

  it('lands on empty lines with a zero column', () => {
    expect(computeCaretTarget('a\n\nb', 3, 3, 'up')).toBe(2);
  });

  // 【補足】前向き選択（左→右に選択）の場合、動く端（head）は end 側なので end から移動する。
  it('moves from the forward selection head (end), not its anchor', () => {
    expect(computeCaretTarget('aa\nbbb\ncc', 1, 5, 'up')).toBe(2);
    expect(computeCaretTarget('aa\nbbb\ncc', 1, 5, 'down')).toBe(9);
  });

  // 【補足】後ろ向き選択（selectionDirection='backward'）では、動く端は start 側。
  // 第 5・6 引数の undefined は「既定値を使う」の意味（lineStarts と preferredColumn）。
  it('uses the active start of a backward selection for vertical moves', () => {
    expect(
      computeCaretTarget(
        'aa\nbbb\ncc',
        1,
        5,
        'up',
        undefined,
        undefined,
        'backward',
      ),
    ).toBe(0);
    expect(
      computeCaretTarget(
        'aa\nbbb\ncc',
        1,
        5,
        'down',
        undefined,
        undefined,
        'backward',
      ),
    ).toBe(4);
  });

  // 【補足】→ キーは書記素（grapheme: 人が 1 文字と認識する単位）ごとに進む。
  // 絵文字の途中（サロゲートペアの間）にカーソルが止まると、そこに文字を挿入した際に
  // 壊れた文字列（孤立サロゲート）ができてしまう。2 つの正規表現は孤立した上位/下位
  // サロゲートが無いことを確かめている。家族の絵文字（ZWJ で連結した複数絵文字）や
  // 結合文字 'e\u0301'（é）も 1 書記素として丸ごと飛ばす。
  it('steps a whole grapheme so inserting never splits a surrogate pair', () => {
    const caret = computeCaretTarget('A😀B', 1, 1, 'right');
    expect(caret).toBe(3);
    const next = 'A😀B'.slice(0, caret) + '/' + 'A😀B'.slice(caret);
    expect(next).toBe('A😀/B');
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(next)).toBe(false);
    expect(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(next)).toBe(false);
    expect(computeCaretTarget('A😀B', 3, 3, 'right')).toBe(4);

    const family = '👨‍👩‍👧‍👦';
    const draft = `A${family}B`;
    const familyCaret = computeCaretTarget(draft, 1, 1, 'right');
    expect(familyCaret).toBe(12);
    expect(draft.slice(0, familyCaret) + '/' + draft.slice(familyCaret)).toBe(
      `A${family}/B`,
    );
    expect(computeCaretTarget('Ae\u0301B', 1, 1, 'right')).toBe(3);
  });

  it('clamps vertical moves to grapheme boundaries on astral lines', () => {
    expect(computeCaretTarget('a\n😀b', 1, 1, 'down')).toBe(4);
    expect(computeCaretTarget('😀b\na', 2, 2, 'down')).toBe(5);
    expect(computeCaretTarget('a\n😀b', 4, 4, 'up')).toBe(1);
  });

  // 【補足】↑ を連続で押すとき、途中の短い行で列が丸められても、元の希望列
  // （preferredColumn = 4）を渡せば次の長い行では列 4 に戻れる。テキストエディタで一般的な挙動。
  it('holds the preferred column across a vertical run', () => {
    const text = 'aaaa\nbb\ncccc';
    const first = computeCaretTarget(text, 12, 12, 'up');
    expect(first).toBe(7);
    expect(computeCaretTarget(text, first, first, 'up', undefined, 4)).toBe(4);
    expect(computeCaretTarget(text, 7, 7, 'up')).toBe(2);
  });

  // 【補足】lineStarts（各表示行の開始位置）を渡すと、改行が無くても画面上の折り返し行
  // 単位で上下移動する。[0, 3] は「位置 0 と 3 から行が始まる」という意味。
  it('moves between the supplied displayed lines, not only newlines', () => {
    expect(computeCaretTarget('aaaaaa', 4, 4, 'up', [0, 3])).toBe(1);
    expect(computeCaretTarget('aaaaaa', 1, 1, 'down', [0, 3])).toBe(4);
    expect(computeCaretTarget('aaaaaa', 4, 4, 'down', [0, 3])).toBe(6);
  });

  it('clamps up-moves to the whole last grapheme of a wrapped line', () => {
    const text = '😀' + 'a'.repeat(60);
    // Soft-wrap after the emoji: the line end is the wrap boundary itself,
    // not boundary-1, or the emoji's last surrogate unit would be chopped.
    // 絵文字の直後で折り返す場合、その行の末尾は折り返し境界そのもの（boundary-1 ではない）。
    // そうしないと絵文字の最後のサロゲート単位が切り落とされてしまう。
    const caret = computeCaretTarget(text, 6, 6, 'up', [0, 2]);
    expect(caret).toBe(2);
    const next = text.slice(0, caret) + '/' + text.slice(caret);
    expect(next.startsWith('😀/')).toBe(true);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(next)).toBe(false);
    expect(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(next)).toBe(false);
    // An explicit newline keeps the historical skip-the-'\n' behavior.
    // 明示的な改行の場合は、従来どおり '\n' の手前を行末として扱う挙動を維持する。
    expect(computeCaretTarget('😀\naa', 4, 4, 'up')).toBe(2);
  });
});

// 【補足】getFollowupCompletion(入力中テキスト, 提案文): 入力が空なら提案全体、
// 入力が提案の先頭と一致していれば提案全体、一致しなければ null（補完を取り下げる）。
describe('follow-up completion helpers', () => {
  it('uses the full suggestion when the editor is empty', () => {
    expect(getFollowupCompletion('', 'show me tests')).toBe('show me tests');
  });

  it('keeps a suggestion available while the user types a matching prefix', () => {
    expect(getFollowupCompletion('show', 'show me tests')).toBe(
      'show me tests',
    );
  });

  it('ignores suggestions that no longer match the editor text', () => {
    expect(getFollowupCompletion('run', 'show me tests')).toBeNull();
  });
});

// 【補足】タグ → プロンプト文字列の変換。タグは { id, label?, value?, serialized? } を持ち、
// 送信時は serialized > value > label > id の優先順で 1 つを選び、前後空白を除去して使う。
describe('composer tag serialization', () => {
  it('prefers value, then label, then id', () => {
    expect(
      serializeComposerTag({
        id: 'file',
        label: ' File ',
        value: ' src/a.ts ',
      }),
    ).toBe('src/a.ts');
    expect(
      serializeComposerTag({
        id: 'ext',
        label: 'Extension',
        value: 'clickhouse',
        serialized: '@ext:clickhouse',
      }),
    ).toBe('@ext:clickhouse');
    expect(serializeComposerTag({ id: 'mode', label: ' Plan ' })).toBe('Plan');
    expect(serializeComposerTag({ id: 'plain' })).toBe('plain');
  });

  it('returns trimmed label, value, and display text', () => {
    const tag = { id: 'file', label: ' File ', value: ' src/a.ts ' };

    expect(getComposerTagLabel(tag)).toBe('File');
    expect(getComposerTagValue(tag)).toBe('src/a.ts');
    expect(getComposerTagDisplay(tag)).toBe('src/a.ts');
    expect(getComposerTagDisplay({ id: 'goal', label: ' Goal ' })).toBe('Goal');
  });

  // 【補足】入力欄の上部に付いたタグは改行区切りで本文の前に並べ、空行を 1 つ挟んで
  // ユーザー本文を続ける。本文が空ならタグだけ、タグが無ければ本文だけ。
  it('builds prompts with tags before user text', () => {
    expect(
      buildComposerPrompt('do it', [
        { id: 'file', label: 'File', value: 'src/a.ts' },
        { id: 'goal', label: 'Goal' },
      ]),
    ).toBe('src/a.ts\nGoal\n\ndo it');
    expect(buildComposerPrompt('', [{ id: 'file', value: 'src/a.ts' }])).toBe(
      'src/a.ts',
    );
    expect(buildComposerPrompt('do it', [])).toBe('do it');
  });

  // 【補足】本文中に埋め込まれたインラインタグ（例: '@orders' の位置 8〜15）は、
  // その範囲を serialized 文字列で置き換える。上部タグ '<top />' は従来どおり先頭に付く。
  it('keeps inline tags at their editor positions', () => {
    expect(
      buildComposerPromptWithInlineTagPlacements(
        'explain @orders now',
        [{ id: 'top', serialized: '<top />' }],
        [
          {
            start: 8,
            end: 15,
            tag: { id: 'table', value: 'orders', serialized: '<table />' },
          },
        ],
      ),
    ).toBe('<top />\n\nexplain <table /> now');
  });

  // 【補足】負の開始位置・先行タグと重なる範囲・文字列長を超える範囲は無視され、
  // 正しい '<one />' と '<two />' だけが置換される。不正データで本文が壊れないための防御。
  it('ignores invalid and overlapping inline tag placements', () => {
    expect(
      replaceInlineTagPlacements('a @one and @two', [
        {
          start: -1,
          end: 2,
          tag: { id: 'negative', serialized: '<negative />' },
        },
        {
          start: 2,
          end: 6,
          tag: { id: 'one', serialized: '<one />' },
        },
        {
          start: 4,
          end: 12,
          tag: { id: 'overlap', serialized: '<overlap />' },
        },
        {
          start: 11,
          end: 15,
          tag: { id: 'two', serialized: '<two />' },
        },
        {
          start: 14,
          end: 99,
          tag: { id: 'beyond', serialized: '<beyond />' },
        },
      ]),
    ).toBe('a <one /> and <two />');
  });
});
