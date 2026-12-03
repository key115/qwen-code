import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss, { type ChildNode, type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: Web Shell のチャット画面の CSS（App.module.css / ChatPane.module.css /
// ChatEditor.module.css）に書かれた「壊してはいけない宣言」を固定する契約テスト（contract test）。
// CSS は型チェックもコンパイルも無いので、うっかり flex や contain を書き換えても気付けない。
// そこで postcss で CSS を構文木（AST）にパースし、セレクタごとの宣言を取り出して値を検証する。
// 主な狙いは次の 2 つ:
// 1. 再レイアウト境界（relayout boundary）の維持: チャットのストリーミング更新で中身が変わるたびに
//    ページ全体の再レイアウトが走ると重くなる。flex 基準値や CSS containment（contain）で、
//    再計算の範囲をチャット領域内に閉じ込めている設定を守る。
// 2. テーマ対応: モバイル向けフォローアップチップの色がテーマ変数（CSS カスタムプロパティ）経由で指定され、
//    ダーク/ライト両テーマでその変数が定義されていることを守る。

// 【補足】各 CSS ファイルを読み込んで postcss の Root（構文木）にする。new URL(..., import.meta.url) は
// 「このテストファイルからの相対位置」を表す ESM の書き方（CommonJS の __dirname に相当）。
const appCss = postcss.parse(
  readFileSync(new URL('./App.module.css', import.meta.url), 'utf8'),
  { from: fileURLToPath(new URL('./App.module.css', import.meta.url)) },
);

const chatPaneCss = postcss.parse(
  readFileSync(
    new URL('./components/ChatPane.module.css', import.meta.url),
    'utf8',
  ),
  {
    from: fileURLToPath(
      new URL('./components/ChatPane.module.css', import.meta.url),
    ),
  },
);

const chatEditorCss = postcss.parse(
  readFileSync(
    new URL('./components/ChatEditor.module.css', import.meta.url),
    'utf8',
  ),
);

// 【補足】セレクタ内の改行や連続空白を 1 個の空白にまとめる。複数行に書かれたセレクタも文字列比較できるようにするため。
const tidy = (text: string) => text.replace(/\s+/g, ' ').trim();

// 【補足】1 つのルール（セレクタ { ... }）内の宣言を「プロパティ名 → 値」の Map にする。
// !important 付きなら値の末尾に ' !important' を付ける。ネストしたルール等の宣言以外のノードは無視する。
function declarations(rule: Rule): Map<string, string> {
  const map = new Map<string, string>();
  for (const node of (rule.nodes ?? []) as ChildNode[]) {
    if (node.type === 'decl') {
      map.set(node.prop, `${node.value}${node.important ? ' !important' : ''}`);
    }
  }
  return map;
}

// 【補足】CSS 全体を走査し（walkRules はメディアクエリ内などネストしたルールも辿る）、
// カンマ区切りのセレクタ群のどれかが指定セレクタと一致するルールの宣言 Map をすべて返す。
// 同じセレクタが複数箇所に書かれ得るので戻り値は配列。
function findRules(
  root: postcss.Root,
  selector: string,
): Array<Map<string, string>> {
  const matches: Array<Map<string, string>> = [];
  root.walkRules((rule) => {
    if (rule.selectors.map(tidy).includes(selector)) {
      matches.push(declarations(rule));
    }
  });
  return matches;
}

// 【補足】チャットレイアウトの再レイアウト境界に関する契約。
// flex: 1 1 0% は「基準サイズ 0 から残り領域を分け合う」指定で、中身の大きさが親のサイズ計算に影響しない。
// 一方 1 1 auto だと中身のサイズが基準になり、メッセージが増えるたびに祖先まで再計算が波及する。
// そのため対象の各要素で 1 1 0% があり、1 1 auto が無いことを確認する。
// ※ it.each のテスト名に含まれる '%%' は、'%s' 置換の書式で '%' 自体を表すためのエスケープ。
describe('Chat layout relayout boundary CSS contracts', () => {
  it.each([
    '.appShell',
    '.contextShell',
    '.contextBody',
    '.chatPane',
    '.chatViewWrap',
    '.content',
    '.contentHasMessages',
    '.managedHome',
  ])('pins flex: 1 1 0%% on %s', (selector) => {
    const rules = findRules(appCss, selector);
    expect(rules.length).toBeGreaterThan(0);
    expect(rules.some((decls) => decls.get('flex') === '1 1 0%')).toBe(true);
    expect(rules.some((decls) => decls.get('flex') === '1 1 auto')).toBe(false);
  });

  // 【補足】display: contents はその要素自身の箱を作らず、子要素を親の直接の子として扱わせる指定。
  // これで .content と .footer が .chatViewWrap の flex 子要素として振る舞い、上の flex 指定が効く。
  it('keeps .chatSubtree .chatSurface as display: contents so .content and .footer stay direct flex children of .chatViewWrap', () => {
    const surfaceRules = findRules(appCss, '.chatSubtree .chatSurface');
    expect(surfaceRules).toHaveLength(1);
    expect(surfaceRules[0]?.get('display')).toBe('contents');
  });

  it('pins flex: 1 1 0% on ChatPane .pane .body', () => {
    const bodyRules = findRules(chatPaneCss, '.pane .body');
    expect(bodyRules.length).toBeGreaterThan(0);
    expect(bodyRules.some((decls) => decls.get('flex') === '1 1 0%')).toBe(
      true,
    );
    expect(bodyRules.some((decls) => decls.get('flex') === '1 1 auto')).toBe(
      false,
    );
  });

  // 【補足】flex 子要素は既定で min-height: auto（中身より小さく縮まない）なので、min-height: 0 が無いと
  // 中身に押し広げられて内部スクロールが効かなくなる。height: auto と合わせて固定する。
  it('pins flex: 1 1 0%, min-height: 0, and height: auto on ChatPane .pane .surface', () => {
    const surfaceRules = findRules(chatPaneCss, '.pane .surface');
    expect(surfaceRules.length).toBeGreaterThan(0);
    expect(surfaceRules.some((decls) => decls.get('flex') === '1 1 0%')).toBe(
      true,
    );
    expect(surfaceRules.some((decls) => decls.get('min-height') === '0')).toBe(
      true,
    );
    expect(surfaceRules.some((decls) => decls.get('height') === 'auto')).toBe(
      true,
    );
  });

  // 【補足】container-type: inline-size はコンテナクエリ（@container）の基準要素にする指定。
  // .chatPane は position: relative で、内部の絶対配置要素（.chatViewWrap）の基準にもなる。
  it('keeps .chatPane relative with inline-size containment and .content with inline-size containment', () => {
    const chatPaneRules = findRules(appCss, '.chatPane');
    expect(chatPaneRules).toHaveLength(1);
    expect(chatPaneRules[0]?.get('position')).toBe('relative');
    expect(chatPaneRules[0]?.get('container-type')).toBe('inline-size');

    // WebShellTranscript mounts .content directly inside .app without .chatPane.
    // （訳）WebShellTranscript は .chatPane を介さず .app の直下に .content をマウントする。
    // 【補足】そのため .content 自身にも container-type を付けておかないと、その表示経路でコンテナクエリが効かない。
    const contentRules = findRules(appCss, '.content');
    expect(contentRules).toHaveLength(1);
    expect(contentRules[0]?.get('container-type')).toBe('inline-size');
  });

  // 【補足】Blink（Chrome/Edge/VS Code Webview のレンダリングエンジン）では、position: absolute + inset: 0 で
  // 親からサイズが決まり、contain: layout size style で中身がサイズに影響しないと宣言された要素は
  // 再レイアウトの境界になる。会話がある（非空の）状態では、ストリーミング中の更新がこの内側だけで済む。
  it('makes non-empty .chatViewWrap an isolated Blink relayout boundary', () => {
    const wrapRules = findRules(appCss, '.chatViewWrap');
    expect(wrapRules).toHaveLength(1);
    expect(wrapRules[0]?.get('position')).toBe('absolute');
    expect(wrapRules[0]?.get('inset')).toBe('0');
    expect(wrapRules[0]?.get('contain')).toBe('layout size style');
    expect(wrapRules[0]?.get('container-type')).toBe('inline-size');
  });

  // 【補足】会話が空の初期状態（.appChatEmpty）では、中身の大きさに応じて配置したいので
  // 絶対配置と containment を解除する。承認ダイアログ用の position: relative もこの空状態だけに限定する。
  it('resets .chatViewWrap containment/positioning in empty state and scopes approval positioning there', () => {
    const emptyWrapRules = findRules(appCss, '.appChatEmpty .chatViewWrap');
    expect(emptyWrapRules).toHaveLength(1);
    expect(emptyWrapRules[0]?.get('position')).toBe('static');
    expect(emptyWrapRules[0]?.get('inset')).toBe('auto');
    expect(emptyWrapRules[0]?.get('contain')).toBe('none');
    expect(emptyWrapRules[0]?.get('flex')).toBe('0 0 auto');
    expect(emptyWrapRules[0]?.get('overflow')).toBe('visible');

    // A standalone `.chatViewWithApproval { position: relative }` would
    // downgrade non-empty `.chatViewWrap` from `position: absolute` and break
    // size containment whenever an approval overlay opens.
    // （訳）単独の `.chatViewWithApproval { position: relative }` があると、承認オーバーレイが開くたびに
    // 非空状態の `.chatViewWrap` が `position: absolute` から格下げされ、サイズ containment が壊れてしまう。
    expect(findRules(appCss, '.chatViewWithApproval')).toEqual([]);
    const emptyApprovalRules = findRules(
      appCss,
      '.appChatEmpty .chatViewWithApproval',
    );
    expect(emptyApprovalRules).toHaveLength(1);
    expect(emptyApprovalRules[0]?.get('position')).toBe('relative');
  });
});

// 【補足】タッチ端末向けのフォローアップ候補チップ（.mobileFollowupAccept）の配色がテーマ対応していることの検証。
// 手順:
// 1. 通常時と hover 時のセレクタそれぞれで、色系プロパティ（background / color / border / border-color）の値が
//    var(--chat-editor-...) のテーマ変数を使っている（色の直書きがない）ことを確認する。
// 2. 使われている --chat-editor-* 変数名を抽出する。
// 3. App.module.css の .themeDark と .themeLight の両方で、それらの変数がすべて宣言されていることを確認する。
// 片方のテーマで変数が未定義だと、そのテーマで色が消える（初期値になる）不具合になる。
// expect(value, 'メッセージ') の第 2 引数は失敗時に表示される説明文。
describe('touch follow-up chip theme tokens', () => {
  it('uses theme tokens for each color declaration in both themes', () => {
    for (const selector of [
      '.mobileFollowupAccept',
      '.mobileFollowupAccept:not(:disabled):hover',
    ]) {
      const rules = findRules(chatEditorCss, selector);
      expect(rules.length, `${selector} exists`).toBeGreaterThan(0);
      const declarations = rules.flatMap((decls) => [...decls.entries()]);
      for (const [property, value] of declarations) {
        if (
          !['background', 'color', 'border', 'border-color'].includes(property)
        ) {
          continue;
        }
        expect(value, `${selector} ${property} uses a theme token`).toMatch(
          /var\(--chat-editor-[\w-]+/,
        );
      }
      const themeTokens = rules
        .flatMap((decls) => [...decls.values()])
        .join(' ')
        .match(/--chat-editor-[\w-]+/g);
      expect(themeTokens, `${selector} uses theme tokens`).not.toBeNull();
      for (const theme of ['.themeDark', '.themeLight']) {
        const declared = new Set<string>();
        findRules(appCss, theme).forEach((decls) => {
          for (const prop of decls.keys()) declared.add(prop);
        });
        for (const token of themeTokens!) {
          expect(declared.has(token), `${theme} declares ${token}`).toBe(true);
        }
      }
    }
  });
});
