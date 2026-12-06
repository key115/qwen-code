import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: Markdown.tsx（チャットメッセージの Markdown 描画）と
// Markdown.module.css（その CSS Modules）のソーステキストを直接読み込み、正規表現で
// 「CSS と TS の間で一致していなければならない値・属性」を固定する契約テスト。
// jsdom ではレイアウトや CSS カスケードが計算されないため、描画結果ではなくソースを検査している。
// - Mermaid 図のキャンバス余白定数と CSS の padding が一致していること。
// - 双方向テキスト（bidi: アラビア語など右→左の文字との混在）対策の CSS と dir="auto" があること。

// jsdom neither computes the cascade nor lays anything out, so the pairing that
// holds the canvas together is pinned at the source. The canvas height is the
// diagram's own height plus `MERMAID_CANVAS_PADDING_PX` on both sides, and that
// constant is a second copy of the stylesheet's padding: change the stylesheet
// without it and a diagram that exactly fills the canvas is clipped — nothing in
// the jsdom suite can see that, because every test mocks the geometry. Strip
// comments so the guard matches declarations, not prose about them.
//
// 日本語
// jsdom は CSS のカスケード計算もレイアウトも行わないので、キャンバスを成立させている
// 「組み合わせ」はソースコード上で固定（pin）する。キャンバスの高さは図そのものの高さに
// 上下それぞれ `MERMAID_CANVAS_PADDING_PX` を足したもので、この定数はスタイルシートの
// padding の「二重管理されたコピー」である。定数を直さずにスタイルシートだけ変えると、
// キャンバスにぴったり収まる図が切れてしまう。しかも jsdom のテストはすべて寸法をモックしているので
// どのテストもそれを検出できない。CSS のコメントは取り除き、説明文ではなく宣言にだけマッチさせる。
const markdownCss = readFileSync(
  fileURLToPath(new URL('./Markdown.module.css', import.meta.url)),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '');
const markdownSource = readFileSync(
  fileURLToPath(new URL('./Markdown.tsx', import.meta.url)),
  'utf8',
);

describe('Mermaid canvas stylesheet', () => {
  // 【補足】Markdown.tsx から定数値（数字）を抜き出し、.mermaidZoomWrapper ルールに
  // `padding: <同じ数字>px;` があることを確認する。どちらかが見つからなければ失敗させる。
  it('keeps the canvas padding constant equal to the stylesheet padding', () => {
    const constant = markdownSource.match(
      /MERMAID_CANVAS_PADDING_PX\s*=\s*(\d+)/,
    )?.[1];
    const wrapper = markdownCss.match(/\.mermaidZoomWrapper\s*\{[^}]*\}/)?.[0];
    expect(constant).toBeTruthy();
    expect(wrapper).toBeTruthy();
    expect(wrapper).toMatch(new RegExp(`padding:\\s*${constant}px;`));
  });
});

describe('Markdown bidirectional text contract', () => {
  // 【補足】ブロック要素には unicode-bidi: plaintext、インラインコードには isolate を指定し、
  // さらに Markdown.tsx 側の該当要素に dir="auto"（内容から文字方向を自動判定）が付いている
  // 箇所数まで固定する。箇所数を数えるのは、要素を追加・削除したときに片方だけ直す事故を防ぐため。
  // rule() は「セレクタ文字列 → そのルールブロック全体」を CSS テキストから取り出す小さなヘルパー
  // （セレクタ中の . や ( などを正規表現用にエスケープしてから検索する）。
  it('isolates block and inline text with automatic direction', () => {
    const rule = (selector: string) => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return markdownCss.match(new RegExp(`${escaped}\\s*\\{[^}]*\\}`))?.[0];
    };

    expect(rule('.content')).toMatch(/unicode-bidi:\s*plaintext;/);
    expect(rule('.codeBlockContent')).toMatch(/unicode-bidi:\s*plaintext;/);
    expect(rule('.codeBlockContent pre')).toMatch(/unicode-bidi:\s*plaintext;/);
    expect(rule('.codeBlockContent :global(.shiki) code')).toMatch(
      /unicode-bidi:\s*plaintext;/,
    );
    expect(rule('.inlineCode')).toMatch(/unicode-bidi:\s*isolate;/);
    // isolate alone leaves the leading slash of an LTR path reordered inside
    // an RTL paragraph; plaintext is what keeps the chip's path readable.
    // isolate だけでは、RTL（右→左）段落の中にある LTR パスの先頭スラッシュが並べ替えられてしまう。
    // plaintext にすることで、画像フォールバックのチップに表示するパスが読める形に保たれる。
    expect(rule('.imageFallback')).toMatch(/unicode-bidi:\s*plaintext;/);

    expect(
      markdownSource.match(/data-markdown-source=\{source\}\s+dir="auto"/g),
    ).toHaveLength(2);
    expect(
      markdownSource.match(
        /className=\{styles\.codeBlockContent\}\s+dir="auto"/g,
      ),
    ).toHaveLength(1);
    expect(
      markdownSource.match(
        /className=\{`\$\{styles\.codeBlockContent\} \$\{styles\.codeBlockPlain\}`\}\s+dir="auto"/g,
      ),
    ).toHaveLength(3);
    expect(markdownSource).toContain(
      '<code className={styles.inlineCode} dir="auto">',
    );
  });
});
