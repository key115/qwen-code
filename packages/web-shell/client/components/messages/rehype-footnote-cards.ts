// 【補足】このファイルの役割: Markdown → HTML 構文木（hast）変換の途中で動く rehype プラグイン。
// remark-gfm が生成した脚注（本文中の `<sup><a data-footnote-ref>` と末尾の `<section data-footnotes>`）を解析し、
// 脚注カード（プレビュー付きのインラインボタン）として描画できるよう構文木を書き換える。
// - 呼び出し元: ./Markdown.tsx の rehypePlugins（[rehypeFootnoteCards, options] の形で登録）。
// - 書き換え結果を読むのは ./FootnoteCard.tsx（node.data.footnoteCards / hasVisibleFootnotes を参照）。
// 主な処理:
// 1. 脚注定義（<li>）ごとに、元 Markdown の該当範囲・リンク・画像・要約テキストを抽出して FootnotePreview を作る。
// 2. （group=true のとき）本文中で連続する脚注参照を 1 つの <sup> にまとめ、カード情報を data に付ける。
// 3. カード化されて本文に参照が残らない脚注定義を末尾リストから取り除き、残りの番号を維持する。
// 4. すべての id / href / aria-describedby にプレフィックスを付け、同じページ内の複数メッセージ間で ID が衝突しないようにする。
import type { Element, ElementContent, Root, RootContent } from 'hast';
import type { WebShellFootnote } from '../../customization';

// 【補足】公開型 WebShellFootnote（../../customization.tsx）に、内部用の linkNode（定義内のリンク要素）を加えたもの。
// `extends` は Java のインターフェース継承と同じ感覚で読める。
export interface FootnotePreview extends WebShellFootnote {
  linkNode?: Element;
}

// 【補足】hast の Element に、このプラグインが付ける独自データ（data フィールド）を型として追加したもの。
// `Element['data'] & {...}` はインデックスアクセス型と交差型（intersection type）の組み合わせで、
// 「元の data の型」かつ「追加プロパティを持つ」型を表す。
export interface FootnoteElement extends Element {
  data?: Element['data'] & {
    footnoteCards?: FootnotePreview[];
    hasVisibleFootnotes?: boolean;
  };
}

// 【補足】プラグインのオプション（./Markdown.tsx から渡される）:
// - prefix: ID に付ける接頭辞（メッセージごとに一意）。
// - group: 参照をカード化してまとめるか（ドキュメント表示や sup の独自描画がある場合は false）。
// - safeHref / safeImage: URL が安全か（javascript: スキーム等を弾く）の判定関数。
// - transformUrl: 判定前に URL を正規化・変換する関数。
interface FootnoteOptions {
  prefix: string;
  group: boolean;
  safeHref: (url: string) => boolean;
  safeImage: (url: string) => boolean;
  transformUrl: (url: string) => string;
}

// 【補足】構文木を深さ優先で再帰的にたどり、要素（element）ノードごとに fn を呼ぶ簡易ビジター。
// `'children' in node` は in 演算子による型の絞り込み（children を持つノード型に限定される）。
function visit(node: Root | RootContent, fn: (node: Element) => void) {
  if (node.type === 'element') fn(node);
  if ('children' in node) {
    for (const child of node.children) visit(child, fn);
  }
}

// 【補足】ノード配下のプレーンテキストを取り出す（カードのタイトル・要約用）。
// - omit に指定した要素（定義内の主リンク）は除外する（要約にリンク文字列を重複させないため）。
// - 「戻る」リンク（data-footnote-backref）は除外する。
// - KaTeX の数式 span は、描画用の大量の要素ではなく元の TeX ソース（annotation 要素）を使う。
// - p / li / br / div の後ろには空白を足し、ブロック間の単語がくっつかないようにする。
// `annotation ??= child` は「annotation が null/undefined のときだけ代入」（最初の 1 件を採用）。
function noteText(node: RootContent, omit?: Element): string {
  if (node === omit) return '';
  if (node.type === 'text') return node.value;
  if (node.type !== 'element') return '';
  if (node.properties.dataFootnoteBackref !== undefined) return '';
  if (
    node.tagName === 'span' &&
    Array.isArray(node.properties.className) &&
    node.properties.className.includes('katex')
  ) {
    let annotation: Element | undefined;
    visit(node, (child) => {
      if (
        child.tagName === 'annotation' &&
        child.properties.encoding === 'application/x-tex'
      )
        annotation ??= child;
    });
    if (annotation) return noteText(annotation, omit);
  }
  const text = node.children.map((child) => noteText(child, omit)).join('');
  return /^(p|li|br|div)$/.test(node.tagName) ? `${text} ` : text;
}

// 【補足】node が脚注参照（子が data-footnote-ref 付きの <a> 1 つだけの <sup>）なら、その <a> を返す。
// そうでなければ undefined。
function reference(node: RootContent): Element | undefined {
  if (node.type !== 'element' || node.tagName !== 'sup') return;
  const child = node.children[0];
  return node.children.length === 1 &&
    child?.type === 'element' &&
    child.tagName === 'a' &&
    child.properties.dataFootnoteRef !== undefined
    ? child
    : undefined;
}

// 【補足】rehype プラグインは「オプションを受け取り、変換関数（transformer）を返す関数」という形をとる。
// 返した関数が (構文木, 元ファイル) を受け取り、構文木をその場で（破壊的に）書き換える。
// file.value は元の Markdown 文字列で、各ノードの position（オフセット）から定義の原文を切り出すのに使う。
// 状態: definitions（"#定義ID" → プレビュー）、anchors（元 ID → プレフィックス付き ID）、footer（脚注セクション）。
export function rehypeFootnoteCards(options: FootnoteOptions) {
  return (tree: Root, file: { value: unknown }) => {
    const markdown = String(file.value);
    const definitions = new Map<string, FootnotePreview>();
    const anchors = new Map<string, string>();
    let footer: Element | undefined;
    visit(tree, (node) => {
      if (node.properties.dataFootnotes) footer = node;
      if (node.properties.dataFootnoteRef !== undefined) {
        const id = String(node.properties.id);
        anchors.set(id, options.prefix + id);
      }
    });
    // 【補足】脚注セクションが無ければ脚注は存在しないので何もしない（早期終了）。
    if (!footer) return;

    // 【補足】ここから: 脚注セクション内の ID を登録し、定義リスト（<ol> の各 <li>）からプレビュー情報を作る。
    visit(footer, (node) => {
      if (node.properties.id) {
        const id = String(node.properties.id);
        anchors.set(id, options.prefix + id);
      }
    });
    const list = footer.children.find(
      (node): node is Element =>
        node.type === 'element' && node.tagName === 'ol',
    );
    let number = 0;
    const definitionNumbers = new Map<string, number>();
    for (const node of list?.children ?? []) {
      if (node.type !== 'element' || node.tagName !== 'li') continue;
      number += 1;
      const id = String(node.properties.id);
      definitionNumbers.set(id, number);
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) continue;
      const definitionMarkdown = markdown.slice(start, end);
      // Read the already-parsed marker: decoding a DOM ID would conflate a and %61.
      // 解析済みのマーカー（`[^id]:`）から論理 ID を読む。DOM の ID をデコードすると、
      // `a` と `%61` を同一視してしまうため。
      const logicalId = definitionMarkdown.match(
        /^\[\^((?:\\.|[^\]])+)\]:/,
      )?.[1];
      if (!logicalId) continue;
      let link: Element | undefined;
      let source: string | undefined;
      let href: string | undefined;
      let image: string | undefined;
      let nestedReference = false;
      // 【補足】定義の中を走査して、最初の安全なリンク（戻るリンク・脚注参照は除く）と最初の安全な画像を拾う。
      // リンクの title 属性があれば出典名（source）として使う。
      // 定義の中にさらに脚注参照がある（入れ子）場合はカード化の対象外にする（下の continue）。
      visit(node, (child) => {
        if (child.properties.dataFootnoteRef !== undefined)
          nestedReference = true;
        if (
          child.tagName === 'a' &&
          !link &&
          child.properties.href &&
          child.properties.dataFootnoteBackref === undefined &&
          child.properties.dataFootnoteRef === undefined
        ) {
          const url = options.transformUrl(String(child.properties.href));
          if (options.safeHref(url)) {
            link = child;
            href = url;
            const title = child.properties.title;
            source =
              typeof title === 'string' ? title.trim() || undefined : undefined;
          }
        }
        if (child.tagName === 'img' && !image && child.properties.src) {
          const url = options.transformUrl(String(child.properties.src));
          if (options.safeImage(url)) image = url;
        }
      });
      if (nestedReference) continue;
      definitions.set(`#${id}`, {
        id: logicalId,
        number,
        definitionMarkdown,
        title: link ? noteText(link).trim() || undefined : undefined,
        summary: noteText(node, link).replace(/\s+/g, ' ').trim(),
        source,
        href,
        image,
        linkNode: link,
      });
    }

    const referencedSources = new Map<string, FootnotePreview>();
    const convertedReferences = new Set<Element>();
    const convertedDefinitions = new Set<string>();

    // 【補足】parent の子を走査し、連続する脚注参照（間に空白テキストだけを挟むものも含む）を
    // 先頭の <sup> 1 つにまとめる再帰関数。脚注セクション自身と <a> の中は対象外。
    // 例: 本文「…です<sup>[1]</sup> <sup>[2]</sup>。」→ 先頭の <sup> の子を [<a>1</a>, " ", <a>2</a>] にし、
    //     data.footnoteCards に 2 件のプレビューを入れ、後続の <sup> は grouped に入れない（＝削除）。
    // まとめた参照の ID はすべて先頭の参照 ID に寄せる（anchors を上書き）ので、戻るリンクもそこへ飛ぶ。
    function group(parent: Element) {
      if (parent === footer || parent.tagName === 'a') return;
      const children = parent.children;
      const grouped: typeof children = [];
      for (let i = 0; i < children.length; i++) {
        const first = children[i];
        grouped.push(first);
        const ref = reference(first);
        if (!ref || !definitions.has(String(ref.properties.href))) {
          if (first.type === 'element') group(first);
          continue;
        }
        const refs = [ref];
        let end = i + 1;
        for (let j = end; j < children.length; j++) {
          const next = children[j];
          if (next.type === 'text' && /^\s*$/.test(next.value)) continue;
          const nextRef = reference(next);
          if (!nextRef || !definitions.has(String(nextRef.properties.href)))
            break;
          refs.push(nextRef);
          end = j + 1;
        }
        const previews = new Map<string, FootnotePreview>();
        const id = String(ref.properties.id);
        for (const item of refs) {
          const preview = definitions.get(String(item.properties.href))!;
          previews.set(preview.id, preview);
          convertedDefinitions.add(preview.id);
          convertedReferences.add(item);
          anchors.set(String(item.properties.id), options.prefix + id);
        }
        const element = first as FootnoteElement;
        element.properties.id = id;
        element.data = {
          ...element.data,
          footnoteCards: [...previews.values()],
        };
        // Preserve the original reference text for advanced-table extraction.
        // 高度な表（advanced table）の抽出処理のために、元の参照テキストを残しておく。
        element.children = children
          .slice(i, end)
          .flatMap<ElementContent>((child) => {
            if (child.type === 'text') return [child];
            const ref = reference(child);
            return ref ? [ref] : [];
          });
        i = end - 1;
      }
      parent.children = grouped;
    }
    // 【補足】group=true のときの処理:
    // 1. 本文（脚注セクション以外）で参照されている定義を referencedSources に集める。
    // 2. 本文の各要素に group() を適用して参照をカード化する。
    // 3. カード化後も通常の参照として本文に残っている定義を調べ、カード化だけされた定義（enhancedIds）を
    //    末尾の脚注リストから取り除く。残る <li> には元の番号を value 属性で付け、番号がずれないようにする。
    // 4. 表示する脚注が残っているか（hasVisibleFootnotes）を脚注セクションの data に記録する
    //    （FootnoteCard.tsx の FootnoteSection が、空ならセクションを描画しない判断に使う）。
    if (options.group) {
      for (const child of tree.children) {
        if (child === footer) continue;
        visit(child, (node) => {
          if (node.properties.dataFootnoteRef === undefined) return;
          const preview = definitions.get(String(node.properties.href));
          if (preview) referencedSources.set(preview.id, preview);
        });
      }
      for (const child of tree.children) {
        if (child.type === 'element') group(child);
      }
      if (referencedSources.size > 0 && list) {
        const definitionsWithVisibleReferences = new Set<string>();
        visit(tree, (node) => {
          if (
            node.properties.dataFootnoteRef === undefined ||
            convertedReferences.has(node)
          ) {
            return;
          }
          const definition = definitions.get(String(node.properties.href));
          if (definition) definitionsWithVisibleReferences.add(definition.id);
        });
        const enhancedIds = new Set(
          [...definitions.entries()]
            .filter(
              ([, definition]) =>
                convertedDefinitions.has(definition.id) &&
                !definitionsWithVisibleReferences.has(definition.id),
            )
            .map(([href]) => href.slice(1)),
        );
        list.children = list.children.filter(
          (child) =>
            child.type !== 'element' ||
            child.tagName !== 'li' ||
            !enhancedIds.has(String(child.properties.id)),
        );
        for (const child of list.children) {
          if (child.type !== 'element' || child.tagName !== 'li') continue;
          const originalNumber = definitionNumbers.get(
            String(child.properties.id),
          );
          if (originalNumber !== undefined)
            child.properties.value = String(originalNumber);
        }
        const hasVisibleFootnotes = list.children.some(
          (child) => child.type === 'element' && child.tagName === 'li',
        );
        const element = footer as FootnoteElement;
        element.data = {
          ...element.data,
          hasVisibleFootnotes,
        };
      }
    }
    // 【補足】最後に木全体の id / ページ内リンク（#...）/ aria-describedby を、anchors に従って
    // プレフィックス付き ID に書き換える。同じ画面に複数メッセージの脚注があっても衝突しない。
    visit(tree, (node) => {
      const { properties } = node;
      if (properties.id && anchors.has(String(properties.id))) {
        properties.id = anchors.get(String(properties.id));
      }
      if (
        typeof properties.href === 'string' &&
        properties.href.startsWith('#')
      ) {
        const target = anchors.get(properties.href.slice(1));
        if (target) properties.href = `#${target}`;
      }
      if (Array.isArray(properties.ariaDescribedBy)) {
        properties.ariaDescribedBy = properties.ariaDescribedBy.map(
          (id) => anchors.get(String(id)) ?? id,
        );
      }
    });
  };
}
