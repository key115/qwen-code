// 【補足】このファイルの役割: Web Shell を他ページに埋め込んだとき、ホストページの CSS が
// Web Shell の画面に干渉しないよう Shadow DOM（ShadowRoot）で隔離するためのユーティリティ。
// - ホストは `shadowDom` オプション（true/false またはオブジェクト）を渡し、App.tsx が
//   resolveWebShellShadowDom() で正規化する。
// - components/ShadowDomBoundary.tsx と App.tsx が ShadowRoot を作り、installWebShellShadowStyles() で
//   Web Shell 自身のスタイルを ShadowRoot 内へ持ち込む（Shadow DOM 内には外部 CSS が届かないため必須）。
// 【補足】ホストが指定する Shadow DOM 隔離のオプション。
export interface WebShellShadowDomOptions {
  /** Isolate the plugin manager page body from host-page CSS. （プラグイン管理ページ本体をホストページの CSS から隔離する） */
  plugins?: boolean;
  /** Isolate every Web Shell portal surface from host-page CSS. （ダイアログ等、Web Shell のすべてのポータル表示面をホストの CSS から隔離する） */
  portals?: boolean;
  /** Additional CSS applied inside every enabled Web Shell ShadowRoot. （有効化された各 ShadowRoot 内に追加で適用する CSS） */
  styles?: string;
}

// 【補足】true/false の一括指定か、項目別のオブジェクト指定のどちらでも受け付けるユニオン型。
export type WebShellShadowDom = boolean | WebShellShadowDomOptions;

export interface ResolvedWebShellShadowDomOptions {
  plugins: boolean;
  portals: boolean;
  styles?: string;
}

// 【補足】`plugins: true` のとき Shadow DOM で隔離するパネル名（プラグイン管理系の画面）の集合。
const PLUGIN_SHADOW_PANELS = new Set([
  'plugins',
  'extensions',
  'mcp',
  'skills',
  'agents',
  'channels',
]);

export function isPluginShadowPanel(panel: string | null): boolean {
  return panel !== null && PLUGIN_SHADOW_PANELS.has(panel);
}

// 【補足】ホスト指定値を内部で扱いやすい形に正規化する。boolean なら全項目に同じ値、
// オブジェクトなら未指定項目を false とする。undefined（オプション自体が無い）も false 扱い。
export function resolveWebShellShadowDom(
  value: WebShellShadowDom | undefined,
): ResolvedWebShellShadowDomOptions {
  if (typeof value === 'boolean') {
    return { plugins: value, portals: value };
  }
  return {
    plugins: value?.plugins ?? false,
    portals: value?.portals ?? false,
    styles: value?.styles,
  };
}

// 【補足】Document ごとに、Web Shell の CSS から作った CSSStyleSheet をキャッシュする。
// WeakMap はキーが GC されればエントリも消えるので、iframe 等の Document が破棄されてもリークしない。
const packageStyleSheetCache = new WeakMap<
  Document,
  { css: string; sheet: CSSStyleSheet }
>();
// 【補足】ShadowRoot ごとに「共有スタイルシートを何箇所が使っているか（参照カウント）」と
// 「自分たちが追加したもの（owned）か」を記録する。同じ ShadowRoot に複数回インストールされても、
// 最後の 1 つが解放されるまでシートを外さないようにするため。
const adoptedPackageSheets = new WeakMap<
  ShadowRoot,
  Map<CSSStyleSheet, { users: number; owned: boolean }>
>();

function getWebShellStyleText(document: Document): string {
  // The lib build injects one tag per component entry (`index` and
  // `transcript`, see vite.lib.config.ts). A host that imports both gets two
  // tags whose rules overlap byte-for-byte, so concatenate every match
  // instead of taking the first — picking one would drop the editor/dialog
  // rules whenever the transcript entry happened to load first.
  // 日本語
  // ライブラリビルドはコンポーネントのエントリごと（`index` と `transcript`。vite.lib.config.ts 参照）に
  // <style> タグを 1 つ注入する。両方を import したホストでは内容が重複する 2 つのタグができるので、
  // 最初の 1 つだけ取らず全部を連結する。1 つだけ選ぶと、transcript 側が先に読み込まれた場合に
  // エディタ/ダイアログ用のルールが抜け落ちてしまう。
  // 【補足】注入タグが無い場合（開発サーバー `vite dev` 実行時）は、Vite が付ける
  // data-vite-dev-id 属性から web-shell 由来の <style> を拾ってフォールバックする。
  const injected = Array.from(
    document.querySelectorAll<HTMLStyleElement>(
      'style[data-qwen-web-shell="component"]',
    ),
  )
    .map((style) => style.textContent ?? '')
    .filter(Boolean)
    .join('\n');
  if (injected) return injected;

  return Array.from(
    document.querySelectorAll<HTMLStyleElement>('style[data-vite-dev-id]'),
  )
    .filter((style) => {
      const id = style.dataset.viteDevId ?? '';
      return (
        id.includes('/packages/web-shell/') || id.includes('/web-shell/client/')
      );
    })
    .map((style) => style.textContent ?? '')
    .filter(Boolean)
    .join('\n');
}

// 【補足】Constructable Stylesheet（`new CSSStyleSheet()` + replaceSync）を作る。
// 非対応ブラウザでは null を返し、呼び出し側が <style> 要素方式にフォールバックする。
// document.defaultView から取るのは、iframe など別ウィンドウの Document でもそのウィンドウの
// コンストラクタを使う必要があるため（別 realm のシートは adoptedStyleSheets に入れられない）。
function createStyleSheet(
  document: Document,
  css: string,
): CSSStyleSheet | null {
  const StyleSheet = document.defaultView?.CSSStyleSheet;
  if (!StyleSheet || typeof StyleSheet.prototype.replaceSync !== 'function') {
    return null;
  }
  const sheet = new StyleSheet();
  sheet.replaceSync(css);
  return sheet;
}

// 【補足】CSS 文字列が同じならキャッシュ済みシートを再利用する（CSS のパースを毎回しないため）。
function getPackageStyleSheet(
  document: Document,
  css: string,
): CSSStyleSheet | null {
  const cached = packageStyleSheetCache.get(document);
  if (cached?.css === css) return cached.sheet;
  const sheet = createStyleSheet(document, css);
  if (sheet) packageStyleSheetCache.set(document, { css, sheet });
  return sheet;
}

// 【補足】ShadowRoot に Web Shell の CSS（＋ホスト指定の追加 CSS）を入れ、
// 取り外し用のクリーンアップ関数を返す（React の useEffect の戻り値として使われる）。
// 処理の流れ:
//   1. ページ内の Web Shell の CSS テキストを集める。
//   2. 可能なら adoptedStyleSheets（共有シート）で適用し、参照カウントを増やす。
//   3. 共有シートが作れない環境では <style> 要素を ShadowRoot に追加する。
// 返り値の関数は 2 回呼ばれても安全（released フラグで二重解放を防ぐ）。
export function installWebShellShadowStyles(
  shadowRoot: ShadowRoot,
  additionalStyles?: string,
): () => void {
  const packageCss = getWebShellStyleText(shadowRoot.ownerDocument);
  const styles = [packageCss, additionalStyles].filter((css): css is string =>
    Boolean(css),
  );
  try {
    const packageSheet = packageCss
      ? getPackageStyleSheet(shadowRoot.ownerDocument, packageCss)
      : null;
    const additionalSheet = additionalStyles
      ? createStyleSheet(shadowRoot.ownerDocument, additionalStyles)
      : null;
    const sheets = [packageSheet, additionalSheet].filter(
      (sheet): sheet is CSSStyleSheet => Boolean(sheet),
    );
    // 【補足】すべての CSS をシート化できたときだけ adoptedStyleSheets 方式を採用する。
    // 一部でも失敗したら下の <style> 要素方式に切り替える（混在させない）。
    if (sheets.length === styles.length && sheets.length > 0) {
      const ownedPackageSheet =
        packageSheet !== null &&
        !shadowRoot.adoptedStyleSheets.includes(packageSheet);
      shadowRoot.adoptedStyleSheets = [
        ...shadowRoot.adoptedStyleSheets,
        ...sheets.filter(
          (sheet) => !shadowRoot.adoptedStyleSheets.includes(sheet),
        ),
      ];
      if (packageSheet) {
        let installed = adoptedPackageSheets.get(shadowRoot);
        if (!installed) {
          installed = new Map();
          adoptedPackageSheets.set(shadowRoot, installed);
        }
        const existing = installed.get(packageSheet);
        if (existing) existing.users += 1;
        else
          installed.set(packageSheet, {
            users: 1,
            owned: ownedPackageSheet,
          });
      }
      let released = false;
      return () => {
        // The ref count is per install, so a second call would release a
        // sibling install's reference and strip a still-mounted shell.
        // 日本語
        // 参照カウントはインストール 1 回ごとに数えているので、2 回目の呼び出しを許すと
        // 別のインストールの参照まで減らしてしまい、まだマウント中の Shell からスタイルが剥がれる。
        // 【補足】共有シートは参照 0 かつ自分が追加したもの（owned）のときだけ外す。
        // ホストが元から入れていたシートは外さない。
        if (released) return;
        released = true;
        const installed = packageSheet
          ? adoptedPackageSheets.get(shadowRoot)
          : undefined;
        const entry = packageSheet ? installed?.get(packageSheet) : undefined;
        if (entry && --entry.users === 0 && packageSheet)
          installed?.delete(packageSheet);
        shadowRoot.adoptedStyleSheets = shadowRoot.adoptedStyleSheets.filter(
          (sheet) =>
            sheet !== additionalSheet &&
            !(sheet === packageSheet && entry?.users === 0 && entry.owned),
        );
      };
    }
  } catch {
    // Fall back to style elements in browsers without constructable sheets.
    // （Constructable Stylesheet 非対応のブラウザでは <style> 要素方式にフォールバックする）
  }
  const elements = styles.map((css) => {
    const style = shadowRoot.ownerDocument.createElement('style');
    style.dataset.qwenWebShellShadow = '';
    style.textContent = css;
    shadowRoot.appendChild(style);
    return style;
  });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const style of elements) style.remove();
  };
}
