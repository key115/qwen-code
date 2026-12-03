import TurndownService from 'turndown';

// 【補足】このファイルの役割: アシスタントの返信（描画済み HTML）でユーザーが選択した範囲を、
// クリップボード用の「プレーンテキスト」と「Markdown」に変換する。
// 呼び出し元:
//   - components/messages/SelectionCopyMenu.tsx: 選択時に出るコピーメニュー（getReplySelectionRange /
//     getSelectedReplyContent）
//   - components/messages/AssistantMessage.tsx: 返信全体の「テキストとしてコピー」（getSelectedReplyText）
// 処理の大きな流れ:
//   1. getReplySelectionRange で選択範囲（Range）を取得（Shadow DOM 内でも動くよう対応）
//   2. cloneSelected で、選択範囲に含まれる部分だけを DOM ごと複製する（ボタンや非表示要素は除外し、
//      数式・チェックボックス・番号付きリスト・表の列位置などの情報を data-* 属性で付け足す）
//   3. 複製した DOM を plainText（独自実装）または turndown ライブラリ（HTML→Markdown 変換）で文字列化
// transcript（`/export html`）用ビルドでは selectionClipboard.transcript-stub.ts に差し替えられる。

// 【補足】コピー対象から除外する要素の CSS セレクター。明示的な除外指定、非表示要素、チャートの注記、
// 脚注の戻りリンク、ローディング/エラー表示、KaTeX の MathML（読み上げ用の重複）、フォーム部品、SVG 等。
// `[aria-hidden="true"]:not(.katex-html)` は「画面に見えている数式（katex-html）は除外しない」ための例外。

const IGNORED =
  '[data-selection-copy-ignore], [hidden], .markdown-chart-data-notice, [data-footnote-backref], [data-markdown-chart-loading], .markdown-chart-error, [aria-hidden="true"]:not(.katex-html), .katex-mathml, button, select, input, textarea, svg, style, script';
// 【補足】プレーンテキスト化の際に「ブロック要素」として前後で改行を入れるタグ名。
const BLOCKS = /^(P|H[1-6]|DIV|SECTION|BLOCKQUOTE|UL|OL|LI|PRE|TR)$/;

// 【補足】body（返信の本文要素）の中に完全に収まる、空でない単一の選択範囲を返す。条件を満たさなければ null。
// Web Shell は Shadow DOM 内に描画されることがある。Shadow DOM 内の選択は通常の
// document.getSelection() ではホスト要素の位置に丸められてしまうため、新しいブラウザ API の
// getComposedRanges（あれば）で Shadow DOM 内の実際の境界を取り直して Range を作り直す。
// `?.()` は「メソッドが存在すれば呼ぶ」オプショナル呼び出し（古いブラウザ対策）。
export function getReplySelectionRange(body: HTMLElement): Range | null {
  const root = body.getRootNode() as Document | ShadowRoot;
  const selection =
    (root as Document).getSelection?.() ?? body.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1)
    return null;
  let range = selection.getRangeAt(0);
  if (root instanceof ShadowRoot) {
    const composed = (
      selection as Selection & {
        getComposedRanges?: (options: {
          shadowRoots: ShadowRoot[];
        }) => StaticRange[];
      }
    ).getComposedRanges?.({ shadowRoots: [root] })[0];
    if (composed) {
      range = body.ownerDocument.createRange();
      range.setStart(composed.startContainer, composed.startOffset);
      range.setEnd(composed.endContainer, composed.endOffset);
    }
  }
  return !range.collapsed &&
    body.contains(range.startContainer) &&
    body.contains(range.endContainer)
    ? range
    : null;
}

// 【補足】node を再帰的に辿り、range と交差する部分だけを複製した DOM を返す（交差しなければ null）。
// 主な特別扱い:
//   - IGNORED に該当する要素は捨てる
//   - KaTeX 数式（.katex）: 見えている数式全体が選択されていれば、元の TeX ソース（annotation 要素）を
//     data-selection-copy-math 付きの span にして返す（Markdown では $...$ / $$...$$ になる）。
//     一部だけの選択なら見た目のテキストとして扱う
//   - テキストノード: 選択範囲の開始/終了位置で切り出す
//   - 番号付きリスト（OL）: 一部の項目だけ選択しても元の番号を保つよう、各 LI に番号を data 属性で記録
//   - タスクリスト（チェックボックス付き LI）: 「[x] 」「[ ] 」のマーカー span を先頭に挿入
//   - 表のセル: 元の列番号（cellIndex）を記録し、一部の列だけ選択しても列を揃えられるようにする
// 子を持たない要素は、BR/HR/IMG と表のセル以外は捨てる（空の div などを残さない）。
function cloneSelected(node: Node, range: Range): Node | null {
  if (!range.intersectsNode(node)) return null;
  if (node instanceof Element && node.matches(IGNORED)) return null;
  if (node instanceof Element && node.matches('.katex')) {
    const source = node.querySelector(
      'annotation[encoding="application/x-tex"]',
    )?.textContent;
    const visible = node.querySelector('.katex-html');
    if (source && visible) {
      const walker = node.ownerDocument.createTreeWalker(
        visible,
        NodeFilter.SHOW_TEXT,
      );
      const first = walker.nextNode();
      let last = first;
      while (walker.nextNode()) last = walker.currentNode;
      if (
        first &&
        last &&
        range.comparePoint(first, 0) === 0 &&
        range.comparePoint(last, last.textContent!.length) === 0
      ) {
        const math = node.ownerDocument.createElement('span');
        math.dataset.selectionCopyMath = node.closest('.katex-display')
          ? 'display'
          : 'inline';
        math.textContent = source;
        return math;
      }
      return cloneSelected(visible, range);
    }
  }
  if (node.nodeType === Node.TEXT_NODE) {
    const start = node === range.startContainer ? range.startOffset : 0;
    const end =
      node === range.endContainer ? range.endOffset : node.textContent!.length;
    return end > start
      ? node.ownerDocument!.createTextNode(node.textContent!.slice(start, end))
      : null;
  }
  // 【補足】cloneNode(false) は子を含まない浅いコピー。子は下のループで選択部分だけ追加していく。
  // checkbox: この LI 直下（または先頭の p 直下）にある、無効化されたチェックボックス（Markdown の
  // タスクリスト「- [ ]」を描画したもの）。taskHost はマーカーを挿入する先（LI 自身か、その p の複製）。
  const clone = node.cloneNode(false);
  const checkbox =
    node instanceof HTMLLIElement
      ? node.querySelector<HTMLInputElement>(
          ':scope > input[type="checkbox"][disabled], :scope > p > input[type="checkbox"][disabled]:first-child',
        )
      : null;
  let taskHost: Node | null = checkbox?.parentElement === node ? clone : null;
  let ordinal = node instanceof HTMLOListElement ? node.start : 0;
  for (const child of node.childNodes) {
    const selected = cloneSelected(child, range);
    if (child === checkbox?.parentElement) taskHost = selected;
    if (clone instanceof HTMLOListElement && child instanceof HTMLLIElement) {
      if (child.hasAttribute('value')) ordinal = child.value;
      if (selected instanceof HTMLLIElement)
        selected.dataset.selectionCopyOrdinal = String(ordinal);
      ordinal++;
    }
    if (selected) clone.appendChild(selected);
  }
  // 【補足】リスト項目の後処理:
  //   - 中身が空（画像も無い）なら捨てる
  //   - 中身が入れ子リストだけ（選択範囲がこの項目の本文を含まない）なら、自身の行頭記号を出さないよう
  //     list-wrapper として印を付ける（Markdown 変換時は中身だけ出力する）
  //   - タスクリストならチェック状態のマーカーを付ける
  if (clone instanceof HTMLLIElement) {
    if (!clone.textContent?.trim() && !clone.querySelector('img')) return null;
    const onlyNestedLists = Array.from(clone.childNodes).every(
      (child) =>
        child.nodeName === 'UL' ||
        child.nodeName === 'OL' ||
        (child.nodeType === Node.TEXT_NODE && !child.textContent?.trim()),
    );
    if (onlyNestedLists) clone.dataset.selectionCopyListWrapper = '';
    if (checkbox && taskHost && !onlyNestedLists) {
      const marker = clone.ownerDocument.createElement('span');
      marker.dataset.selectionCopyTask = checkbox.checked ? '[x] ' : '[ ] ';
      marker.textContent = marker.dataset.selectionCopyTask;
      taskHost.insertBefore(marker, taskHost.firstChild);
    }
  }
  // 【補足】表の行が空になった場合、行全体が選択範囲に含まれていなければ捨てる
  // （範囲の端でかすっただけの行を出力しない）。行全体が選択されていれば空行として残す。
  if (
    clone instanceof HTMLTableRowElement &&
    !clone.textContent?.trim() &&
    !clone.querySelector('img') &&
    !(
      range.comparePoint(node, 0) === 0 &&
      range.comparePoint(node, node.childNodes.length) === 0
    )
  )
    return null;
  if (clone instanceof HTMLTableCellElement) {
    clone.dataset.copyColumn = String((node as HTMLTableCellElement).cellIndex);
  }
  return clone.hasChildNodes() ||
    (node instanceof Element && ['BR', 'HR', 'IMG'].includes(node.tagName)) ||
    node instanceof HTMLTableCellElement
    ? clone
    : null;
}

// 【補足】複製した DOM をプレーンテキストに変換する（innerText に近いが、コピー用に独自調整）。
//   - タスクマーカーは出さない（プレーンテキストではチェック記号不要）
//   - ブロック要素間の空白だけのテキストノード（HTML のインデント由来）は無視
//   - 画像は alt テキスト、BR は改行、PRE はそのまま
//   - 表のセルはタブ区切り、行は改行で区切る（スプレッドシートに貼り付けやすい形式）
//   - ブロック要素の前後には改行を補う
function plainText(node: Node): string {
  if (node instanceof Element && node.hasAttribute('data-selection-copy-task'))
    return '';
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node.textContent ?? '';
    return !text.trim() &&
      /^(DIV|UL|OL|TABLE|THEAD|TBODY|TR)$/.test(node.parentNode?.nodeName ?? '')
      ? ''
      : text;
  }
  const tag = node.nodeName;
  if (
    node instanceof Element &&
    node.getAttribute('data-selection-copy-math') === 'display'
  )
    return `${node.textContent}\n`;
  if (node instanceof HTMLImageElement) return node.alt;
  if (node instanceof Element && node.hasAttribute('data-markdown-image-alt'))
    return node.getAttribute('data-markdown-image-alt') ?? '';
  if (tag === 'BR') return '\n';
  if (tag === 'PRE') return `${node.textContent}\n`;
  const children = Array.from(node.childNodes).reduce((text, child) => {
    const value = plainText(child);
    const startsBlock =
      BLOCKS.test(child.nodeName) ||
      (child instanceof Element &&
        child.getAttribute('data-selection-copy-math') === 'display');
    const separator =
      value && startsBlock && text && !text.endsWith('\n') ? '\n' : '';
    return text + separator + value;
  }, '');
  if (tag === 'TD' || tag === 'TH')
    return `${children.replace(/^\n+|\n+$/g, '').replace(/\n+/g, ' ')}\t`;
  if (tag === 'TR') return `${children.replace(/\t$/, '')}\n`;
  return BLOCKS.test(tag) ? `${children.replace(/\n+$/, '')}\n` : children;
}

// 【補足】turndown は HTML を Markdown に変換するライブラリ。見出しは `#` 形式（atx）、
// コードブロックはフェンス（```）形式、箇条書き記号は `-` を使う設定。
// 以下の addRule で、cloneSelected が付けた data-* 属性に応じた独自の変換ルールを追加する
// （filter で対象ノードを選び、replacement で出力文字列を返す）。
const markdown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
});
// 【補足】番号付きリスト項目: 記録した元の番号で「3.  」のように出力し、複数行の中身は番号の幅だけ字下げする。
markdown.addRule('orderedListItem', {
  filter: (node) => node.hasAttribute('data-selection-copy-ordinal'),
  replacement: (content, node) => {
    const prefix = `${node.dataset.selectionCopyOrdinal}.  `;
    const trailing = content.endsWith('\n') ? '\n' : '';
    const indented = (content.replace(/^\n+|\n+$/g, '') + trailing).replace(
      /\n/g,
      `\n${' '.repeat(prefix.length)}`,
    );
    return prefix + indented + (node.nextSibling ? '\n' : '');
  },
});
// 【補足】入れ子リストだけを含む項目: 自身の行頭記号は出さず中身だけを出力する。
markdown.addRule('unselectedListAncestor', {
  filter: (node) => node.hasAttribute('data-selection-copy-list-wrapper'),
  replacement: (content, node) =>
    content + (node.nextSibling && !content.endsWith('\n') ? '\n' : ''),
});
// 【補足】数式: ブロック数式は $$ ... $$、インライン数式は $...$ として TeX ソースを出力する。
markdown.addRule('math', {
  filter: (node) => node.hasAttribute('data-selection-copy-math'),
  replacement: (_content, node) =>
    node.dataset.selectionCopyMath === 'display'
      ? `\n\n$$\n${node.textContent}\n$$\n\n`
      : `$${node.textContent}$`,
});
// 【補足】見出し: turndown 標準は「1. はじめに」のような見出しの数字を `1\.` とエスケープしてしまう
// （リストと誤認されないため）が、見出し内では不要なのでエスケープを戻す。
markdown.addRule('heading', {
  filter: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'],
  replacement: (content, node) => {
    const prefix = '#'.repeat(Number(node.nodeName[1]));
    return `\n\n${prefix} ${content.replace(/^(\d+)\\\.(?= )/, '$1.')}\n\n`;
  },
});
// 【補足】タスクリストのマーカー（[x] / [ ]）をそのまま出力する。
markdown.addRule('taskCheckbox', {
  filter: (node) => node.hasAttribute('data-selection-copy-task'),
  replacement: (_content, node) => node.dataset.selectionCopyTask ?? '',
});
// 【補足】画像が読み込めず代替表示になっている要素を、data 属性の alt / src から Markdown の画像記法に戻す。
markdown.addRule('imageFallback', {
  filter: (node) => node.hasAttribute('data-markdown-image-alt'),
  replacement: (_content, node) =>
    `![${node.getAttribute('data-markdown-image-alt') ?? ''}](${
      node.getAttribute('data-markdown-image-src') ?? ''
    })`,
});
// 【補足】取り消し線（del / s）を GFM の ~~...~~ にする（turndown 標準には無い）。
markdown.addRule('strikethrough', {
  filter: ['del', 's'],
  replacement: (content) => `~~${content}~~`,
});
// 【補足】表を GFM（GitHub Flavored Markdown）の表記法に変換する。
//   1. 各セルに記録した元の列番号を集め、出力する列の一覧を作る（一部の列だけ選択された場合に対応）
//   2. 各行を「| a | b |」形式にする。セル内の改行は空白に、`|` は `\|` にエスケープ
//   3. 先頭行に th があれば見出し行として使い、無ければ空の見出し行を作る（GFM の表は見出し行が必須）
markdown.addRule('table', {
  filter: 'table',
  replacement: (_content, node) => {
    const rows = Array.from((node as HTMLTableElement).rows);
    const columns = [
      ...new Set(
        rows.flatMap((row) =>
          Array.from(row.cells, (cell) => Number(cell.dataset.copyColumn)),
        ),
      ),
    ].sort((a, b) => a - b);
    const line = (row?: HTMLTableRowElement) =>
      `| ${columns
        .map((column) => {
          const cell =
            row &&
            Array.from(row.cells).find(
              (item) => Number(item.dataset.copyColumn) === column,
            );
          return cell
            ? markdown.turndown(cell).replace(/\n+/g, ' ').replace(/\|/g, '\\|')
            : '';
        })
        .join(' | ')} |`;
    const hasHeader = rows[0]?.querySelector('th');
    return `\n\n${line(hasHeader ? rows.shift() : undefined)}\n| ${columns.map(() => '---').join(' | ')} |\n${rows.map((row) => line(row)).join('\n')}\n\n`;
  },
});
// 【補足】コードブロック: 中身に含まれる最長のバッククォート連続より 1 つ長いフェンスを使うことで、
// コード内の ``` でブロックが途中で閉じないようにする（最低 3 個）。言語名は祖先要素の
// data-selection-code-language から取る。
markdown.addRule('code', {
  filter: 'pre',
  replacement: (_content, node) => {
    const code = node.textContent ?? '';
    let longest = 2;
    for (const match of code.matchAll(/`+/g))
      longest = Math.max(longest, match[0].length);
    const fence = '`'.repeat(longest + 1);
    const language =
      node
        .closest('[data-selection-code-language]')
        ?.getAttribute('data-selection-code-language') ?? '';
    return `\n\n${fence}${language}\n${code.replace(/\n$/, '')}\n${fence}\n\n`;
  },
});

// 【補足】選択範囲の両端が body 内にあることを確認してから、body 以下の選択部分を複製する。
function cloneReplyContent(
  body: HTMLElement,
  range: Range,
): HTMLElement | null {
  if (
    !body.contains(range.startContainer) ||
    !body.contains(range.endContainer)
  ) {
    return null;
  }
  return cloneSelected(body, range) as HTMLElement | null;
}

// 【補足】選択部分をプレーンテキストで返す（前後の改行を除去、空白だけなら null）。
// AssistantMessage.tsx の「テキストとしてコピー」で、返信全体を範囲にして呼ばれる。
export function getSelectedReplyText(
  body: HTMLElement,
  range: Range,
): string | null {
  const selected = cloneReplyContent(body, range);
  if (!selected) return null;
  const text = plainText(selected).replace(/^\n+|\n+$/g, '');
  return text.trim() ? text : null;
}

// 【補足】選択部分をプレーンテキストと Markdown の両方で返す。SelectionCopyMenu.tsx が
// どちらの形式でコピーするかをユーザーに選ばせるために使う。どちらも空なら null。
export function getSelectedReplyContent(body: HTMLElement, range: Range) {
  const selected = cloneReplyContent(body, range);
  if (!selected) return null;
  const text = plainText(selected).replace(/^\n+|\n+$/g, '');
  const formatted = markdown.turndown(selected);
  if (!text.trim() && !formatted.trim()) return null;
  return { text, markdown: formatted };
}
