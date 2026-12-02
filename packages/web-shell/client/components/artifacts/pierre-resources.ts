// Explicit imports keep unused Shiki grammars and themes out of both builds.
// 明示的に import を列挙することで、使わない Shiki の文法定義（grammar）やテーマを両方のビルドから除外する。
// 【補足】このファイルの役割: 差分/ソース表示で構文ハイライトする言語とテーマの許可リスト。
// pierre-highlighter.ts（createHighlighter）と pierre-themes.ts（shikiThemes）から使われる。
// 各値は `() => import(...)` の動的 import 関数で、実際にその言語が必要になった時に初めて読み込まれる
// （バンドラーは別チャンクに分割する）。ここに無い言語はハイライトされない。
// 「両方のビルド」は【推測】Web Shell 本体のアプリビルドとライブラリ（vite.lib.config.ts）ビルドを指す。
// zsh は shellscript の文法を流用している。
/** @internal */
export const bundledLanguages = {
  c: () => import('shiki-files/langs/c.mjs'),
  cpp: () => import('shiki-files/langs/cpp.mjs'),
  csharp: () => import('shiki-files/langs/csharp.mjs'),
  css: () => import('shiki-files/langs/css.mjs'),
  diff: () => import('shiki-files/langs/diff.mjs'),
  dockerfile: () => import('shiki-files/langs/dockerfile.mjs'),
  go: () => import('shiki-files/langs/go.mjs'),
  html: () => import('shiki-files/langs/html.mjs'),
  ini: () => import('shiki-files/langs/ini.mjs'),
  java: () => import('shiki-files/langs/java.mjs'),
  javascript: () => import('shiki-files/langs/javascript.mjs'),
  json: () => import('shiki-files/langs/json.mjs'),
  jsonc: () => import('shiki-files/langs/jsonc.mjs'),
  jsx: () => import('shiki-files/langs/jsx.mjs'),
  kotlin: () => import('shiki-files/langs/kotlin.mjs'),
  lua: () => import('shiki-files/langs/lua.mjs'),
  makefile: () => import('shiki-files/langs/makefile.mjs'),
  markdown: () => import('shiki-files/langs/markdown.mjs'),
  'objective-cpp': () => import('shiki-files/langs/objective-cpp.mjs'),
  php: () => import('shiki-files/langs/php.mjs'),
  python: () => import('shiki-files/langs/python.mjs'),
  ruby: () => import('shiki-files/langs/ruby.mjs'),
  rust: () => import('shiki-files/langs/rust.mjs'),
  shellscript: () => import('shiki-files/langs/shellscript.mjs'),
  sql: () => import('shiki-files/langs/sql.mjs'),
  swift: () => import('shiki-files/langs/swift.mjs'),
  toml: () => import('shiki-files/langs/toml.mjs'),
  tsx: () => import('shiki-files/langs/tsx.mjs'),
  typescript: () => import('shiki-files/langs/typescript.mjs'),
  vue: () => import('shiki-files/langs/vue.mjs'),
  xml: () => import('shiki-files/langs/xml.mjs'),
  yaml: () => import('shiki-files/langs/yaml.mjs'),
  // 【補足】zsh 専用の文法定義は同梱せず、shellscript（bash 等）の文法で代用する。
  zsh: () => import('shiki-files/langs/shellscript.mjs'),
};

// （内部用）同梱するテーマ。ライト/ダークの GitHub テーマ 2 つだけに絞っている。
/** @internal */
export const bundledThemes = {
  'github-light': () => import('shiki-files/themes/github-light.mjs'),
  'github-dark': () => import('shiki-files/themes/github-dark.mjs'),
};
