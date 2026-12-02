import { expect, it } from 'vitest';
import { createHighlighter } from './pierre-highlighter';
import { bundledLanguages, bundledThemes } from './pierre-resources';
import { getPreviewLanguage } from './PierreFilePreview';
import { getSharedHighlighter } from '@pierre/diffs';

// 【補足】このファイルの役割: pierre-resources.ts（構文ハイライト用の言語・テーマ許可リスト）と
// pierre-highlighter.ts、PierreFilePreview.tsx の getPreviewLanguage()（ファイル名→言語名の判定）のテスト。
// @pierre/diffs（差分/ファイル表示ライブラリ）は内部で shiki（構文ハイライター）を使うが、
// pierre-build.ts の Vite プラグイン pierreResources() が shiki の import をこのリポジトリの
// 厳選リソースへ差し替える（vitest.config.ts でも同じプラグインを使う）。その差し替えが
// テスト環境でも効いていて、厳選した言語・テーマだけで正しくハイライトできることを確認する。

// 【補足】テーマが github-dark / github-light の 2 つだけで、言語数が 33 であることを固定する
// （意図せず言語を増減してバンドルサイズや対応範囲が変わったら検知するため）。

it('pins both preview themes and the supported language count', () => {
  expect(Object.keys(bundledThemes).sort()).toEqual([
    'github-dark',
    'github-light',
  ]);
  expect(Object.keys(bundledLanguages)).toHaveLength(33);
});

// 【補足】@pierre/diffs の getSharedHighlighter() が、差し替え後の厳選リソースを実際に使うことを検証する。
// テーマは読み込まれ、許可リストに無い言語（haskell）は「見つからない」エラーで reject される。
it('uses the curated resources in the real Pierre test graph', async () => {
  const highlighter = await getSharedHighlighter({
    themes: ['github-dark', 'github-light'],
    langs: ['typescript'],
  });
  expect(highlighter.getLoadedThemes()).toEqual(
    expect.arrayContaining(['github-dark', 'github-light']),
  );
  await expect(
    getSharedHighlighter({ themes: ['github-dark'], langs: ['haskell'] }),
  ).rejects.toThrow('not found in bundled or custom languages');
});

// 【補足】拡張子・ファイル名から言語を判定する getPreviewLanguage() の検証。大文字拡張子（.MD/.YML）や
// 別名（.yml→yaml、.sh→zsh）が正しく解決され、未対応の言語や 'toString' のような
// Object のプロトタイプ名と衝突する名前は 'text'（ハイライトなしのプレーン表示）になることを確認する。
it('keeps common aliases highlighted and unsupported names readable as text', () => {
  for (const [path, language] of Object.entries({
    'app.ts': 'typescript',
    'component.tsx': 'tsx',
    'data.json': 'json',
    'README.md': 'markdown',
    'README.MD': 'markdown',
    'config.yml': 'yaml',
    'config.YML': 'yaml',
    'build.kts': 'kotlin',
    // Whole-name detector keys are case-sensitive and must survive the
    // extension-only fold: Gemfile is ruby, gemfile is not.
    // ファイル名全体で判定するキーは大文字小文字を区別し、拡張子だけに適用する小文字化の影響を
    // 受けてはならない: Gemfile は ruby だが、gemfile はそうではない。
    Gemfile: 'ruby',
    gemfile: 'text',
    'run.sh': 'zsh',
    Dockerfile: 'dockerfile',
    'proof.lean': 'text',
    'unknown.extension': 'text',
    toString: 'text',
  }))
    expect(getPreviewLanguage(path)).toBe(language);
  const supported = getPreviewLanguage('app.ts');
  if (supported !== 'text')
    expect(typeof bundledLanguages[supported]).toBe('function');
});

// 【補足】許可リストのすべての言語文法を、両テーマで JavaScript 正規表現エンジン版のハイライターに
// 読み込ませ、トークン化しても元のテキストが失われず、全トークンに色が付くことを確認する。
// 文法ファイルの読み込みが重いので、第 3 引数でタイムアウトを 30 秒に延ばしている。
it('loads every selected grammar and both themes with the JavaScript engine', async () => {
  const highlighter = await createHighlighter({
    themes: Object.keys(bundledThemes),
    langs: [],
  });
  try {
    for (const [name, load] of Object.entries(bundledLanguages)) {
      await highlighter.loadLanguage(await load());
      for (const theme of Object.keys(bundledThemes)) {
        const { tokens } = highlighter.codeToTokens('const answer = 42;', {
          lang: name,
          theme,
        });
        expect(
          tokens
            .flat()
            .map((token) => token.content)
            .join(''),
        ).toBe('const answer = 42;');
        expect(tokens.flat().every((token) => token.color)).toBe(true);
      }
    }
    expect(
      highlighter
        .codeToTokens('def unsupported := 42', {
          lang: 'text',
          theme: 'github-dark',
        })
        .tokens.flat()
        .map((token) => token.content)
        .join(''),
    ).toBe('def unsupported := 42');
    // Pins the theme name -> module mapping: shiki assigns the theme fg to
    // every token when a theme has no rules, so every(color) cannot tell a
    // real theme from an empty or swapped one.
    // テーマ名 → モジュールの対応を固定する: shiki はルールを持たないテーマでは全トークンにテーマの
    // 前景色を割り当てるため、every(color) だけでは本物のテーマと、空のテーマや取り違えたテーマを区別できない。
    // 【補足】そこで github-dark の実際の配色（キーワード・識別子・数値の 3 色）と一致するかを見ている。
    const { tokens } = highlighter.codeToTokens('const answer = 42;', {
      lang: 'typescript',
      theme: 'github-dark',
    });
    expect([...new Set(tokens.flat().map((token) => token.color))]).toEqual([
      '#F97583',
      '#E1E4E8',
      '#79B8FF',
    ]);
  } finally {
    highlighter.dispose();
  }
}, 30_000);
