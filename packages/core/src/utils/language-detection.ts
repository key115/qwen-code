/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ファイルパス（拡張子やファイル名）からプログラミング言語名を推定する。
// - 主な呼び出し元: packages/core/src/tools/edit.ts、packages/core/src/tools/write-file.ts
//   （編集・書き込みしたファイルの言語をテレメトリに記録する）、packages/core/src/telemetry/telemetry-utils.ts。
import * as path from 'node:path';

// 【補足】小文字の拡張子（またはドットファイル名）→ 言語名の対応表。`{ [key: string]: string }` は
// インデックスシグネチャ（Java の Map<String, String> に相当するオブジェクト型）。
const extensionToLanguageMap: { [key: string]: string } = {
  '.ts': 'TypeScript',
  '.js': 'JavaScript',
  '.mjs': 'JavaScript',
  '.cjs': 'JavaScript',
  '.jsx': 'JavaScript',
  '.tsx': 'TypeScript',
  '.py': 'Python',
  '.java': 'Java',
  '.go': 'Go',
  '.rb': 'Ruby',
  '.php': 'PHP',
  '.phtml': 'PHP',
  '.cs': 'C#',
  '.cpp': 'C++',
  '.cxx': 'C++',
  '.cc': 'C++',
  '.c': 'C',
  '.h': 'C/C++',
  '.hpp': 'C++',
  '.swift': 'Swift',
  '.kt': 'Kotlin',
  '.rs': 'Rust',
  '.m': 'Objective-C',
  '.mm': 'Objective-C',
  '.pl': 'Perl',
  '.pm': 'Perl',
  '.lua': 'Lua',
  '.r': 'R',
  '.scala': 'Scala',
  '.sc': 'Scala',
  '.sh': 'Shell',
  '.ps1': 'PowerShell',
  '.bat': 'Batch',
  '.cmd': 'Batch',
  '.sql': 'SQL',
  '.html': 'HTML',
  '.htm': 'HTML',
  '.css': 'CSS',
  '.less': 'Less',
  '.sass': 'Sass',
  '.scss': 'Sass',
  '.json': 'JSON',
  '.xml': 'XML',
  '.yaml': 'YAML',
  '.yml': 'YAML',
  '.md': 'Markdown',
  '.markdown': 'Markdown',
  '.dockerfile': 'Dockerfile',
  '.vim': 'Vim script',
  '.vb': 'Visual Basic',
  '.fs': 'F#',
  '.clj': 'Clojure',
  '.cljs': 'Clojure',
  '.dart': 'Dart',
  '.ex': 'Elixir',
  '.erl': 'Erlang',
  '.hs': 'Haskell',
  '.lisp': 'Lisp',
  '.rkt': 'Racket',
  '.groovy': 'Groovy',
  '.jl': 'Julia',
  '.tex': 'LaTeX',
  '.ino': 'Arduino',
  '.asm': 'Assembly',
  '.s': 'Assembly',
  '.toml': 'TOML',
  '.vue': 'Vue',
  '.svelte': 'Svelte',
  '.gohtml': 'Go Template',
  '.hbs': 'Handlebars',
  '.ejs': 'EJS',
  '.erb': 'ERB',
  '.jsp': 'JSP',
  '.dockerignore': 'Docker',
  '.gitignore': 'Git',
  '.npmignore': 'npm',
  '.editorconfig': 'EditorConfig',
  '.prettierrc': 'Prettier',
  '.eslintrc': 'ESLint',
  '.babelrc': 'Babel',
  '.tsconfig': 'TypeScript',
  '.flow': 'Flow',
  '.graphql': 'GraphQL',
  '.proto': 'Protocol Buffers',
};

// 【補足】ファイルパスから言語名を返す。対応表に無ければ undefined。
// 例: "src/a.TS" → 'TypeScript'、".gitignore" → 'Git'、"Dockerfile" → 'Dockerfile'。
export function getLanguageFromFilePath(filePath: string): string | undefined {
  const extension = path.extname(filePath).toLowerCase();
  if (extension) {
    return extensionToLanguageMap[extension];
  }
  // No extension: the basename is either a dotfile (`.gitignore`, keyed
  // verbatim in the map) or an extensionless name (`Dockerfile`, keyed as
  // `.dockerfile`). `path.extname` returns '' for both, so try the basename
  // as-is first, then with a leading dot. Without the as-is lookup, dotfiles
  // would be probed as `..gitignore` and never match.
  //
  // 日本語
  // 拡張子が無い場合: ベース名はドットファイル（`.gitignore`。対応表にそのままのキーで入っている）か、
  // 拡張子の無い名前（`Dockerfile`。`.dockerfile` というキーで入っている）のどちらか。どちらも
  // `path.extname` は '' を返すので、まずベース名そのままで引き、次に先頭にドットを付けて引く。
  // そのままでの検索が無いと、ドットファイルは `..gitignore` として調べられ、決して一致しない。
  const filename = path.basename(filePath).toLowerCase();
  return (
    extensionToLanguageMap[filename] ?? extensionToLanguageMap[`.${filename}`]
  );
}
