// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import katex from 'katex';
import {
  getReplySelectionRange,
  getSelectedReplyContent,
  getSelectedReplyText,
} from './selectionClipboard';

// 【補足】このファイルの役割: utils/selectionClipboard.ts のテスト（jsdom で DOM と選択範囲を扱う）。
// モデルの返答（Markdown を HTML に描画したもの）の一部をマウスで選択してコピーしたとき、
// クリップボードへ「プレーンテキスト（text）」と「元の Markdown に近い形（markdown）」の 2 形式を作る。
// components/messages/SelectionCopyMenu.tsx から呼ばれる。
// 描画済み HTML から選択部分だけを Markdown に戻す（逆変換する）のが難しい点で、テストは主に次を確認する:
//   - 部分選択でも見出し・太字・リンク・リスト番号・コードの言語・表の列などの書式を保つ
//   - コピーボタン・チャートの読み込み表示など、描画用の装飾（renderer chrome）はコピーしない
//     （data-selection-copy-ignore 属性や hidden などで判定）
//   - 境界に触れているだけの空の選択（例: 前の行の末尾から始まるドラッグ）で余計なマーカーを付けない
// 関数: getSelectedReplyContent（text と markdown の両方）、getSelectedReplyText（text のみ）、
//       getReplySelectionRange（現在のブラウザ選択から返答内の Range を取り出す）。

// 【補足】各テストで作った DOM を記録し、afterEach でまとめて削除・選択解除・モック復元する。
const bodies: HTMLElement[] = [];
afterEach(() => {
  for (const body of bodies.splice(0)) body.remove();
  vi.restoreAllMocks();
  window.getSelection()?.removeAllRanges();
});
// 【補足】HTML 文字列から返答本文に相当する div を作って document に追加する。
function fixture(html: string) {
  const body = document.createElement('div');
  body.innerHTML = html;
  document.body.append(body);
  bodies.push(body);
  return body;
}
// 【補足】start ノードの startOffset 文字目から end ノードの endOffset 文字目までを選択した Range を作り、
// getSelectedReplyContent の結果を返す（end 省略時は start と同じノードの末尾まで）。
// 末尾の `!` は「null ではない」と TypeScript に伝える非 null アサーション。
function select(
  body: HTMLElement,
  start: Node,
  startOffset: number,
  end = start,
  endOffset = start.textContent!.length,
) {
  const range = document.createRange();
  range.setStart(start, startOffset);
  range.setEnd(end, endOffset);
  return getSelectedReplyContent(body, range)!;
}

describe('selected reply clipboard content', () => {
  // 【補足】画像は markdown では ![alt](src) として残し、text では代替テキスト（alt）に置き換える。
  it('keeps images in selected Markdown and their descriptions in plain text', () => {
    const body = fixture(
      '<p>Before <img src="https://example.com/diagram.png" alt="diagram"> after.</p><ul><li><img src="https://example.com/item.png" alt="item"></li></ul>',
    );
    const range = document.createRange();
    range.selectNodeContents(body);
    expect(getSelectedReplyContent(body, range)).toEqual({
      text: 'Before diagram after.\nitem',
      markdown:
        'Before ![diagram](https://example.com/diagram.png) after.\n\n-   ![item](https://example.com/item.png)',
    });
  });
  // 【補足】画像が読み込めず代替表示（fallback chip: data-markdown-image-* 属性を持つ span）になっていても、
  // 属性から元の画像参照を復元する。src がない場合（document モード）は ![alt]() の形だけ残す。
  it('rebuilds the image reference from the fallback chip', () => {
    const body = fixture(
      '<p>Before <span data-markdown-image-alt="chart" data-markdown-image-src="https://example.invalid/x.png">chart</span> after.</p>',
    );
    const range = document.createRange();
    range.selectNodeContents(body);
    expect(getSelectedReplyContent(body, range)).toEqual({
      text: 'Before chart after.',
      markdown: 'Before ![chart](https://example.invalid/x.png) after.',
    });
  });
  it('keeps the reference shape for a chip without src (document mode)', () => {
    const body = fixture(
      '<p><span data-markdown-image-alt="diagram">Failed to load</span></p>',
    );
    const range = document.createRange();
    range.selectNodeContents(body);
    expect(getSelectedReplyContent(body, range)).toEqual({
      text: 'diagram',
      markdown: '![diagram]()',
    });
  });
  // 【補足】KaTeX（数式描画ライブラリ）で描画した数式は、内部に MathML と HTML の 2 重表現を持つ。
  // 全体を選択したときは元の TeX ソースを 1 回だけコピーする（インラインは $...$、ブロックは $$...$$）。
  it.each([false, true])(
    'copies one formula source for displayMode=%s',
    (displayMode) => {
      const formula = katex.renderToString('x^2 + 1', { displayMode });
      const body = fixture(
        displayMode
          ? `<p>Before</p>${formula}<p>After</p>`
          : `<p>Before ${formula} After</p>`,
      );
      const range = document.createRange();
      range.selectNodeContents(body);
      const result = getSelectedReplyContent(body, range)!;
      expect(result.text).toBe(
        displayMode ? 'Before\nx^2 + 1\nAfter' : 'Before x^2 + 1 After',
      );
      expect(result.markdown).toBe(
        displayMode
          ? 'Before\n\n$$\nx^2 + 1\n$$\n\nAfter'
          : 'Before $x^2 + 1$ After',
      );
    },
  );
  // 【補足】数式の一部（見えている "x" だけ）を選択した場合は、TeX ソース全体ではなく選択部分だけ。
  it('copies only the selected visible part of a formula', () => {
    const body = fixture(katex.renderToString('x^2 + 1'));
    const text = body.querySelector('.katex-html .mathnormal')!.firstChild!;
    expect(select(body, text, 0, text, 1)).toEqual({
      text: 'x',
      markdown: 'x',
    });
  });
  // 【補足】太字の一部だけを選択しても **bold** と書式を保つ。前後に同じ単語 "Same" があっても
  // 文字列検索ではなく DOM 位置で判定しているので巻き込まない。
  it('keeps partial bold ancestors and excludes adjacent repeated text', () => {
    const body = fixture('<p>Same <strong>Same bold text</strong> Same</p>');
    expect(
      select(body, body.querySelector('strong')!.firstChild!, 5, undefined, 9),
    ).toEqual({ text: 'bold', markdown: '**bold**' });
  });
  it('keeps partial heading, link and strikethrough formatting', () => {
    const body = fixture(
      '<h2>Heading</h2><p><a href="https://example.com">linked text</a> <del>removed</del></p>',
    );
    expect(
      select(body, body.querySelector('h2')!.firstChild!, 0, undefined, 4),
    ).toEqual({ text: 'Head', markdown: '## Head' });
    expect(
      select(body, body.querySelector('a')!.firstChild!, 2, undefined, 6)
        .markdown,
    ).toBe('[nked](https://example.com)');
    expect(
      select(body, body.querySelector('del')!.firstChild!, 0).markdown,
    ).toBe('~~removed~~');
  });
  // 【補足】Markdown 変換では "2." が番号付きリストと誤解されないよう "2\." とエスケープすることがあるが、
  // 見出しの中ではリストにならないのでエスケープしない（部分選択でも同様）。
  it('does not escape numbered heading punctuation, including partial text', () => {
    const body = fixture('<h2>2. Skills <code>/feat-dev</code></h2>');
    const range = document.createRange();
    range.selectNodeContents(body);
    expect(getSelectedReplyContent(body, range)!.markdown).toBe(
      '## 2. Skills `/feat-dev`',
    );
    expect(
      select(body, body.querySelector('h2')!.firstChild!, 0, undefined, 5)
        .markdown,
    ).toBe('## 2. Sk');
  });
  // 【補足】逆に、段落先頭の "2." はリスト化を防ぐため "2\." にエスケープし、
  // 本文中の文字としてのバックスラッシュも "\\" にエスケープする（必要なエスケープは残す）。
  it('keeps necessary paragraph and literal backslash escapes', () => {
    const body = fixture('<h3>2\\. Literal slash</h3><p>2. Ordinary text</p>');
    const range = document.createRange();
    range.selectNodeContents(body);
    expect(getSelectedReplyContent(body, range)!.markdown).toBe(
      '### 2\\\\. Literal slash\n\n2\\. Ordinary text',
    );
  });
  // 【補足】段落をまたぐ選択では段落区切り（空行）を保ち、引用（>）内の番号付きリストも
  // start="3" に従って 3. 4. と元の番号で出力する。選択外の "Fourth" の残りは含めない。
  it('retains paragraph boundaries and list/quote structure', () => {
    const body = fixture(
      '<p>First paragraph</p><p>Second paragraph</p><blockquote><ol start="3"><li>Third</li><li>Fourth</li></ol></blockquote>',
    );
    const result = select(
      body,
      body.querySelector('p')!.firstChild!,
      6,
      body.querySelectorAll('li')[1].firstChild!,
      3,
    );
    expect(result.text).toBe('paragraph\nSecond paragraph\nThird\nFou');
    expect(result.markdown).toContain('paragraph\n\nSecond paragraph');
    expect(result.markdown).toMatch(/> 3\.\s+Third/);
    expect(result.markdown).toMatch(/> 4\.\s+Fou/);
    expect(result.markdown).not.toContain('Fourth');
  });
  it('keeps the original number when selecting a later ordered-list item', () => {
    const body = fixture(
      '<ol start="3"><li>Third</li><li>Fourth</li><li>Fifth</li></ol>',
    );
    const text = body.querySelectorAll('li')[1].firstChild!;
    expect(select(body, text, 0, text, 4).markdown).toMatch(/^4\.\s+Four$/);
  });
  // 【補足】前の項目の末尾（Third の 5 文字目＝末尾）から始まる選択は、実質的に次の項目だけの選択とみなす。
  it('ignores an empty boundary at the end of the preceding list item', () => {
    const body = fixture('<ol start="3"><li>Third</li><li>Fourth</li></ol>');
    const items = body.querySelectorAll('li');
    const result = select(
      body,
      items[0].firstChild!,
      5,
      items[1].firstChild!,
      6,
    );
    expect(result.markdown).toMatch(/^4\.\s+Fourth$/);
  });
  // 【補足】コードブロックの一部を選択したら、その部分だけを言語付きのコードフェンス（```python）で囲む。
  // 言語名は data-selection-code-language 属性から取る。
  it('closes fences around a subset of code without copying surrounding lines', () => {
    const body = fixture(
      '<div data-selection-code-language="python"><pre><code>first\n  selected\nlast</code></pre></div>',
    );
    const text = body.querySelector('code')!.firstChild!;
    expect(select(body, text, 6, text, 16)).toEqual({
      text: '  selected',
      markdown: '```python\n  selected\n```',
    });
  });
  // 【補足】コード内に ``` が含まれる場合は、それより長い ```` でフェンスを作り、途中で閉じないようにする。
  // コードブロックのヘッダー（言語名表示・Copy ボタン）は data-selection-copy-ignore で除外される。
  it('preserves code indentation/language and uses a safe fence for highlighted code', () => {
    const body = fixture(
      '<div data-selection-code-language="typescript"><div data-selection-copy-ignore>typescript<button>Copy</button></div><pre><code><span>  one</span>\n```\n  two\n</code></pre></div>',
    );
    const range = document.createRange();
    range.selectNodeContents(body);
    const result = getSelectedReplyContent(body, range)!;
    expect(result.text).toBe('  one\n```\n  two');
    expect(result.markdown).toBe('````typescript\n  one\n```\n  two\n````');
    expect(result.markdown).not.toContain('Copy');
  });
  // 【補足】表の一部（Alpha 行の Value 列〜Beta 行の Name 列）を選択した場合:
  //   - Markdown の表として成立させるため、選択外のヘッダーやセルは空欄で残す
  //   - セル内の "|" は表の区切りと誤解されないよう "\|" にエスケープ
  //   - 操作用の列（Actions、+ ボタン）や表上部の「2 rows Copy table」は除外
  it('copies selected table columns with empty unselected headers and escaped pipes', () => {
    const body = fixture(
      '<div data-selection-copy-ignore>2 rows Copy table</div><table><thead><tr><th data-selection-copy-ignore>Actions</th><th>Name</th><th>Value</th></tr></thead><tbody><tr><td data-selection-copy-ignore>+</td><td>Alpha</td><td>A|B</td></tr><tr><td data-selection-copy-ignore>+</td><td>Beta</td><td>C</td></tr></tbody></table>',
    );
    const cells = body.querySelectorAll(
      'tbody td:not([data-selection-copy-ignore])',
    );
    const result = select(
      body,
      cells[1].firstChild!,
      0,
      cells[2].firstChild!,
      4,
    );
    expect(result.markdown).toBe(
      '|  |  |\n| --- | --- |\n|  | A\\|B |\n| Beta |  |',
    );
    expect(result.text).toBe('A|B\nBeta');
    expect(result.markdown).not.toMatch(/Name|Value|Alpha|Copy|Actions/);
  });
  // 【補足】表全体を選択した場合、ボタン（Filter）、aria-hidden の列、詳細表示用の隠し行は含めない。
  // text 形式ではセルをタブ区切り（スプレッドシートに貼り付けやすい形）にする。
  it('copies only visible table rows and omits controls', () => {
    const body = fixture(
      '<div data-selection-copy-ignore>2 rows</div><table><tr><th data-selection-copy-ignore>Actions</th><th>Name<button>Filter</button></th><th>Value</th><th aria-hidden="true"></th></tr><tr><td data-selection-copy-ignore>+</td><td>Alpha</td><td>42</td><td aria-hidden="true"></td></tr><tr><td data-selection-copy-ignore colspan="3">Hidden details</td></tr></table>',
    );
    const range = document.createRange();
    range.selectNodeContents(body);
    expect(getSelectedReplyContent(body, range)).toEqual({
      text: 'Name\tValue\nAlpha\t42',
      markdown: '| Name | Value |\n| --- | --- |\n| Alpha | 42 |',
    });
  });
  // 【補足】HTML 上の改行文字（ブロック間の空白）や描画用の入れ子 div を、余計な改行・空行としてコピーしない。
  it('does not turn renderer wrappers and inter-block whitespace into data', () => {
    const body = fixture(
      '<ol>\n<li>First</li>\n<li>Second</li>\n</ol>\n<table><tr><td><div><div>Alpha</div></div></td><td><div>42</div></td></tr></table>',
    );
    const range = document.createRange();
    range.selectNodeContents(body);
    expect(getSelectedReplyContent(body, range)!.text).toBe(
      'First\nSecond\nAlpha\t42',
    );
  });
  // 【補足】チェックボックス付きのタスクリスト（GFM の - [x] / - [ ]）は、見えているテキストを選択すれば
  // チェック状態も Markdown に復元する（チェックボックス自体を選択範囲に含めなくてもよい）。
  it('preserves completed and incomplete tasks when selecting their visible text', () => {
    const body = fixture(
      '<ul><li><input type="checkbox" checked disabled> Done</li><li><input type="checkbox" disabled> Pending</li></ul>',
    );
    const items = body.querySelectorAll('li');
    const result = select(body, items[0].lastChild!, 1, items[1].lastChild!, 8);
    expect(result.text).toBe('Done\n Pending');
    expect(result.markdown).toMatch(/-\s+\[x\]\s+Done/);
    expect(result.markdown).toMatch(/-\s+\[ \]\s+Pending/);
    expect(select(body, items[1].lastChild!, 1, undefined, 5).markdown).toMatch(
      /-\s+\[ \]\s+Pend/,
    );
  });
  // 【補足】選択が Done の末尾から始まり Later の先頭で終わる（どちらも 0 文字）場合、
  // 中身のない端の項目にタスクマーカーを付けない。splitText でテキストノードを分割し境界を作っている。
  it('does not add task markers for empty selection boundaries', () => {
    const body = fixture(
      '<ul><li><input type="checkbox" checked disabled> Done</li><li><input type="checkbox" disabled> Pending</li><li><input type="checkbox" disabled> Later</li></ul>',
    );
    const items = body.querySelectorAll('li');
    for (const item of items) (item.lastChild as Text).splitText(1);
    const result = select(body, items[0].lastChild!, 4, items[2].lastChild!, 0);
    expect(result.text).toBe(' Pending');
    expect(result.markdown).toMatch(/^-\s+\[ \]\s+Pending$/);
  });
  // 【補足】返答本文の外の選択や、選択なしの場合は null（コピーメニューを出さない）。
  it('rejects outside and empty ranges', () => {
    const body = fixture('<p>Inside</p>');
    const outside = fixture('Outside');
    const range = document.createRange();
    range.selectNodeContents(outside);
    expect(getSelectedReplyContent(body, range)).toBeNull();
    window.getSelection()!.addRange(range);
    expect(getReplySelectionRange(body)).toBeNull();
    window.getSelection()!.removeAllRanges();
    expect(getReplySelectionRange(body)).toBeNull();
  });
});

// 【補足】getSelectedReplyText（プレーンテキストのみ版）のテスト。Markdown 記号は付けず、
// 画像の代替表示はファイルパスなどの表示文字ではなく alt を使う。コピーできる文字がなければ null。
describe('selected reply plain text', () => {
  it('returns rendered text without converting Markdown', () => {
    const body = fixture('<p>Before <strong>bold</strong> after.</p>');
    const range = document.createRange();
    range.selectNodeContents(body);
    expect(getSelectedReplyText(body, range)).toBe('Before bold after.');
  });

  it('returns null when the selection has no copyable text', () => {
    const body = fixture('<p><img src="https://example.com/a.png" alt=""></p>');
    const range = document.createRange();
    range.selectNodeContents(body);
    expect(getSelectedReplyText(body, range)).toBeNull();
  });

  it('reads the image fallback chip as the alt of the img it replaces', () => {
    const body = fixture(
      '<p>Before <span data-markdown-image-alt="diagram">/Users/foo/shot.png</span> after.</p>',
    );
    const range = document.createRange();
    range.selectNodeContents(body);
    expect(getSelectedReplyText(body, range)).toBe('Before diagram after.');
  });

  it('keeps the empty-alt fallback chip extraction empty', () => {
    const body = fixture(
      '<p><span data-markdown-image-alt="">Failed to load</span></p>',
    );
    const range = document.createRange();
    range.selectNodeContents(body);
    expect(getSelectedReplyText(body, range)).toBeNull();
  });
});

// 【補足】入れ子のリスト・表のセル内ブロックなど、入れ子構造の選択境界に関するテスト。
describe('nested selection boundaries', () => {
  // 【補足】子リストだけを選択した場合、選択していない親項目の番号やマーカー（4. や - [x]）は付けない。
  it.each([
    [
      '<ol start="4"><li>Parent<ol><li>Sub one</li><li>Sub two</li></ol></li></ol>',
      'ol ol',
      '1.  Sub one\n2.  Sub two',
    ],
    [
      '<ul><li>Parent<ul><li>Child one</li></ul></li></ul>',
      'ul ul',
      '-   Child one',
    ],
    [
      '<ul><li><input type="checkbox" disabled checked>Parent<ul><li>Child one</li></ul></li></ul>',
      'ul ul',
      '-   Child one',
    ],
  ])('omits unselected ancestor markers in %s', (html, selector, expected) => {
    const body = fixture(html);
    const range = document.createRange();
    range.selectNodeContents(body.querySelector(selector)!);
    expect(getSelectedReplyContent(body, range)!.markdown).toBe(expected);
  });

  it('retains selected parent text and nested list structure', () => {
    const body = fixture(
      '<ul><li>Parent item<ul><li>Child one</li><li>Child two</li></ul></li></ul>',
    );
    const range = document.createRange();
    range.selectNodeContents(body);
    expect(getSelectedReplyContent(body, range)).toEqual({
      text: 'Parent item\nChild one\nChild two',
      markdown: '-   Parent item\n    -   Child one\n    -   Child two',
    });
  });

  // 【補足】セル内でインライン文字（42）の後にブロック（div）が続く場合、くっつけて "42sub" にせず空白で区切る。
  it('separates inline content from following cell blocks', () => {
    const body = fixture(
      '<table><tbody><tr><td>42<div>sub</div></td></tr></tbody></table>',
    );
    const range = document.createRange();
    range.selectNodeContents(body);
    expect(getSelectedReplyContent(body, range)!.text).toBe('42 sub');
  });
});

// 【補足】コードレビューで見つかった不具合の再発防止テスト（regression test）群。
describe('review regressions', () => {
  // 【補足】タスク項目内の 2 段落目（Note）だけを選択した場合、チェック状態 [x]/[ ] は付けない。
  it.each(['checked', ''])('omits an unselected task state (%s)', (checked) => {
    const body = fixture(
      `<ul><li><p><input type="checkbox" ${checked} disabled> Task</p><p>Note</p></li></ul>`,
    );
    const note = body.querySelectorAll('p')[1].firstChild!;
    const result = select(body, note, 0);
    expect(result.text).toBe('Note');
    expect(result.markdown).not.toMatch(/\[[x ]\]/);
  });
  it('omits task state when a drag starts at the end of its task line', () => {
    const body = fixture(
      '<ul><li><p><input type="checkbox" checked disabled> Task</p><p>Note</p></li></ul>',
    );
    const paragraphs = body.querySelectorAll('p');
    const result = select(
      body,
      paragraphs[0].lastChild!,
      5,
      paragraphs[1].firstChild!,
      4,
    );
    expect(result.text).toBe('Note');
    expect(result.markdown).not.toMatch(/\[[x ]\]/);
  });
  // 【補足】<li value="..."> で番号が明示されていれば、0 や負数も含めてその番号と続く連番を使う。
  it.each(['2', '0', '-2'])(
    'honors explicit list value %s and subsequent ordinals',
    (value) => {
      const body = fixture(
        `<ol><li value="${value}">First</li><li>Next</li></ol>`,
      );
      const range = document.createRange();
      range.selectNodeContents(body);
      expect(getSelectedReplyContent(body, range)!.markdown).toBe(
        `${value}.  First\n${Number(value) + 1}.  Next`,
      );
    },
  );
  // 【補足】入れ子の子項目（Child）から外側の次の兄弟項目（Next）まで選択した場合、
  // 親を選んでいないので両者を同じ階層の連続した項目として出力する。
  it.each([
    [
      '<ul><li>Parent<ul><li>Child</li></ul></li><li>Next</li></ul>',
      '-   Child\n-   Next',
    ],
    [
      '<ol><li>Parent<ol><li>Child</li></ol></li><li>Next</li></ol>',
      '1.  Child\n2.  Next',
    ],
    [
      '<ul><li>A<ul><li>B<ul><li>Child</li></ul></li></ul></li><li>Next</li></ul>',
      '-   Child\n-   Next',
    ],
  ])(
    'separates nested subsets from following siblings: %s',
    (html, markdown) => {
      const body = fixture(html);
      const items = body.querySelectorAll('li');
      const child = [...items].find((item) => item.textContent === 'Child')!;
      const next = items[items.length - 1];
      expect(select(body, child.firstChild!, 0, next.firstChild!, 4)).toEqual({
        text: 'Child\nNext',
        markdown,
      });
    },
  );
  it('retains ordered-list continuation indentation', () => {
    const body = fixture(
      '<ol start="3"><li>Parent<ol><li>Sub one</li><li>Sub two</li></ol></li></ol>',
    );
    const range = document.createRange();
    range.selectNodeContents(body);
    expect(getSelectedReplyContent(body, range)!.markdown).toBe(
      '3.  Parent\n    1.  Sub one\n    2.  Sub two',
    );
  });
  // 【補足】以下 3 件は表の境界: 段落の末尾からセルの先頭（0 文字）までのような中身のない選択は null。
  // 行の先頭/末尾に触れているだけの行は選択に含めない。
  it('rejects a content-free selection touching a table boundary', () => {
    const body = fixture('<p>Before</p><table><tr><td>Cell</td></tr></table>');
    expect(
      select(
        body,
        body.querySelector('p')!.firstChild!,
        6,
        body.querySelector('td')!.firstChild!,
        0,
      ),
    ).toBeNull();
  });
  it('omits a body row touched only at its start boundary', () => {
    const body = fixture(
      '<p>Para</p><table><tr><th>A</th><th>B</th></tr><tr><td>Cell</td><td>Data</td></tr></table>',
    );
    expect(
      select(
        body,
        body.querySelector('p')!.firstChild!,
        0,
        body.querySelector('td')!.firstChild!,
        0,
      ),
    ).toEqual({
      text: 'Para\nA\tB',
      markdown: 'Para\n\n| A | B |\n| --- | --- |',
    });
  });
  it('omits a preceding row touched only at its end boundary', () => {
    const body = fixture(
      '<table><tr><td>First</td></tr><tr><td>Next</td></tr></table><p>After</p>',
    );
    expect(
      select(
        body,
        body.querySelector('td')!.firstChild!,
        5,
        body.querySelector('p')!.firstChild!,
        5,
      ),
    ).toEqual({
      text: 'Next\nAfter',
      markdown: '|  |\n| --- |\n| Next |\n\nAfter',
    });
  });
  // 【補足】空白 1 文字だけの選択は、コピーする意味がないので null。
  it('rejects whitespace-only projections', () => {
    const body = fixture('<p>Hello world</p>');
    expect(
      select(body, body.querySelector('p')!.firstChild!, 5, undefined, 6),
    ).toBeNull();
  });
  // 【補足】段落（<p>）で包まれた「ゆるい（loose）」リストでも、[x] とテキストを別の行に分けない。
  // 正規表現の [^\S\n]+ は「改行以外の空白 1 文字以上」。
  it('keeps loose task state on the same line as its selected text', () => {
    const body = fixture(
      '<ul><li><p><input type="checkbox" checked disabled> Done</p></li><li><p><input type="checkbox" disabled> Pending</p></li></ul>',
    );
    const paragraphs = body.querySelectorAll('p');
    const result = select(
      body,
      paragraphs[0].lastChild!,
      1,
      paragraphs[1].lastChild!,
      8,
    );
    expect(result.markdown).toMatch(/-\s+\[x\][^\S\n]+Done/);
    expect(result.markdown).toMatch(/-\s+\[ \][^\S\n]+Pending/);
  });
  it.each([
    ['<td>Alpha</td><td></td><td>42</td>', 'Alpha\t\t42'],
    ['<td></td><td>42</td><td></td>', '\t42\t'],
  ])('retains selected empty table fields in %s', (cells, expected) => {
    // 【補足】空のセルもタブ区切りの位置として残し、列がずれないようにする。
    const body = fixture(
      `<table><tr><th>Name</th><th>Value</th><th>Extra</th></tr><tr>${cells}</tr></table>`,
    );
    const range = document.createRange();
    range.selectNodeContents(body);
    expect(getSelectedReplyContent(body, range)!.text).toBe(
      `Name\tValue\tExtra\n${expected}`,
    );
  });
  it('keeps original ordinals across blank ordered-list items', () => {
    const body = fixture(
      '<ol start="3"><li>Third</li><li></li><li>Fifth</li></ol>',
    );
    const range = document.createRange();
    range.selectNodeContents(body);
    expect(getSelectedReplyContent(body, range)!.markdown).toMatch(
      /^5\.\s+Fifth$/m,
    );
  });
  it.each([
    [
      '<img src="https://example.com/diagram.png" alt="">',
      '![](https://example.com/diagram.png)',
    ],
    ['<hr>', '* * *'],
  ])('keeps Markdown-only selections: %s', (html, expected) => {
    // 【補足】alt なし画像や水平線のように text は空でも Markdown には意味がある選択は、null にせず残す。
    const body = fixture(html);
    const range = document.createRange();
    range.selectNodeContents(body);
    expect(getSelectedReplyContent(body, range)).toEqual({
      text: '',
      markdown: expected,
    });
  });
  it.each([
    '<svg><text>Node A</text></svg>',
    '<span data-markdown-chart-loading="true">Rendering chart</span>',
    '<div class="markdown-chart-error">Chart render failed.</div>',
    '<a data-footnote-backref href="#internal">↩</a>',
    '<div class="markdown-chart-data-view" hidden><div class="markdown-chart-data-notice">Showing 2 of 900 rows.</div><table><tr><th>region</th></tr><tr><td>EMEA</td></tr></table></div>',
    '<div hidden>No data</div>',
  ])('excludes renderer chrome: %s', (html) => {
    // 【補足】描画用の装飾（SVG 図・チャートの読み込み中/エラー表示・脚注の戻りリンク・隠しデータ表）は除外する。
    const body = fixture(`<p>Before</p>${html}<p>After</p>`);
    const range = document.createRange();
    range.selectNodeContents(body);
    expect(getSelectedReplyContent(body, range)).toEqual({
      text: 'Before\nAfter',
      markdown: 'Before\n\nAfter',
    });
  });
  it('retains hard line breaks', () => {
    const body = fixture('<p>one<br>two</p>');
    const range = document.createRange();
    range.selectNodeContents(body);
    expect(getSelectedReplyContent(body, range)!.text).toBe('one\ntwo');
  });
  // 【補足】チャートのデータ表が表示されているときは表をコピーするが、「900 行中 2 行を表示」の注記は除外。
  it('keeps visible chart data without the truncation notice', () => {
    const body = fixture(
      '<div class="markdown-chart-data-view"><div class="markdown-chart-data-notice">Showing 2 of 900 rows.</div><table><tr><th>region</th></tr><tr><td>EMEA</td></tr></table></div>',
    );
    const range = document.createRange();
    range.selectNodeContents(body);
    expect(getSelectedReplyContent(body, range)).toEqual({
      text: 'region\nEMEA',
      markdown: '| region |\n| --- |\n| EMEA |',
    });
  });
  // 【補足】Firefox などでは Ctrl+ドラッグで離れた複数範囲を選択できる。その場合は扱わず null を返し、
  // ブラウザ標準のコピーに任せる。document.getSelection をモックして rangeCount=2 の状況を作っている。
  it('rejects multiple disjoint ranges without affecting native selection', () => {
    const body = fixture('<p>First</p><p>Second</p>');
    const ranges = [...body.querySelectorAll('p')].map((p) => {
      const range = document.createRange();
      range.selectNodeContents(p);
      return range;
    });
    vi.spyOn(document, 'getSelection').mockReturnValue({
      isCollapsed: false,
      rangeCount: 2,
      getRangeAt: (index: number) => ranges[index],
    } as Selection);
    expect(getReplySelectionRange(body)).toBeNull();
  });
  // 【補足】Web Shell がホストページに Shadow DOM（外部 CSS から隔離された DOM 部分木）として埋め込まれる場合、
  // 通常の getRangeAt はシャドウ境界の外側（host 要素）しか返さない。
  // そのため getComposedRanges({ shadowRoots }) でシャドウ内部の正確な範囲を取得することを確認する。
  it('uses composed ranges for a reply inside a ShadowRoot', () => {
    const host = fixture('');
    const shadow = host.attachShadow({ mode: 'open' });
    const body = document.createElement('div');
    body.textContent = 'Shadow reply';
    shadow.append(body);
    const outer = document.createRange();
    outer.selectNode(host);
    const composed = {
      startContainer: body.firstChild!,
      startOffset: 0,
      endContainer: body.firstChild!,
      endOffset: 6,
    };
    const composedRanges = vi.fn(() => [composed]);
    vi.spyOn(document, 'getSelection').mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => outer,
      getComposedRanges: composedRanges,
    } as unknown as Selection);
    expect(getReplySelectionRange(body)?.toString()).toBe('Shadow');
    expect(composedRanges).toHaveBeenCalledWith({ shadowRoots: [shadow] });
  });
});
