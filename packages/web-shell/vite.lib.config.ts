import { pierreResources } from './pierre-build';
import { exceljsBrowser } from './exceljs-build';
import { defineConfig, normalizePath, type Plugin } from 'vite';
import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import postcss, { type AtRule, type ChildNode, type Root } from 'postcss';
import selectorParser from 'postcss-selector-parser';
import pkg from './package.json' with { type: 'json' };
import { WEB_SHELL_BUILD_TARGET } from './vite.config';

// 【補足】このファイルの役割: Web Shell を「ライブラリ」（npm パッケージ @qwen-code/web-shell）として
// ビルドするための Vite 設定。アプリ単体用の vite.config.ts とは別に、`vite build --config vite.lib.config.ts
// --mode <mode>` の形で 3 種類のビルド（パス）を行う:
// - 既定モード: index / daemon-react-sdk / code-highlighter エントリ（React 等は external = 同梱しない）。
// - 'transcript': 読み取り専用のトランスクリプト描画エントリ。`/export html` の HTML に丸ごと埋め込まれるので
//   サイズ予算が厳しく、不要なモジュールをスタブに差し替える（stubTranscriptModules）。
// - 'managed-host': 依存をすべて同梱した単体ホスト用バンドル（dist-managed-host/ に出力）。
// もう 1 つの柱が CSS のスコープ化（scopeComponentCss）。ライブラリとして他ページに埋め込まれても、
// Web Shell の CSS がホストページを汚さず、逆にホストの CSS の影響も受けにくくするため、
// すべてのスタイルを CSS の `@scope (...)` で Web Shell のルート要素とポータルルート要素の内側に閉じ込める。
// 生成した CSS は JS チャンクの先頭に「<style> を注入するコード」として埋め込まれる（injectCssModules）。

// 【補足】@scope の対象範囲（scope root）を表すセレクタ。Web Shell 本体のルートと、ダイアログ等を
// 描画するポータルルートの両方を対象にする（data 属性は client 側のルート要素に付与されている）。
const COMPONENT_SCOPE_PRELUDE =
  '([data-web-shell-root][data-web-shell-shadcn], [data-web-shell-portal-root][data-web-shell-shadcn])';
const COMPONENT_ROOT_SCOPE_RE =
  /:is\(\s*\[data-web-shell-root\]:where\(\[data-web-shell-shadcn\]\)\s*,\s*\[data-web-shell-portal-root\]:where\(\[data-web-shell-shadcn\]\)\s*\)/g;
// 【補足】↑ CSS 側で既にルートを明示している `:is([data-web-shell-root]:where(...), ...)` を検出する正規表現。
// @scope の中ではこれは `:scope` と同じ意味なので、scopeComponentCss で `:scope` に置き換えて簡略化する。

// 【補足】1 つのルールのセレクタ（カンマ区切りで複数ありうる）を @scope 内で正しく効く形に書き換える。
// 例: `.app .content` → `:where(:scope).app .content, .app .content`
// 先頭が `:scope` で始まるものはそのまま残す。
function scopeRuleSelector(
  selectorText: string,
  scopeWhereTemplate: selectorParser.Node,
): string {
  return selectorParser((selectors) => {
    const originals = selectors.nodes.slice();
    selectors.removeAll();
    for (const selector of originals) {
      const first = selector.first;
      if (first?.type === 'pseudo' && first.value === ':scope') {
        selectors.append(selector);
        continue;
      }
      // Inside @scope, an unprefixed selector implicitly prepends
      // `:where(:scope) ` (descendant-only), so it would miss classes placed
      // directly on `[data-web-shell-root]` (e.g. `.app`, `.themeDark`,
      // `.appChatEmpty .content`). Emit a zero-specificity `:where(:scope)`
      // compound branch alongside the descendant selector so both the scope
      // root itself and its descendants match without universal `*` rules.
      //
      // 日本語
      // @scope の中では、接頭辞の無いセレクタには暗黙に `:where(:scope) `（子孫のみ）が前置される。
      // そのため `[data-web-shell-root]` 要素そのものに付いたクラス（例: `.app`、`.themeDark`、
      // `.appChatEmpty .content`）にマッチしなくなる。そこで子孫セレクタと並べて、詳細度 0 の
      // `:where(:scope)` を複合させた分岐も出力し、スコープのルート自身とその子孫の両方に、
      // 全称セレクタ `*` を使わずにマッチさせる。
      // 【補足】`*` で始まるなら `*` を置換、タグ名で始まるならタグ名の直後に挿入（`div:where(:scope)` の形。
      // CSS ではタグ名は複合セレクタの先頭でなければならないため）、それ以外は先頭に付ける。
      const rootSelector = selector.clone();
      const rootFirst = rootSelector.first;
      const scopeWhere = scopeWhereTemplate.clone();
      if (rootFirst?.type === 'universal') {
        rootFirst.replaceWith(scopeWhere);
      } else if (rootFirst?.type === 'tag') {
        rootSelector.insertAfter(rootFirst, scopeWhere);
      } else {
        rootSelector.prepend(scopeWhere);
      }
      selectors.append(rootSelector);
      selectors.append(selector);
    }
  }).processSync(selectorText);
}

// 【補足】ノードが @keyframes（ベンダー接頭辞付き @-webkit-keyframes 等も含む）の内側にあるか。
// キーフレーム内の `from` / `50%` などはセレクタではないので、スコープ化の対象から外すために使う。
function isInsideKeyframes(node: ChildNode): boolean {
  let parent = node.parent;
  while (parent) {
    if (
      parent.type === 'atrule' &&
      parent.name.toLowerCase().endsWith('keyframes')
    ) {
      return true;
    }
    parent = parent.parent;
  }
  return false;
}

// 【補足】@media / @supports の内側にネストされた @keyframes を取り出し、元の @media 等の条件で
// 包み直したコピーを返す（元の位置からは削除）。@keyframes は @scope の中に置けないため、
// 条件を保ったままトップレベルへ持ち上げる（hoist）のに使う。
function hoistNestedKeyframes(container: AtRule): AtRule[] {
  const hoisted: AtRule[] = [];
  container.walkAtRules((atRule) => {
    if (!atRule.name.toLowerCase().endsWith('keyframes')) return;
    const wrappers: Array<{ name: string; params: string }> = [];
    let current = atRule.parent;
    while (current && current.type === 'atrule') {
      wrappers.push({ name: current.name, params: current.params });
      if (current === container) break;
      current = current.parent;
    }
    atRule.remove();
    let wrapped: AtRule = atRule;
    for (const wrapper of wrappers) {
      const outer = postcss.atRule({
        name: wrapper.name,
        params: wrapper.params,
      });
      outer.append(wrapped);
      wrapped = outer;
    }
    hoisted.push(wrapped);
  });
  return hoisted;
}

// 【補足】CSS（PostCSS の AST）全体を Web Shell 用にスコープ化する中心処理。手順:
// 1. @keyframes 名と @property（CSS カスタムプロパティ登録）名に `qwen-web-shell-` 接頭辞を付けて改名し、
//    宣言中の参照（animation: xxx や var(--xxx)）も追従させる。グローバルな名前なのでホストページと衝突しないように。
// 2. 各スタイルルールのセレクタを書き換える（:root / :host だけのものは :scope に、それ以外は scopeRuleSelector）。
// 3. @scope の中に置けないグローバルな at-rule（@charset/@import/@font-face/@property/@keyframes）を
//    トップレベルに持ち上げ、残りのスタイルルールを元の順序のまま `@scope (...) { ... }` で包む。
//    @layer は @scope の外側に残し、その内側を @scope で包む（カスケードレイヤーの順序を保つため）。
// 呼び出し元: injectCssModules()（ライブラリの出力 CSS 全体）と、下の postcss プラグイン（xterm.css）。
function scopeComponentCss(root: Root): void {
  const keyframeNames = new Map<string, string>();
  const propertyNames = new Map<string, string>();

  root.walkAtRules((atRule) => {
    const name = atRule.name.toLowerCase();
    if (name.endsWith('keyframes')) {
      const original = atRule.params.trim();
      const scoped = `qwen-web-shell-${original}`;
      keyframeNames.set(original, scoped);
      atRule.params = scoped;
    } else if (name === 'property' && atRule.params.startsWith('--')) {
      const original = atRule.params.trim();
      const scoped = `--qwen-web-shell-${original.slice(2)}`;
      propertyNames.set(original, scoped);
      atRule.params = scoped;
    }
  });
  // 【補足】長い名前から順に置換する。`--foo` を先に置換すると `--foo-bar` の一部まで書き換えてしまうため。
  const sortedPropertyNames = [...propertyNames].sort(
    ([left], [right]) => right.length - left.length,
  );

  root.walkDecls((declaration) => {
    const scopedProperty = propertyNames.get(declaration.prop);
    if (scopedProperty) declaration.prop = scopedProperty;
    for (const [original, scoped] of sortedPropertyNames) {
      declaration.value = declaration.value.replaceAll(original, scoped);
    }
    for (const [original, scoped] of keyframeNames) {
      declaration.value = declaration.value.replace(
        new RegExp(`(?<![\\w-])${escapeRegExp(original)}(?![\\w-])`, 'g'),
        scoped,
      );
    }
  });
  const scopeWhereTemplate =
    selectorParser().astSync(':where(:scope)').first.first;
  if (!scopeWhereTemplate) throw new Error('Invalid WebShell :scope selector');

  root.walkRules((rule) => {
    if (isInsideKeyframes(rule)) return;
    if (
      rule.selectors.every(
        (selector) => selector === ':root' || selector === ':host',
      )
    ) {
      rule.selector = ':scope';
      return;
    }
    const simplified = rule.selector.replace(COMPONENT_ROOT_SCOPE_RE, ':scope');
    rule.selector = scopeRuleSelector(simplified, scopeWhereTemplate);
  });

  // Global declarative at-rules (@charset, @import, @font-face, @property,
  // @keyframes) cannot live inside @scope, so hoist them to the top level
  // while keeping all style rules in their original cascade order.
  // グローバルな宣言型 at-rule（@charset、@import、@font-face、@property、@keyframes）は @scope の中に
  // 置けないので、すべてのスタイルルールを元のカスケード順のまま保ちつつ、それらをトップレベルへ持ち上げる。
  const preludeNodes: ChildNode[] = [];
  const hoistedGlobals: ChildNode[] = [];
  const scopedNodes: ChildNode[] = [];

  root.each((node) => {
    node.remove();
    if (node.type === 'atrule') {
      const name = node.name.toLowerCase();
      if (name === 'charset' || name === 'import') {
        preludeNodes.push(node);
        return;
      }
      if (
        name === 'font-face' ||
        name === 'property' ||
        name.endsWith('keyframes')
      ) {
        hoistedGlobals.push(node);
        return;
      }
      if (name === 'media' || name === 'supports') {
        hoistedGlobals.push(...hoistNestedKeyframes(node));
        if (!node.nodes || node.nodes.length === 0) return;
      }
    }
    scopedNodes.push(node);
  });

  for (const node of preludeNodes) root.append(node);
  for (const node of hoistedGlobals) root.append(node);

  // 【補足】連続するスタイルルールは 1 つの @scope にまとめ、@layer が来たらそこで一旦閉じる（flushScope）。
  // こうしてルールの出現順を崩さずに @scope で包む。
  let currentScope: AtRule | null = null;
  const flushScope = () => {
    if (currentScope) {
      root.append(currentScope);
      currentScope = null;
    }
  };

  for (const node of scopedNodes) {
    if (node.type === 'atrule' && node.name.toLowerCase() === 'layer') {
      flushScope();
      if (node.nodes && node.nodes.length > 0) {
        const innerScope = postcss.atRule({
          name: 'scope',
          params: COMPONENT_SCOPE_PRELUDE,
        });
        node.each((child) => {
          child.remove();
          innerScope.append(child);
        });
        node.append(innerScope);
      }
      root.append(node);
      continue;
    }
    if (!currentScope) {
      currentScope = postcss.atRule({
        name: 'scope',
        params: COMPONENT_SCOPE_PRELUDE,
      });
    }
    currentScope.append(node);
  }
  flushScope();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 【補足】ライブラリビルドの出力から .css アセットを取り除き、スコープ化した CSS を文字列として
// 各エントリの JS チャンク先頭に埋め込む Vite プラグイン。利用者が CSS ファイルを別途 import しなくても、
// JS を読み込むだけで <style data-qwen-web-shell="component"> が <head> に 1 回だけ追加される。
// document が無い環境（Node での SSR や素の import）では何もしない。CSP で拒否された場合は警告だけ出す。
function injectCssModules(): Plugin {
  return {
    name: 'inject-web-shell-css-modules',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const css = Object.entries(bundle)
        .filter(
          ([, item]) => item.type === 'asset' && item.fileName.endsWith('.css'),
        )
        .map(([fileName, item]) => {
          delete bundle[fileName];
          const source =
            typeof item.source === 'string'
              ? item.source
              : Buffer.from(item.source).toString('utf8');
          const root = postcss.parse(source);
          scopeComponentCss(root);
          return root.toString();
        })
        .join('\n');
      if (!css) return;
      const escapedCss = JSON.stringify(css);
      for (const item of Object.values(bundle)) {
        if (item.type !== 'chunk') continue;
        // Every entry that renders components must carry the scoped
        // stylesheet. The transcript entry is consumed on its own by the
        // `/export html` document build, so it cannot inherit the CSS from
        // the root entry.
        //
        // The two entries are built in separate rollup runs and therefore
        // carry *different* stylesheets (the transcript one is a subset), so
        // the injection guard is keyed per entry via
        // `data-qwen-web-shell-entry`. A single shared key would let whichever
        // entry loads first win: a host that imports both
        // `@qwen-code/web-shell` and `@qwen-code/web-shell/transcript` would
        // silently lose the editor/dialog rules if the transcript entry ran
        // first. Injection stays idempotent per entry. Overlapping rules must
        // retain the same relative order in both stylesheets because equal-
        // specificity declarations still depend on cascade order. Both tags
        // keep `data-qwen-web-shell="component"` so shadow-root style adoption
        // (client/shadowDom.ts) still finds them; that reader concatenates
        // every match rather than taking the first.
        //
        // 日本語
        // コンポーネントを描画するすべてのエントリは、スコープ化したスタイルシートを持たなければならない。
        // transcript エントリは `/export html` のドキュメントビルドで単独で使われるので、ルートエントリから
        // CSS を受け継ぐことはできない。
        //
        // 2 つのエントリは別々の rollup 実行でビルドされるため、*異なる*スタイルシートを持つ
        // （transcript 側はサブセット）。そこで注入の重複防止ガードは `data-qwen-web-shell-entry` で
        // エントリごとにキーを分けている。共有キー 1 つだと先に読み込まれたエントリが勝ってしまい、
        // `@qwen-code/web-shell` と `@qwen-code/web-shell/transcript` の両方を import するホストで
        // transcript が先に動くと、エディタやダイアログのルールが黙って失われる。注入はエントリごとに
        // 冪等（何度実行しても 1 回分）のまま。重なるルールは両スタイルシートで同じ相対順序を保つ必要がある
        // （詳細度が同じ宣言はカスケード順に依存するため）。両方の <style> タグは
        // `data-qwen-web-shell="component"` を保持するので、Shadow DOM 内へのスタイル取り込み
        // （client/shadowDom.ts）でも見つけられる。その読み取り側は最初の 1 つではなく一致したものを全部連結する。
        const entry = item.facadeModuleId?.endsWith('/client/managed-host.tsx')
          ? 'managed-host'
          : item.facadeModuleId?.endsWith('/client/transcript.ts')
            ? 'transcript'
            : item.facadeModuleId?.endsWith('/client/index.tsx')
              ? 'index'
              : undefined;
        if (!entry) {
          continue;
        }
        item.code =
          `const __qwenWebShellCss=${escapedCss};\n` +
          `if(typeof document!=="undefined"&&!document.querySelector('style[data-qwen-web-shell-entry="${entry}"]')){` +
          `const s=document.createElement("style");s.dataset.qwenWebShell="component";s.dataset.qwenWebShellEntry="${entry}";s.textContent=__qwenWebShellCss;try{document.head.appendChild(s);}catch(e){console.warn("[qwen-web-shell] CSS injection blocked by CSP:",e);}}\n` +
          item.code;
      }
    },
  };
}

// The transcript entry is built in its own rollup run (`--mode transcript`)
// so it only carries the CSS reachable from the read-only transcript
// renderer. Built alongside the root entry, it would inherit the full
// component stylesheet (editor, sidebar, …) that the `/export html`
// document renderer inlines into every exported file (#11031).
// The transcript renderer is inlined into every `/export html` document, under
// a byte budget that web-templates enforces at build time. Strings for
// surfaces the read-only transcript can never render have no business there:
// the Live Voice dialog and setup card alone are ~200 entries. The selection
// menu is also interactive-only; keep its converter out of the entry. Matching on the
// resolved id (not the specifier) keeps this working however the module is
// imported. Vite's ids use forward slashes on every platform while
// `path.resolve` returns backslashes on Windows, so both sides go through
// `normalizePath`: compared raw, the stub would never apply there and the
// Windows build would blow the budget this exists to protect.
//
// 日本語
// transcript エントリは独自の rollup 実行（`--mode transcript`）でビルドし、読み取り専用の
// トランスクリプト描画から到達できる CSS だけを持たせる。ルートエントリと一緒にビルドすると、
// `/export html` のドキュメント描画がすべてのエクスポートファイルにインライン化する、コンポーネント全体の
// スタイルシート（エディタ、サイドバー等）を受け継いでしまう（#11031）。
// トランスクリプト描画は、web-templates がビルド時に強制するバイト予算の下で、すべての
// `/export html` ドキュメントにインライン化される。読み取り専用のトランスクリプトが決して描画しない
// 画面の文字列はそこに要らない: Live Voice のダイアログとセットアップカードだけで約 200 エントリある。
// 選択メニューも対話専用なので、その変換処理もエントリから外す。指定子ではなく解決済み ID で照合することで、
// モジュールがどう import されても機能する。Vite の ID はどのプラットフォームでも `/` 区切りだが、
// `path.resolve` は Windows では `\` を返すので、両側とも `normalizePath` を通す。生のまま比べると
// Windows ではスタブが適用されず、このしくみが守るべき予算を超えてしまう。
// 【補足】Map の中身は「本物のモジュールの絶対パス → 代わりに使うスタブ（主に空の文言カタログ）の絶対パス」。
const TRANSCRIPT_STUBS = new Map(
  [
    [
      './client/components/messages/AssistantMessageRow.tsx',
      './client/components/messages/AssistantMessageRow.transcript-stub.tsx',
    ],
    [
      './client/components/messages/ThinkingBody.tsx',
      './client/components/messages/ThinkingBody.transcript-stub.tsx',
    ],
    [
      './client/components/streaming-tail.ts',
      './client/components/streaming-tail.transcript-stub.ts',
    ],
    [
      './client/components/messages/HookStatistics.tsx',
      './client/components/messages/HookStatistics.transcript-stub.tsx',
    ],
    [
      './client/components/message-deletion-messages.ts',
      './client/components/message-deletion-messages.transcript-stub.ts',
    ],
    [
      './client/trajectory/execution-messages.ts',
      './client/trajectory/execution-messages.transcript-stub.ts',
    ],
    ['./client/live/messages.ts', './client/live/messages.transcript-stub.ts'],
    [
      './client/browser-notifications/messages.ts',
      './client/browser-notifications/messages.transcript-stub.ts',
    ],
    [
      './client/mcp-app/messages.ts',
      './client/mcp-app/messages.transcript-stub.ts',
    ],
    [
      './client/components/artifacts/files-messages.ts',
      './client/components/artifacts/files-messages.transcript-stub.ts',
    ],
    [
      './client/components/artifacts/token-usage-messages.ts',
      './client/components/artifacts/token-usage-messages.transcript-stub.ts',
    ],
    [
      './client/voice/messages.ts',
      './client/voice/messages.transcript-stub.ts',
    ],
    [
      './client/trajectory/window-messages.ts',
      './client/trajectory/window-messages.transcript-stub.ts',
    ],
    [
      './client/trajectory/filter-messages.ts',
      './client/trajectory/filter-messages.transcript-stub.ts',
    ],
    [
      './client/components/workspace-agents/messages.ts',
      './client/components/workspace-agents/messages.transcript-stub.ts',
    ],
    [
      './client/settings/messages.ts',
      './client/settings/messages.transcript-stub.ts',
    ],
    [
      './client/components/messages/SelectionCopyMenu.tsx',
      './client/components/messages/SelectionCopyMenu.transcript-stub.tsx',
    ],
    [
      './client/utils/selectionClipboard.ts',
      './client/utils/selectionClipboard.transcript-stub.ts',
    ],
    [
      './client/components/messages/workflow-agent-details.ts',
      './client/components/messages/workflow-agent-details.transcript-stub.ts',
    ],
    [
      './client/components/managed/managed-lifecycle-messages.ts',
      './client/components/managed/managed-lifecycle-messages.transcript-stub.ts',
    ],
    [
      './client/components/managed/managed-task-messages.ts',
      './client/components/managed/managed-task-messages.transcript-stub.ts',
    ],
    [
      './client/components/managed/managed-workspace-messages.ts',
      './client/components/managed/managed-workspace-messages.transcript-stub.ts',
    ],
    [
      './client/components/managed/managed-mcp-messages.ts',
      './client/components/managed/managed-mcp-messages.transcript-stub.ts',
    ],
    [
      './client/components/managed/managed-artifact-library-messages.ts',
      './client/components/managed/managed-artifact-library-messages.transcript-stub.ts',
    ],
    [
      './client/components/artifacts/workspace-artifact-library-messages.ts',
      './client/components/artifacts/workspace-artifact-library-messages.transcript-stub.ts',
    ],
    [
      './client/components/sidebar/archived-sessions-messages.ts',
      './client/components/sidebar/archived-sessions-messages.transcript-stub.ts',
    ],
    ['./client/i18n-catalogs.ts', './client/i18n-catalogs.eager.ts'],
    ['./client/i18n-zh-tw.ts', './client/i18n-zh-tw.transcript-stub.ts'],
    ['./client/i18n-ru-part1.ts', './client/i18n-ru-part1.transcript-stub.ts'],
    ['./client/i18n-ru-part2.ts', './client/i18n-ru-part2.transcript-stub.ts'],
    ['./client/i18n-ru-part3.ts', './client/i18n-ru-part3.transcript-stub.ts'],
    ['./client/i18n-ru-part4.ts', './client/i18n-ru-part4.transcript-stub.ts'],
    ['./client/i18n-ru-part5.ts', './client/i18n-ru-part5.transcript-stub.ts'],
    ['./client/i18n-ru-part6.ts', './client/i18n-ru-part6.transcript-stub.ts'],
    [
      './client/i18n-ru-remainder.ts',
      './client/i18n-ru-remainder.transcript-stub.ts',
    ],
  ].map(([module, stub]) => [
    normalizePath(resolve(__dirname, module)),
    normalizePath(resolve(__dirname, stub)),
  ]),
);

// 【補足】transcript モード専用のプラグイン。通常の解決（this.resolve、自分自身はスキップ）で得た
// 絶対パスが TRANSCRIPT_STUBS にあればスタブのパスを返し、無ければ null（通常解決に任せる）を返す。
function stubTranscriptModules(): Plugin {
  return {
    name: 'web-shell-stub-transcript-modules',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      const resolved = await this.resolve(source, importer, {
        ...options,
        skipSelf: true,
      });
      return resolved
        ? (TRANSCRIPT_STUBS.get(normalizePath(resolved.id)) ?? null)
        : null;
    },
  };
}

// 【補足】defineConfig に関数を渡すと、CLI の `--mode` を受け取ってモードごとに設定を切り替えられる。
// css.postcss のプラグインは xterm（端末エミュレータ）の CSS だけを個別にスコープ化する。
// worker.plugins は Web Worker 用バンドルにも exceljs の差し替えを効かせるため。
export default defineConfig(({ mode }) => ({
  plugins: [
    pierreResources(),
    exceljsBrowser(),
    ...(mode === 'transcript' ? [stubTranscriptModules()] : []),
    react(),
    tailwindcss(),
    injectCssModules(),
  ],
  worker: {
    plugins: () => [exceljsBrowser()],
  },
  css: {
    postcss: {
      plugins: [
        {
          postcssPlugin: 'scope-web-shell-terminal-css',
          Once(root) {
            const file = normalizePath(root.source?.input.file ?? '').replace(
              /\?.*$/,
              '',
            );
            if (file.endsWith('/@xterm/xterm/css/xterm.css')) {
              scopeComponentCss(root);
            }
          },
        },
      ],
    },
  },
  resolve: {
    alias: {
      '@qwen-code/web-shell/daemon-react-sdk': resolve(
        __dirname,
        './client/daemon-react-sdk.ts',
      ),
      '@qwen-code/web-shell/transcript': resolve(
        __dirname,
        './client/transcript.ts',
      ),
      '@': resolve(__dirname, './client'),
    },
  },
  esbuild: {
    jsxDev: false,
  },
  build: {
    // Only the managed-host pass owns its outDir, so it can safely empty it;
    // the other passes share `dist/` with the app build.
    // 出力先を空にしてよいのは、出力先を専有する managed-host パスだけ。
    // 他のパスはアプリのビルドと `dist/` を共有している。
    emptyOutDir: mode === 'managed-host',
    // Outside `dist/`: the app build empties that directory, which would
    // silently delete a host bundle a maintainer had just produced.
    // `dist/` の外に出す: アプリのビルドがそのディレクトリを空にするので、メンテナーが作ったばかりの
    // ホスト用バンドルが黙って消されてしまうため。
    outDir: mode === 'managed-host' ? 'dist-managed-host' : 'dist',
    // Same floor as the app build: the lib bundle minifies the same xterm
    // (it is not external), and Vite 5's default target lowers its logical
    // assignments into code that throws on the first mode query. Also covers
    // the transcript entry inlined into /export html documents.
    // アプリのビルドと同じ下限（ターゲット）にする: ライブラリバンドルも同じ xterm を（external にせず）
    // 圧縮しており、Vite 5 の既定ターゲットだと論理代入演算子が、最初のモード問い合わせで例外になる
    // コードに変換されてしまう。/export html ドキュメントにインライン化される transcript エントリにも適用される。
    target: WEB_SHELL_BUILD_TARGET,
    lib: {
      entry:
        mode === 'managed-host'
          ? { index: 'client/managed-host.tsx' }
          : mode === 'transcript'
            ? { transcript: 'client/transcript.ts' }
            : {
                index: 'client/index.tsx',
                'daemon-react-sdk': 'client/daemon-react-sdk.ts',
                'code-highlighter': 'client/code-highlighter.ts',
              },
      formats: ['es'],
      fileName: (_format, entryName) => `${entryName}.js`,
    },
    rollupOptions: {
      external: (id, importer) => {
        if (mode === 'managed-host') return false;
        // Pierre requires Shiki 3/4; keep its copy inside the lazy preview bundle.
        // Pierre は Shiki 3/4 を必要とするので、その複製は遅延読み込みのプレビューバンドル内に残す。
        // 【補足】external = 「バンドルに含めず、利用者側の依存として import のまま残す」指定。
        // managed-host は単体で動く必要があるので何も external にしない。それ以外は下の一覧
        // （React やマークダウン・エディタ関連など、利用者の node_modules から読ませるもの）に一致したら external。
        if (id === 'shiki') return !importer?.includes('/@pierre/');
        return [
          'react',
          'react/jsx-runtime',
          'react/jsx-dev-runtime',
          'react-dom',
          'react-dom/client',
          'react-dom/server',
          'radix-ui',
          'lucide-react',
          'class-variance-authority',
          'clsx',
          'tailwind-merge',
          'vaul',
          'react-resizable-panels',
          '@qwen-code/sdk',
          /^@qwen-code\/sdk\//,
          '@datafe-open/markdown-chart',
          '@datafe-open/markdown-chart-echarts',
          '@datafe-open/markdown-chart-react',
          'echarts',
          /^echarts\//,
          'react-markdown',
          'remark-cjk-friendly',
          /^remark-cjk-friendly\//,
          'remark-gfm',
          'hast-util-from-html-isomorphic',
          'katex',
          /^katex\/(?!dist\/katex\.min\.css$)/,
          'codemirror',
          /^@codemirror\//,
        ].some((dependency) =>
          typeof dependency === 'string'
            ? dependency === id
            : dependency.test(id),
        );
      },
    },
  },
  define: {
    ...(mode === 'managed-host'
      ? { 'process.env.NODE_ENV': JSON.stringify('production') }
      : {}),
    __WEB_SHELL_VERSION__: JSON.stringify(pkg.version),
  },
}));
