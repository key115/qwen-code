// 【補足】このファイルの役割:
// web-shell パッケージのビルド成果物（dist/ 以下の JS/CSS）を直接読み、「出荷物の境界」が守られているかを
// 検証するテスト。ソースの単体テストでは見えない、バンドル後にしか分からない問題を捕まえる。
// 主な観点:
// - dist/index.js（対話型シェル本体）と dist/transcript.js（読み取り専用トランスクリプト。`/export html` 用）の
//   分離: 編集・削除・各種管理機能の文言やコードが transcript 側へ漏れていないこと
// - 重い機能（xterm 端末、スプレッドシート解析 Worker、翻訳カタログ）が遅延読み込みチャンクに分かれていること
// - 埋め込み先ページの CSS と干渉しないよう、注入 CSS が @scope で Web Shell のルートに閉じ込められていること
// - react / react-dom / SDK は外部化（externalize）され、ホスト側のものを使うこと
// 【補足】前提として `npm run build` 済みの dist/ が必要（無いと readFileSync が失敗する）。
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import postcss, { type ChildNode, type Rule } from 'postcss';
import ts from 'typescript';
import { FILES_MESSAGES_EN } from './components/artifacts/files-messages';
import { LIVE_MESSAGES_EN } from './live/messages';
import { COLLAB_MESSAGES_EN } from './components/workspace-agents/messages';

// 【補足】ビルド成果物のパス。__dirname はこのテストファイルのディレクトリ（client/）なので、../dist はパッケージ直下の dist。
const DIST_DIR = resolve(__dirname, '../dist');
const DIST_PATH = resolve(DIST_DIR, 'index.js');
const TRANSCRIPT_DIST_PATH = resolve(DIST_DIR, 'transcript.js');
const SERVICE_WORKER_DIST_PATH = resolve(DIST_DIR, 'sw.js');

// 【補足】以下 read* 関数は、検証対象のバンドル文字列を読む補助関数。
// - readBundle: 対話型エントリ dist/index.js
// - readTranscriptBundle: 読み取り専用エントリ dist/transcript.js
// - readPackageJavascript: dist 直下の全 .js を連結（遅延チャンクも含めた「パッケージ全体」）
function readBundle(): string {
  return readFileSync(DIST_PATH, 'utf8');
}

function readTranscriptBundle(): string {
  return readFileSync(TRANSCRIPT_DIST_PATH, 'utf8');
}

function readPackageJavascript(): string {
  return readdirSync(DIST_DIR)
    .filter((fileName) => fileName.endsWith('.js'))
    .map((fileName) => readFileSync(resolve(DIST_DIR, fileName), 'utf8'))
    .join('\n');
}

// 【補足】entry から相対パスの静的 import/export を辿り、起動時に必ず読み込まれる JS だけを連結して返す。
// TypeScript コンパイラ API（ts.createSourceFile）で構文解析して import 文を拾う。
// 動的 import()（遅延読み込み）は辿らないので、「起動時の静的 import グラフに含まれない」ことの検証に使える。
// files は Set だが、for...of の反復中に add した要素も後で反復される（幅優先探索のキュー代わり）。
function readStaticJavascript(entry: string): string {
  const files = new Set([entry]);
  const sources: string[] = [];
  for (const file of files) {
    const javascript = readFileSync(file, 'utf8');
    sources.push(javascript);
    const source = ts.createSourceFile(
      file,
      javascript,
      ts.ScriptTarget.ESNext,
    );
    for (const statement of source.statements) {
      if (
        ts.isImportDeclaration(statement) ||
        ts.isExportDeclaration(statement)
      ) {
        const specifier = statement.moduleSpecifier;
        if (
          specifier &&
          ts.isStringLiteral(specifier) &&
          specifier.text.startsWith('.')
        ) {
          files.add(resolve(dirname(file), specifier.text));
        }
      }
    }
  }
  return sources.join('\n');
}

// 【補足】バンドル先頭の `const __qwenWebShellCss="..."` から、JS に埋め込まれたコンポーネント CSS を取り出す。
// 文字列リテラルを JSON.parse してエスケープを戻している。
function readInjectedCss(bundle = readBundle()): string {
  const match = bundle.match(/^const __qwenWebShellCss=("(?:[^"\\]|\\.)*");/);
  if (!match?.[1]) throw new Error('Injected component CSS not found');
  return JSON.parse(match[1]) as string;
}

// 【補足】CSS ルールを囲む @layer の名前を返す（無ければ undefined）。親ノードを順に遡る。
function enclosingLayer(rule: Rule): string | undefined {
  let parent = rule.parent;
  while (parent) {
    if (parent.type === 'atrule' && parent.name.toLowerCase() === 'layer') {
      return parent.params;
    }
    parent = parent.parent;
  }
  return undefined;
}

// 【補足】CSS ノードを囲む @scope の引数（スコープのルートセレクタ）を返す（無ければ undefined）。
function enclosingScope(node: ChildNode): string | undefined {
  let parent = node.parent;
  while (parent) {
    if (parent.type === 'atrule' && parent.name.toLowerCase() === 'scope') {
      return parent.params;
    }
    parent = parent.parent;
  }
  return undefined;
}

// 【補足】セレクタに「:has(...) の直後に子孫の * が続く」形（例: `:has(x) *`）があるかを判定する。
// 括弧の深さを数えて :has( の閉じ括弧を探している。このような形は重い／意図しない範囲に当たるため禁止している【推測】。
function hasDescendantWildcardAfterHas(selector: string): boolean {
  let index = selector.indexOf(':has(');
  while (index !== -1) {
    let depth = 1;
    let cursor = index + ':has('.length;
    while (cursor < selector.length && depth > 0) {
      if (selector[cursor] === '(') depth += 1;
      else if (selector[cursor] === ')') depth -= 1;
      cursor += 1;
    }
    if (depth === 0 && /^\s*\*/.test(selector.slice(cursor))) {
      return true;
    }
    index = selector.indexOf(':has(', index + 1);
  }
  return false;
}

// 【補足】注入 CSS の @scope が必ず含むべき 2 つのルート: 本体のルートと、ダイアログ等のポータル用ルート。
// AGENTS.md の Web Shell 規約（CSS をルートとポータルルートに閉じ込める）をビルド結果で確認するための定数。
const EXPECTED_SCOPE_ROOTS = [
  '[data-web-shell-root][data-web-shell-shadcn]',
  '[data-web-shell-portal-root][data-web-shell-shadcn]',
] as const;

function hasWebShellScope(scopeParams: string | undefined): boolean {
  return (
    typeof scopeParams === 'string' &&
    EXPECTED_SCOPE_ROOTS.every((root) => scopeParams.includes(root))
  );
}

// 【補足】パッケージ全体の境界（何を同梱し、何を外部化・遅延化するか）と、注入 CSS の閉じ込めを検証するグループ。
describe('build artifact — package boundary', () => {
  // 【補足】Generated UI（生成 UI）の保持処理は対話型にだけ含め、読み取り専用 transcript には入れないことを検証。
  it('keeps Generated UI retention out of the read-only transcript runtime', () => {
    const withoutCss = (javascript: string) =>
      javascript.replace(/^const __qwenWebShellCss=.*\n/gm, '');
    expect(withoutCss(readTranscriptBundle())).not.toContain(
      'data-generated-ui-slot',
    );
    expect(withoutCss(readPackageJavascript())).toContain(
      'data-generated-ui-slot',
    );
  });

  // 【補足】メッセージ削除機能の文言は、対話型には含まれ、読み取り専用 transcript には含まれないことを検証。
  it('keeps deletion-only copy out of the read-only transcript', () => {
    for (const copy of [
      'Delete permanently',
      '所选原始消息将从历史中永久删除。已有摘要、命令执行效果和项目文件保持不变。已进入摘要的信息仍可能影响后续回复。',
      'Session history changed. Select the messages again before deleting.',
    ]) {
      expect(
        readPackageJavascript().includes(copy),
        `Interactive copy: ${copy}`,
      ).toBe(true);
      expect(
        readTranscriptBundle().includes(copy),
        `Read-only copy: ${copy}`,
      ).toBe(false);
    }
  });

  // 【補足】xterm（ブラウザ端末）の実行時コードと CSS が terminal-runtime-*.js という遅延チャンクにだけ入り、
  // 他のチャンクからは動的 import() でのみ参照されることを検証（初期表示を軽くするため）。
  // '.' はライブラリ版 dist、'assets' はスタンドアロンアプリ版の出力先。
  it.each(['.', 'assets'])(
    'ships the xterm runtime and stylesheet in a lazy chunk in dist/%s',
    (directory) => {
      const dir = resolve(DIST_DIR, directory);
      const files = readdirSync(dir).filter((name) => /\.(js|css)$/.test(name));
      const runtime = files.find((name) =>
        /^terminal-runtime-.*\.js$/.test(name),
      );
      expect(runtime).toBeDefined();
      const code = readFileSync(resolve(dir, runtime!), 'utf8');
      expect(code).toContain('"xterm-helper-textarea"');
      expect(code).toContain('.xterm-helper-textarea{');
      if (directory === '.') {
        expect(code).toMatch(
          /@scope\s*\(\[data-web-shell-root\]\[data-web-shell-shadcn\],\s*\[data-web-shell-portal-root\]\[data-web-shell-shadcn\]\)/,
        );
        expect(code).toMatch(
          /:where\(:scope\)\.xterm \.xterm-helper-textarea,\s*\.xterm \.xterm-helper-textarea\{/,
        );
      } else {
        expect(
          readFileSync(resolve(DIST_DIR, 'index.html'), 'utf8'),
        ).not.toContain(runtime);
      }
      const otherChunks = files
        .filter((name) => name !== runtime)
        .map((name) => readFileSync(resolve(dir, name), 'utf8'))
        .join('\n');
      expect(otherChunks).toContain(`import("./${runtime}")`);
      expect(otherChunks).not.toMatch(
        /(?:from|import)\s*["']\.\/terminal-runtime-[^"']+\.js["']/,
      );
      expect(otherChunks.includes('xterm-helper-textarea')).toBe(false);
    },
  );

  // 【補足】スプレッドシートのプレビュー UI が遅延チャンクにあり、解析処理（ExcelJS 等）は base64 で埋め込まれた
  // Web Worker の中だけに入っていることを検証。巨大な解析コードをメインスレッドや他チャンクに入れないため。
  it.each(['.', 'assets'])(
    'ships the spreadsheet worker in a lazy chunk in dist/%s',
    (directory) => {
      const chunkDir = resolve(DIST_DIR, directory);
      const files = readdirSync(chunkDir).filter((name) =>
        name.endsWith('.js'),
      );
      const previewName = files.find((name) =>
        /^SpreadsheetPreview-.*\.js$/.test(name),
      );
      expect(previewName).toBeDefined();
      const preview = readFileSync(resolve(chunkDir, previewName!), 'utf8');
      expect(preview).toContain('data-web-shell-excel-preview');
      expect(preview).toContain('new Worker(');
      expect(preview).toContain('createObjectURL');
      const otherChunks = files
        .filter((name) => name !== previewName)
        .map((name) => readFileSync(resolve(chunkDir, name), 'utf8'))
        .join('\n');
      expect(otherChunks.includes(`import("./${previewName}")`)).toBe(true);
      expect(
        /(?:from|import)\s*["']\.\/SpreadsheetPreview-[^"']+\.js["']/.test(
          otherChunks,
        ),
      ).toBe(false);
      expect(otherChunks.includes('data-web-shell-excel-preview')).toBe(false);
      const workerCode = preview.match(/["']([A-Za-z0-9+/=]{1000,})["']/)?.[1];
      expect(workerCode).toBeDefined();
      const decodedWorker = Buffer.from(workerCode!, 'base64').toString();
      // UI が遅延読み込みのままでも、解析コードは Worker の中に留めなければならない。
      // Parser code must stay inside the worker, even if the UI remains lazy.
      for (const marker of [
        'Worksheet index is outside the preview range.',
        'Cannot merge already merged cells',
      ]) {
        expect(
          decodedWorker.includes(marker),
          `Worker contains ${marker}`,
        ).toBe(true);
        expect(
          preview.includes(marker),
          `Parser leaked into preview: ${marker}`,
        ).toBe(false);
        expect(
          otherChunks.includes(marker),
          `Parser leaked outside worker: ${marker}`,
        ).toBe(false);
      }
      expect(otherChunks.includes(workerCode!)).toBe(false);
      // 埋め込み先のホストに、外部の ExcelJS/SSF パッケージを自分で解決させてはならない（同梱する）。
      // Embedded hosts must not resolve external ExcelJS/SSF packages themselves.
      expect(
        /(?:from|import)\s*["'](?:exceljs|ssf)["']/.test(
          `${preview}\n${otherChunks}\n${decodedWorker}`,
        ),
      ).toBe(false);
    },
  );

  // 【補足】別パッケージ @qwen-code/webui に依存していないことを検証。
  it('does not depend on @qwen-code/webui', () => {
    const bundle = readPackageJavascript();
    expect(bundle).not.toContain('@qwen-code/webui');
  });

  // 【補足】Service Worker の登録処理はスタンドアロンアプリ専用で、埋め込み用バンドルには入れないことを検証。
  it('keeps standalone service-worker registration out of embedded bundles', () => {
    expect(readPackageJavascript()).not.toContain(
      'service worker registration failed',
    );
  });

  // 【補足】DaemonSessionProvider のソースがこのパッケージ内に同梱されていることを検証。
  it('owns the DaemonSessionProvider source code', () => {
    const bundle = readPackageJavascript();
    expect(bundle).toContain(
      'useDaemonSessionNotices must be used within DaemonSessionProvider',
    );
  });

  // 【補足】react / react-dom を同梱せずホストのものを使う（外部化）こと、本番用 JSX ランタイムでビルドされ
  // 開発用の jsxDEV やファイル名情報が残っていないことを検証。React が二重に読み込まれる問題を防ぐ。
  it('externalizes react and react-dom', () => {
    const bundle = readPackageJavascript();
    expect(bundle).toContain('from "react"');
    expect(bundle).toContain('from "react/jsx-runtime"');
    expect(bundle).not.toContain('react/jsx-dev-runtime');
    expect(bundle).not.toContain('jsxDEV');
    expect(bundle).not.toContain('fileName:');
  });

  // 【補足】会話エクスポートの HTML 生成には、ホストの react-dom/server を使うことを検証。
  it('uses the host React DOM server renderer for conversation exports', () => {
    expect(readPackageJavascript()).toContain('from "react-dom/server"');
  });

  // 【補足】@qwen-code/sdk の実装（DaemonSessionClient クラス等）を同梱せず外部化していることを検証。
  it('externalizes @qwen-code/sdk subpaths', () => {
    const bundle = readPackageJavascript();
    // SDK の実装本体を含んでいてはならない。
    // Should not contain raw SDK implementation
    expect(bundle).not.toMatch(/DaemonSessionClient\s*\{/);
  });

  // 【補足】Pierre（ファイルプレビュー用の構文ハイライト関連ライブラリ）は同梱し、ライセンス表記（NOTICES.txt）にも載せる。
  // 一方、ホスト側のコードハイライタ（codeHighlighter-*.js）は外部の shiki を使う。Pierre 側は JavaScript 正規表現エンジンを
  // 使い、ホストの Shiki のメジャーバージョンに左右されないことを検証。
  it('bundles Pierre highlighter dependencies instead of resolving the host Shiki major', () => {
    const notices = readFileSync(resolve(DIST_DIR, '../NOTICES.txt'), 'utf8');
    for (const name of ['diffs', 'trees', 'theming', 'theme']) {
      expect(notices).toContain(`@pierre/${name}@`);
    }
    const treeAttribution = notices
      .split('@pierre/trees@')[1]!
      .split(
        '============================================================',
      )[0]!;
    // これは同梱された tree ライブラリの NOTICE（クレジット表記）であり、別の依存エントリではない。
    // This is the bundled tree's NOTICE credit, not a separate dependency entry.
    expect(treeAttribution).toContain('Original license for');
    expect(treeAttribution).toContain('headless-tree/core');
    expect(notices).toContain('shiki@4.');
    expect(readPackageJavascript()).not.toMatch(
      /(?:from\s*|import\s*\()\s*["']@pierre\//,
    );
    const previews = readdirSync(DIST_DIR).filter((name) =>
      /^PierreFilePreview-.*\.js$/.test(name),
    );
    expect(previews).toHaveLength(1);
    const preview = readFileSync(resolve(DIST_DIR, previews[0]!), 'utf8');
    expect(preview).not.toMatch(/from\s+["']shiki["']/);
    expect(preview).toContain('createJavaScriptRegexEngine');
    const hostHighlighter = readdirSync(DIST_DIR).find((name) =>
      /^codeHighlighter-.*\.js$/.test(name),
    );
    expect(hostHighlighter).toBeDefined();
    expect(readFileSync(resolve(DIST_DIR, hostHighlighter!), 'utf8')).toContain(
      'from "shiki"',
    );
  });

  // 【補足】注入 CSS の全ルールが、ネイティブの @scope で Web Shell のルート（本体とポータル）に閉じ込められているかを検証。
  // 同時に以下を禁止する:
  // - 旧方式の :where([data-web-shell-root]...) によるスコープ
  // - :has(...) の直後の子孫ワイルドカード
  // - @font-face / @property / @keyframes を @scope の中に入れること（これらはグローバル登録なのでスコープ内では無効・不正になる）
  // @keyframes の中のルール（0%, 100% など）はセレクタではないので対象外にしている。
  it('scopes every component CSS rule to a WebShell root via native @scope', () => {
    for (const bundle of [readBundle(), readTranscriptBundle()]) {
      const root = postcss.parse(readInjectedCss(bundle));
      const unscoped: string[] = [];
      const legacyWhereScoped: string[] = [];
      const descendantHasWildcards: string[] = [];
      const nestedGlobals: string[] = [];

      root.walkRules((rule) => {
        let parent = rule.parent;
        while (parent) {
          if (
            parent.type === 'atrule' &&
            parent.name.toLowerCase().endsWith('keyframes')
          ) {
            return;
          }
          parent = parent.parent;
        }
        if (!hasWebShellScope(enclosingScope(rule))) {
          unscoped.push(rule.selector);
        }
        if (
          rule.selector.includes(
            ':where([data-web-shell-root][data-web-shell-shadcn]',
          )
        ) {
          legacyWhereScoped.push(rule.selector);
        }
        if (hasDescendantWildcardAfterHas(rule.selector)) {
          descendantHasWildcards.push(rule.selector);
        }
      });

      root.walkAtRules((atRule) => {
        const name = atRule.name.toLowerCase();
        if (
          (name === 'font-face' ||
            name === 'property' ||
            name.endsWith('keyframes')) &&
          enclosingScope(atRule) !== undefined
        ) {
          nestedGlobals.push(`@${atRule.name} ${atRule.params}`);
        }
      });

      expect(unscoped).toEqual([]);
      expect(legacyWhereScoped).toEqual([]);
      expect(descendantHasWildcards).toEqual([]);
      expect(nestedGlobals).toEqual([]);
    }
  });

  // 【補足】Tailwind のテーマ変数（--spacing 等）が :root や :host ではなく、Web Shell ルートの :scope に定義されることを検証。
  // :root に出すとホストページ全体の変数を書き換えてしまうため。
  it('applies Tailwind theme variables to WebShell roots', () => {
    const themeRules: Array<{ selector: string; scope: string | undefined }> =
      [];
    postcss.parse(readInjectedCss()).walkRules((rule) => {
      if (
        rule.nodes.some(
          (node) => node.type === 'decl' && node.prop === '--spacing',
        )
      ) {
        themeRules.push({
          selector: rule.selector,
          scope: enclosingScope(rule),
        });
      }
    });

    expect(
      themeRules.some(
        (entry) => entry.selector === ':scope' && hasWebShellScope(entry.scope),
      ),
    ).toBe(true);
    expect(themeRules.map((entry) => entry.selector)).not.toEqual(
      expect.arrayContaining([
        expect.stringContaining(':root'),
        expect.stringContaining(':host'),
      ]),
    );
  });

  // 【補足】スクロールバーの配色ルールが :scope と :scope * に適用され、ポータル内でも効くことを検証。
  it('keeps scrollbar styles available inside component and portal roots', () => {
    let scrollbarRootRule: Rule | undefined;
    postcss.parse(readInjectedCss()).walkRules((rule) => {
      if (
        rule.nodes.some(
          (node) =>
            node.type === 'decl' &&
            node.prop === 'scrollbar-color' &&
            node.value === 'var(--scrollbar-thumb) var(--scrollbar-track)',
        )
      ) {
        scrollbarRootRule = rule;
      }
    });

    expect(scrollbarRootRule?.selectors).toEqual([':scope', ':scope *']);
    expect(hasWebShellScope(enclosingScope(scrollbarRootRule!))).toBe(true);
  });

  // 【補足】CSS の並び順（後勝ち）の検証。見出し・フォーム要素のリセット → Tailwind ユーティリティ → CSS Modules の順で、
  // いずれも @layer の外（レイヤー無し）に置く。レイヤー内のルールはレイヤー外のホストのセレクタに負けるため、
  // ホストページの素のセレクタより強く効かせるにはレイヤー外である必要がある。
  // また theme/base/components/utilities という名前の @layer があるとホストの Tailwind と衝突するので残していないことも確認する。
  it('keeps component resets and utilities above plain host selectors', () => {
    const root = postcss.parse(readInjectedCss());
    const rules: Rule[] = [];
    root.walkRules((rule) => rules.push(rule));

    const headingIndex = rules.findIndex(
      (rule) =>
        rule.selector.includes(':where(h1,h2,h3,h4,h5,h6)') &&
        rule.nodes.some(
          (node) =>
            node.type === 'decl' &&
            node.prop === 'font' &&
            node.value === 'inherit',
        ),
    );
    const formControlIndex = rules.findIndex(
      (rule) =>
        rule.selector.includes(
          ':where(button,input,optgroup,select,textarea)',
        ) &&
        rule.nodes.some(
          (node) =>
            node.type === 'decl' &&
            node.prop === 'font' &&
            node.value === 'inherit',
        ),
    );
    const utilityIndex = rules.findIndex((rule) =>
      rule.selector.includes('.px-2\\.5'),
    );
    const cssModuleIndex = rules.findIndex((rule) =>
      rule.nodes.some(
        (node) => node.type === 'decl' && node.prop === '--chat-content-width',
      ),
    );

    expect(headingIndex).toBeGreaterThanOrEqual(0);
    expect(formControlIndex).toBeGreaterThanOrEqual(0);
    expect(utilityIndex).toBeGreaterThan(headingIndex);
    expect(utilityIndex).toBeGreaterThan(formControlIndex);
    expect(cssModuleIndex).toBeGreaterThan(utilityIndex);

    const headingRule = rules[headingIndex]!;
    const formControlRule = rules[formControlIndex]!;
    const utilityRule = rules[utilityIndex]!;
    const cssModuleRule = rules[cssModuleIndex]!;

    expect(enclosingLayer(headingRule)).toBeUndefined();
    expect(enclosingLayer(formControlRule)).toBeUndefined();
    expect(enclosingLayer(utilityRule)).toBeUndefined();
    expect(headingRule.selector).toContain(':scope');
    expect(hasWebShellScope(enclosingScope(headingRule))).toBe(true);
    expect(hasWebShellScope(enclosingScope(cssModuleRule))).toBe(true);
    expect(cssModuleRule.selector).toContain(':where(:scope).');
    expect(cssModuleRule.selector).not.toContain(
      ':where([data-web-shell-root][data-web-shell-shadcn]',
    );
    expect(cssModuleRule.selector).not.toContain(':is([data-web-shell-root]');

    const conflictingLayers: string[] = [];
    root.walkAtRules('layer', (atRule) => {
      if (
        ['theme', 'base', 'components', 'utilities'].includes(atRule.params)
      ) {
        conflictingLayers.push(atRule.params);
      }
    });
    expect(conflictingLayers).toEqual([]);
  });

  // 【補足】iOS で入力欄にフォーカスしたとき自動ズームされるのを防ぐ「font-size: 16px」ルールが、
  // タッチ端末向けの @supports / @media の中に 1 つだけあり、スコープ済み・レイヤー無しであることを検証。
  it('keeps the iOS input size rule scoped and unlayered in shared CSS', () => {
    const css = postcss.parse(readInjectedCss(readTranscriptBundle()));
    const rules: Rule[] = [];
    css.walkAtRules('supports', (supports) => {
      if (!/^\(-webkit-touch-callout:\s*none\)$/.test(supports.params)) return;
      supports.walkAtRules('media', (media) => {
        expect(media.params.replace(/\s+/g, '')).toBe(
          '(hover:none)and(pointer:coarse)',
        );
        media.walkRules((rule) => rules.push(rule));
      });
    });

    expect(rules).toHaveLength(1);
    const rule = rules[0]!;
    expect(enclosingLayer(rule)).toBeUndefined();
    expect(rule.selector).toContain(':scope');
    expect(hasWebShellScope(enclosingScope(rule))).toBe(true);
    for (const field of [
      'input:is(:not([type])',
      'textarea',
      '[contenteditable',
      '[data-composer] .cm-content',
      '[data-composer] .cm-line',
    ]) {
      expect(rule.selector).toContain(field);
    }
    expect(
      rule.nodes.some(
        (node) =>
          node.type === 'decl' &&
          node.prop === 'font-size' &&
          node.value === '16px',
      ),
    ).toBe(true);
  });

  // 【補足】全画面パネル（panelFullscreen）では会話の最大幅制限を外す（100% にする）ルールがあることを検証。
  it('removes the transcript width cap from fullscreen panels', () => {
    let fullscreenRule: Rule | undefined;
    postcss.parse(readInjectedCss()).walkRules((rule) => {
      if (
        rule.selector.includes('panelFullscreen') &&
        rule.nodes.some(
          (node) =>
            node.type === 'decl' &&
            node.prop === '--chat-content-width' &&
            node.value === '100%',
        )
      ) {
        fullscreenRule = rule;
      }
    });

    expect(fullscreenRule).toBeDefined();
    expect(fullscreenRule?.nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'decl',
          prop: '--chat-responsive-content-width',
          value: '100%',
        }),
      ]),
    );
    expect(fullscreenRule?.selector).toMatch(
      /\._panelFullscreen_[A-Za-z0-9_]+$/,
    );
    expect(fullscreenRule?.selector).not.toContain('panelDrawer');
    expect(fullscreenRule?.selector).not.toContain(':not(');
  });

  // 【補足】@keyframes と @property はページ全体で共有される名前なので、qwen-web-shell- 接頭辞を付けて
  // ホストページの同名定義と衝突しないようにしていることを検証。
  it('prefixes global CSS registrations and animations', () => {
    const unscoped: string[] = [];
    postcss.parse(readInjectedCss()).walkAtRules((atRule) => {
      const name = atRule.name.toLowerCase();
      if (
        name.endsWith('keyframes') &&
        !atRule.params.startsWith('qwen-web-shell-')
      ) {
        unscoped.push(`@${atRule.name} ${atRule.params}`);
      }
      if (
        name === 'property' &&
        !atRule.params.startsWith('--qwen-web-shell-')
      ) {
        unscoped.push(`@property ${atRule.params}`);
      }
    });
    expect(unscoped).toEqual([]);
  });

  // 【補足】メッセージのテキスト選択時のハイライト（::selection）がライブラリ版の注入 CSS にも入っていることを検証（#8214）。
  it('ships the ::selection highlight for message content in the lib bundle (#8214)', () => {
    // The defensive ::selection rule must reach embedded deployments -
    // i.e. it must be in the component-scoped CSS injected into dist/index.js,
    // not only the standalone app's standalone.css. Asserting the rule is
    //
    // 日本語
    // 防御的な ::selection ルールは埋め込み配備にも届かなければならない。つまりスタンドアロンアプリの
    // standalone.css だけでなく、dist/index.js に注入されるコンポーネント用スコープ付き CSS に入っている必要がある。
    // ルールが存在し WebShell ルート配下にスコープされていることを確認して、ライブラリ版での修正を固定する。
    // present and scoped under the WebShell root pins the lib-bundle fix.
    let matched: Rule | undefined;
    postcss.parse(readInjectedCss()).walkRules((rule) => {
      // Match the effect (selectable rows get a ::selection rule scoped to
      // the WebShell root), not the exact notation - a maintainer changing
      // `background` to `background-color` (the CSS Pseudo-Elements-4 name)
      // 正確な書き方ではなく効果（選択可能な行が WebShell ルートにスコープされた ::selection ルールを持つ）で照合する。
      // メンテナーが `background` を `background-color`（CSS Pseudo-Elements-4 の名前）に変えても、
      // e2e テストが通っている限りこの固定テストが壊れないようにするため。
      // should not break this pin while the e2e one stays green.
      if (
        rule.selector.includes('[data-user-selectable]') &&
        rule.selector.includes('::selection')
      ) {
        matched = rule;
      }
    });
    expect(
      matched,
      '::selection rule for [data-user-selectable] missing from lib bundle',
    ).toBeDefined();
    expect(hasWebShellScope(enclosingScope(matched!))).toBe(true);
    expect(
      matched?.nodes.some(
        (n) =>
          n.type === 'decl' &&
          (n.prop === 'background' || n.prop === 'background-color'),
      ),
    ).toBe(true);
  });

  // 【補足】数式表示ライブラリ KaTeX の CSS がスコープ済みで、フォントは data URI（base64）で埋め込まれていることを検証。
  // 埋め込み先や HTML エクスポートでも外部フォントファイル無しで数式が表示できるようにするため。
  it('ships self-contained KaTeX styles and fonts for embedded transcripts', () => {
    const css = readInjectedCss();
    const root = postcss.parse(css);
    let mathmlRule: Rule | undefined;
    let hasInlineFont = false;

    root.walkRules((rule) => {
      if (rule.selector.includes('.katex-mathml')) {
        mathmlRule = rule;
      }
    });
    root.walkAtRules('font-face', (atRule) => {
      if (
        atRule.nodes?.some(
          (node) =>
            node.type === 'decl' &&
            node.prop === 'src' &&
            node.value.includes('data:font/woff2;base64,'),
        )
      ) {
        hasInlineFont = true;
      }
    });

    expect(hasWebShellScope(enclosingScope(mathmlRule!))).toBe(true);
    expect(hasInlineFont).toBe(true);
  });
});

// 【補足】Live Voice（音声入力）のマイク音声取り込み用 AudioWorklet が、正しく別ファイルとして出力されているかを検証するグループ。
describe('build artifact — Live Voice capture worklet', () => {
  // audioWorklet.addModule() is subject to the Web Shell CSP (`script-src
  // 'self'`, no `data:` or `blob:`). At ~2 KB the worklet is under Vite's
  // inline limit, and an inlined module fails to load — silently, because the
  // client then falls back to the deprecated main-thread capture node. No
  // unit test can see that; only the emitted files can.
  //
  // 日本語
  // audioWorklet.addModule() は Web Shell の CSP（`script-src 'self'`、`data:` や `blob:` は不可）の制約を受ける。
  // worklet は約 2 KB で Vite のインライン化上限を下回るため、インライン化されるとモジュールの読み込みに失敗する。
  // しかもクライアントは非推奨のメインスレッド取り込みノードへフォールバックするので、失敗は表に出ない。
  // どの単体テストもそれを検知できず、出力されたファイルを見るしかない。
  const ASSETS_DIR = resolve(DIST_DIR, 'assets');

  // 【補足】worklet がアプリ用ビルドの assets/ に同一オリジンのファイルとして 1 つ出力され、import を含まないことを検証。
  it('ships the worklet as a same-origin file in the app build', () => {
    const emitted = readdirSync(ASSETS_DIR).filter((fileName) =>
      /^capture-worklet-.+\.js$/.test(fileName),
    );
    expect(emitted).toHaveLength(1);
    const source = readFileSync(resolve(ASSETS_DIR, emitted[0]!), 'utf8');
    expect(source).toContain("registerProcessor('qwen-live-capture'");
    // オーディオスレッドからクラシックなモジュールとして読み込まれるため、解決すべき import があってはならない。
    // Loaded as a classic module by the audio thread: nothing to resolve.
    expect(source).not.toMatch(/^\s*import\s/m);
  });

  // 【補足】アプリのバンドルが worklet をファイルの URL で参照し、data: URL としてインライン化していないことを検証。
  it('references that file from the app bundle, not an inlined data: URL', () => {
    const appJavascript = readdirSync(ASSETS_DIR)
      .filter((fileName) => fileName.endsWith('.js'))
      .map((fileName) => readFileSync(resolve(ASSETS_DIR, fileName), 'utf8'))
      .join('\n');
    expect(appJavascript).toMatch(/assets\/capture-worklet-[^"'`]+\.js/);
    expect(appJavascript).not.toContain(
      // base64 of the worklet's licence header, i.e. the module inlined
      // （上の訳）worklet のライセンスヘッダーを base64 化したもの。つまりモジュールがインライン化された状態。
      'data:text/javascript;base64,LyoqCiAqIEBsaWNlbnNl',
    );
  });
});

// 【補足】スタンドアロン PWA（インストール可能な Web アプリ）用 Service Worker の出力を検証するグループ。
describe('build artifact — standalone PWA', () => {
  // 【補足】sw.js が ES モジュール構文を含まないクラシックスクリプトであり、キャッシュ名にパッケージのバージョンを
  // 含むこと（バージョン更新時に古いキャッシュを捨てられるように）を検証。
  it('emits a classic root service worker tied to the package version', () => {
    const worker = readFileSync(SERVICE_WORKER_DIST_PATH, 'utf8');
    const packageJson = JSON.parse(
      readFileSync(resolve(__dirname, '../package.json'), 'utf8'),
    ) as { version: string };

    expect(worker).not.toMatch(/^\s*(?:import|export)\b/m);
    expect(worker).not.toContain('import.meta');
    expect(worker).toContain('qwen-code-shell-v1-');
    expect(worker).toContain(JSON.stringify(packageJson.version));
  });
});

describe('build artifact — transcript entry (#11031)', () => {
  // `@qwen-code/web-shell/transcript` exists so the self-contained
  // `/export html` document renderer can bundle the read-only transcript
  // without the interactive shell. Nothing here is enforced by tree shaking:
  // the package root injects its stylesheet as a top-level side effect, which
  // no bundler can drop, so the boundary has to be a real entry point.
  //
  // 日本語
  // `@qwen-code/web-shell/transcript` は、自己完結型の `/export html` 文書レンダラーが対話型シェル抜きで
  // 読み取り専用トランスクリプトをバンドルできるようにするために存在する。ここで守っているものはツリーシェイキング
  // （未使用コードの除去）では保証されない。パッケージのルートはトップレベルの副作用としてスタイルシートを注入し、
  // それはどのバンドラーも除去できないので、境界は本物のエントリポイントでなければならない。
  // 【補足】このグループは「transcript エントリに対話型専用のコード・文言・キーが入っていないこと」を網羅的に検証する。
  it('does not pull the editor stack into the transcript entry', () => {
    // Import specifiers of externals survive minification verbatim, so their
    // absence is a reliable signal that the module never entered the graph.
    // The signal lives in the JS only: injectCssModules (vite.lib.config.ts)
    // prepends the stylesheet as a single-line `__qwenWebShellCss` constant,
    // and Tailwind v4 compiles classes from every scanned source file rather
    // than this entry's graph, so the CSS carries e.g. drawer.tsx's
    // `data-[vaul-drawer-direction=…]` selectors even though no transcript JS
    // imports vaul. Guard the JS remainder; if the injection shape changes
    // the replace() is a no-op and these checks fail loudly, not falsely.
    //
    // 日本語
    // 外部依存の import 指定子は minify（圧縮）後もそのまま残るので、それが無いことは「そのモジュールが依存グラフに
    // 入らなかった」ことの信頼できる証拠になる。この証拠は JS 側にしか無い。injectCssModules（vite.lib.config.ts）は
    // スタイルシートを 1 行の `__qwenWebShellCss` 定数として先頭に付け、Tailwind v4 はこのエントリのグラフではなく
    // スキャン対象の全ソースからクラスを生成する。そのため CSS には、transcript の JS が vaul を import していなくても
    // drawer.tsx の `data-[vaul-drawer-direction=…]` セレクタが含まれる。よって CSS 定数を除いた JS 部分を検査する。
    // 注入の形式が変わると replace() が何もしなくなり、これらの検査は誤って通るのではなく明確に失敗する。
    const js = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    expect(js).not.toContain('@codemirror/');
    expect(js).not.toContain('"codemirror"');
    expect(js).not.toContain('vaul');
  });

  // 【補足】Managed（管理型）モードのツール詳細取得 API（/tool-details/get）は対話型にだけ含まれることを検証。
  it('keeps Managed tool-detail transport out of the transcript entry', () => {
    expect(readPackageJavascript()).toContain('/tool-details/get');
    expect(readTranscriptBundle()).not.toContain('/tool-details/get');
  });

  // 【補足】Managed の MCP サーバー管理用の通信と文言が transcript に入っていないことを検証。
  it('keeps Managed MCP management transport and copy out of the transcript entry', () => {
    const transcript = readTranscriptBundle();
    const packaged = readPackageJavascript();
    for (const content of [
      '/session-mcp/management/submit',
      'Choose an exact definition published for this Runtime and Workspace.',
      '原命令仍需确认，请先查询该命令，再开始其他修改。',
    ]) {
      expect(packaged).toContain(content);
      expect(transcript).not.toContain(content);
    }
  });

  // 【補足】成果物ライブラリ（artifact library）の文言と翻訳キー参照が、各言語とも対話型にだけ含まれることを検証。
  it('keeps artifact-library copy and lookups in the interactive entry only', () => {
    const js = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    expect(js).not.toMatch(/["'`]managed\.artifactLibrary\./);
    expect(js).not.toMatch(/["'`]workspaceArtifactLibrary\./);
    expect(js).not.toContain(
      'No artifacts have been produced in this workspace yet.',
    );
    expect(js).not.toContain('此工作区还没有产出产物。');
    expect(js).not.toContain('В этом Workspace ещё нет артефактов.');
    const interactive = readPackageJavascript();
    expect(interactive).toContain('managed.artifactLibrary.title');
    expect(interactive).toContain('workspaceArtifactLibrary.title');
    expect(interactive).toContain('Artifact library');
    expect(interactive).toContain('产物库');
    expect(interactive).toContain('Библиотека артефактов');
  });

  // 【補足】ワークスペースのファイル書き込み・削除・アップロードなど変更系メソッドが transcript に入っていないことを検証。
  // 読み取り系（dirList）は transcript にも含まれる。
  it('keeps workspace mutations out of the read-only transcript entry', () => {
    const transcript = readTranscriptBundle();
    const packaged = readPackageJavascript();
    for (const method of [
      'writeWorkspaceFile',
      'createWorkspaceDirectory',
      'deleteWorkspaceDirectory',
      'deleteWorkspaceFile',
      'uploadWorkspaceFile',
    ]) {
      expect(packaged).toContain(method);
      expect(transcript).not.toContain(method);
    }
    expect(transcript).toContain('dirList');
  });

  // 【補足】選択範囲コピー（数式変換含む）の機能が transcript に入っていないことを検証。
  it('keeps selection copying and its converter out of the transcript entry', () => {
    const js = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    expect(js).not.toContain('data-selection-copy-math');
    expect(js).not.toContain('selectionCopyListWrapper');
  });

  // 【補足】ファイル画面専用の文言とその翻訳キーが transcript に入っていないことを検証。
  it('excludes Files-only messages from the transcript entry', () => {
    const bundle = readTranscriptBundle();
    for (const key of [
      'files.description',
      'files.reloadUnavailable',
      'files.sourceTooLarge',
    ] as const)
      expect(bundle).not.toContain(FILES_MESSAGES_EN[key]);
    for (const key of Object.keys(FILES_MESSAGES_EN)) {
      expect(bundle).not.toContain(`"${key}"`);
      expect(bundle).not.toContain(`'${key}'`);
    }
  });

  // 【補足】トークン使用量表示の文言・キーが対話型にだけ含まれることを検証。
  it('keeps Token Usage copy and lookups in the interactive entry only', () => {
    expect(readTranscriptBundle()).not.toMatch(/["'`]tokenUsage\./);
    const interactive = readPackageJavascript();
    expect(interactive).toContain('tokenUsage.inputWithCacheRate');
    expect(interactive).toContain('Failed to load token usage.');
    expect(interactive).toContain('Token 消耗加载失败。');
  });

  it('carries no Live Voice strings and looks none up', () => {
    // vite.lib.config.ts swaps client/live/messages.ts for an empty stub in
    // this build, which keeps ~200 entries out of every exported document. It
    // is only safe while nothing in the bundle asks for one: a lookup here
    // would render as its key name. Key literals survive minification, so
    // their absence shows that no Live surface entered the graph — the app
    // itself may use them anywhere (the composer's add menu does).
    //
    // 日本語
    // vite.lib.config.ts はこのビルドで client/live/messages.ts を空のスタブに差し替え、エクスポートされる各文書から
    // 約 200 件の文言を取り除いている。これが安全なのは、バンドル内の何もそれを参照しない間だけ: ここで参照があると
    // キー名がそのまま表示されてしまう。キーの文字列リテラルは minify 後も残るので、それが無いことで
    // Live の画面が依存グラフに入っていないと分かる。アプリ本体ではどこで使ってもよい（入力欄の追加メニューが使っている）。
    const js = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    const keys = Object.keys(LIVE_MESSAGES_EN);
    expect(keys.length).toBeGreaterThan(50);
    const present = keys.filter(
      (key) => js.includes(`"${key}"`) || js.includes(`'${key}'`),
    );
    expect(present).toEqual([]);
    expect(js).not.toContain('Talk in this browser');
  });

  // 【補足】音声入力（ディクテーション）の文言・キーが対話型にだけ含まれることを検証。
  it('keeps dictation strings in the interactive entry only', () => {
    const js = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    expect(js).not.toMatch(/["'`]voice\./);
    const interactive = readPackageJavascript();
    expect(interactive).toContain('voice.error.noModel');
    expect(interactive).toContain('Dismiss voice message');
    expect(interactive).toContain('当前工作区未配置语音模型。');
  });

  it('carries no collaboration strings and looks none up', () => {
    // Same arrangement as Live Voice: the collaboration dictionary is stubbed
    // in this build, which is only safe while no transcript surface asks for
    // one of its keys.
    // Live Voice と同じ仕組み: このビルドではコラボレーションの辞書がスタブ化されており、
    // transcript のどの画面もそのキーを参照しない間だけ安全である。
    const js = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    const keys = Object.keys(COLLAB_MESSAGES_EN);
    expect(keys.length).toBeGreaterThan(50);
    expect(
      keys.filter((key) => js.includes(`"${key}"`) || js.includes(`'${key}'`)),
    ).toEqual([]);
  });

  // 【補足】Managed のタスクパネルの翻訳キーが transcript に入っていないことを検証。
  it('carries no Managed task-panel strings or lookups', () => {
    const js = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    expect(js.includes('managed.tasks.')).toBe(false);
  });

  // 【補足】ブラウザ通知（browser-turn-notifications.tsx）の文言・キーが対話型にだけ含まれることを検証。
  it('keeps browser notification strings and lookups in the interactive entry only', () => {
    const js = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    expect(js).not.toContain('browserNotifications.');
    const interactive = readPackageJavascript();
    expect(interactive).toContain('browserNotifications.helpMac');
    expect(interactive).toContain('browserNotifications.approval');
    expect(interactive).toContain('Open System Settings → Notifications.');
    expect(interactive).toContain('浏览器（Chrome');
  });

  // 【補足】リモートワークスペース登録の文言キーが対話型にだけ含まれることを検証。
  it('keeps remote Workspace registration copy in the interactive entry', () => {
    expect(readPackageJavascript()).toContain('managed.remoteWorkspaceAdd');
    expect(readTranscriptBundle()).not.toContain('managed.remoteWorkspace');
  });

  it('carries no settings strings and looks none up', () => {
    // Same contract as the Live Voice stub above, for
    // client/settings/messages.ts: a settings.* lookup here would render as
    // its key name, and a settings.* entry left in i18n.tsx would ship in
    // every exported document.
    // 上の Live Voice スタブと同じ約束事を client/settings/messages.ts にも適用する: ここで settings.* を参照すると
    // キー名がそのまま表示され、i18n.tsx に settings.* の項目を残すとエクスポートされる全文書に含まれてしまう。
    const js = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    expect(js).not.toMatch(/["'`]settings\./);
  });

  // 【補足】MCP App のメッセージ審査（レビュー）画面の文言・キーが対話型にだけ含まれることを検証。
  it('keeps MCP App message review strings in the interactive entry only', () => {
    const js = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    expect(js).not.toMatch(/["'`]mcpApp\.message\./);
    const interactive = readPackageJavascript();
    expect(interactive).toContain('mcpApp.message.title');
    expect(interactive).toContain('Review App message');
    expect(interactive).toContain('审阅 App 消息');
  });

  // 【補足】trajectory（実行軌跡）ビューの操作部品（フィルタ・ウィンドウ等）の文言キーが対話型にだけ含まれることを検証。
  it('keeps trajectory chrome strings in the interactive entry only', () => {
    const js = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    expect(js).not.toMatch(
      /["'`]trajectory\.(filter|window|summary|pill|boundary|about)\./,
    );
    expect(readPackageJavascript()).toContain('trajectory.window.return');
    expect(readPackageJavascript()).toContain('trajectory.pill.live');
    expect(readPackageJavascript()).toContain('trajectory.filter.search');
    expect(readPackageJavascript()).toContain('Search loaded records');
  });

  // 【補足】ロシア語・繁体字中国語の翻訳カタログが対話型にだけ含まれ、transcript には入っていないことを検証。
  it('keeps the Russian and Traditional Chinese catalogs in the interactive entry only', () => {
    const transcript = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    const interactive = readPackageJavascript();
    expect(interactive).toContain('Что вы хотите сделать?');
    expect(interactive).toContain('Недельный лимит кредитов исчерпан');
    expect(interactive).toContain('Вас @упомянули в комментарии');
    expect(interactive).toContain('週額度已用完');
    expect(transcript).not.toContain('Что вы хотите сделать?');
    expect(transcript).not.toContain('Недельный лимит кредитов исчерпан');
    expect(transcript).not.toContain('Вас @упомянули в комментарии');
    expect(transcript).not.toContain('週額度已用完');
  });

  // 【補足】翻訳カタログ（簡体字・繁体字・ロシア語）はパッケージには含まれるが、起動時の静的 import グラフ
  // （readStaticJavascript で辿れる範囲）には入っておらず、必要時に遅延読み込みされることを検証。
  it('loads translated catalogs outside the interactive entry static import graph', () => {
    const interactive = readPackageJavascript();
    const startup = readStaticJavascript(DIST_PATH);
    for (const copy of [
      '周额度已用完',
      '週額度已用完',
      'Недельный лимит кредитов исчерпан',
    ]) {
      expect(interactive).toContain(copy);
      expect(startup).not.toContain(copy);
    }
  });

  // 【補足】逆方向の確認: transcript に必要なもの（Markdown 描画、WebShellTranscript）は含まれていること。
  // 除外の検証ばかりだと「空のバンドル」でも通ってしまうため。
  it('still carries what a transcript actually renders', () => {
    const bundle = readTranscriptBundle();
    expect(bundle).toContain('react-markdown');
    expect(bundle).toContain('WebShellTranscript');
  });

  it('injects its stylesheet under its own entry key', () => {
    // Separate rollup runs produce different stylesheets per entry, so the
    // injection guard is keyed per entry — a shared key would let whichever
    // entry loaded first suppress the other's rules.
    // ロールアップ（rollup）の実行が別々なのでエントリごとにスタイルシートが異なる。そのため注入の重複防止ガードは
    // エントリごとのキーで管理する。共有キーにすると、先に読み込まれたエントリが他方のルールの注入を抑止してしまう。
    expect(readBundle()).toContain('data-qwen-web-shell-entry="index"');
    expect(readTranscriptBundle()).toContain(
      'data-qwen-web-shell-entry="transcript"',
    );
    // Both keep the shared marker that shadow-root style adoption reads.
    // 両方とも、shadow root へのスタイル適用処理が読む共通マーカーを保持している。
    expect(readTranscriptBundle()).toContain(
      's.dataset.qwenWebShell="component"',
    );
  });

  // 【補足】KaTeX の枠線色の上書き（currentColor）が Tailwind の preflight（リセット CSS）より後ろにあり、
  // リセットに打ち消されないことを両エントリで検証。
  it('keeps KaTeX border overrides after Tailwind preflight', () => {
    for (const bundle of [readBundle(), readTranscriptBundle()]) {
      const rules: Rule[] = [];
      postcss
        .parse(readInjectedCss(bundle))
        .walkRules((rule) => rules.push(rule));
      const preflightIndex = rules.findIndex(
        (rule) =>
          hasWebShellScope(enclosingScope(rule)) &&
          rule.selector.includes(':scope') &&
          rule.selector.includes('::backdrop') &&
          rule.nodes.some(
            (node) =>
              node.type === 'decl' &&
              node.prop === 'border-color' &&
              node.value === 'var(--border)',
          ),
      );
      const katexIndex = rules.findIndex(
        (rule) =>
          rule.selector.includes('.katex *') &&
          rule.nodes.some(
            (node) =>
              node.type === 'decl' &&
              node.prop === 'border-color' &&
              node.value === 'currentColor',
          ),
      );

      expect(preflightIndex).toBeGreaterThanOrEqual(0);
      expect(rules[preflightIndex]?.selectors).toContain(':scope ::backdrop');
      expect(katexIndex).toBeGreaterThan(preflightIndex);
    }
  });

  // 【補足】CI の「daemon なし」バンドル検査が目印にしている 8 つの文字列が、ビルド後のパッケージに残っていることを検証。
  // minify や名前変更で目印が消えると CI の検査が意味を失うため。
  it('keeps all eight CI zero-daemon bundle-gate markers alive in the built daemon package', () => {
    const daemonBundle = readPackageJavascript();
    for (const marker of [
      'DaemonSessionProvider',
      'DaemonWorkspaceProvider',
      'useDaemonWorkspace must be used within',
      'The daemon is unavailable. Automatic refresh is paused.',
      '__qwenWebShellDaemonWorkspaceProviderCopies',
      'DaemonUnavailableError',
      'web-shell:mcp-status:v1:',
      'web-shell:tasks-status:v1:',
    ]) {
      expect(daemonBundle).toContain(marker);
    }
  });
});
