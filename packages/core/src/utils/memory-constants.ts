/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「メモリ」（エージェントに毎回渡すコンテキストファイル QWEN.md / AGENTS.md 等）の
// ファイル名定数と、現在設定されているファイル名を保持するプロセス全体の状態を管理する。
// 設定 `context.fileName` からの上書きは setMemoryFilename() 経由で行われ（packages/cli/src/config/config.ts 等）、
// 読み込み側は getAllMemoryFilenames() で探索対象のファイル名一覧を得る
// （packages/core/src/memory/memoryDiscovery.ts、utils/ignorePatterns.ts など）。

// 【補足】既定のコンテキストファイル名（プロジェクト共有の指示書）。
export const DEFAULT_CONTEXT_FILENAME = 'QWEN.md';
export const AGENT_CONTEXT_FILENAME = 'AGENTS.md';
/**
 * Per-developer, project-scoped context file. Anchored at
 * `<projectRoot>/.qwen/QWEN.local.md`. Intended to be gitignored so each
 * developer can keep personal instructions (local cluster IDs, account
 * names, paths) without polluting the shared project `QWEN.md` or the
 * global `~/.qwen/QWEN.md`.
 *
 * Unlike `DEFAULT_CONTEXT_FILENAME` / `AGENT_CONTEXT_FILENAME`, this name is
 * NOT part of the hierarchical upward-search list — it is loaded from a
 * single fixed slot, after all other project-level context files, so it can
 * supplement or override shared instructions.
 *
 * Project root is the nearest ancestor containing a `.git` directory OR a
 * `.git` file (the latter marks git worktrees and submodules). If no
 * project root can be found, the slot is skipped — the loader does NOT
 * fall back to cwd, because that would turn a "single fixed slot" into a
 * per-cwd file and (when cwd is the home directory) would collide with
 * the global Qwen dir at `~/.qwen/`.
 *
 * 日本語
 * 開発者個人ごと・プロジェクト単位のコンテキストファイル。配置場所は
 * `<projectRoot>/.qwen/QWEN.local.md` に固定。gitignore される想定で、各開発者が
 * 個人用の指示（ローカルのクラスタ ID、アカウント名、パス等）を、共有のプロジェクト `QWEN.md` や
 * グローバルの `~/.qwen/QWEN.md` を汚さずに保持できる。
 *
 * `DEFAULT_CONTEXT_FILENAME` / `AGENT_CONTEXT_FILENAME` と異なり、この名前は
 * 階層的な上方向探索のリストには含まれない。単一の固定スロットから、他のすべての
 * プロジェクトレベルのコンテキストファイルの後に読み込まれるため、共有の指示を補足・上書きできる。
 *
 * プロジェクトルートは、`.git` ディレクトリまたは `.git` ファイル（後者は git worktree や
 * サブモジュールの印）を含む最も近い祖先ディレクトリ。プロジェクトルートが見つからなければ
 * このスロットはスキップされる。ローダーは cwd にフォールバックしない。そうすると
 * 「単一の固定スロット」が cwd ごとのファイルになってしまい、（cwd がホームディレクトリの場合）
 * グローバルの Qwen ディレクトリ `~/.qwen/` と衝突するため。
 */
export const LOCAL_CONTEXT_FILENAME = 'QWEN.local.md';
// 【補足】メモリ追記時にファイル内に作る見出し。packages/core/src/memory/writeContextFile.ts が
// この見出しの節の中に新しいエントリを追記する。
export const MEMORY_SECTION_HEADER = '## Qwen Added Memories';

// This variable will hold the currently configured filename for context files.
// It defaults to include both QWEN.md and AGENTS.md but can be overridden by setMemoryFilename.
// QWEN.md is first to maintain backward compatibility (used by /init command tool).
// 日本語
// この変数は現在設定されているコンテキストファイル名を保持する。
// 既定では QWEN.md と AGENTS.md の両方を含むが、setMemoryFilename で上書きできる。
// 後方互換のため QWEN.md を先頭にしている（/init コマンドが使う）。
// 【補足】`string | string[]` のユニオン型。単一名と複数名の両方を許容する。
// モジュールスコープの変数なので、プロセス内で共有されるグローバル状態として振る舞う。
let currentMemoryFilename: string | string[] = [
  DEFAULT_CONTEXT_FILENAME,
  AGENT_CONTEXT_FILENAME,
];

// 【補足】コンテキストファイル名を設定する。空配列・空文字は無視して現状維持にする（不正値で上書きしないため）。
export function setMemoryFilename(newFilename: string | string[]): void {
  if (Array.isArray(newFilename)) {
    if (newFilename.length > 0) {
      currentMemoryFilename = newFilename.map((name) => name.trim());
    }
  } else if (newFilename && newFilename.trim() !== '') {
    currentMemoryFilename = newFilename.trim();
  }
}

// 【補足】「書き込み先」となる代表のファイル名を 1 つ返す（配列なら最初の有効な要素）。
// /init などがどのファイルを作るか決めるのに使う。
export function getCurrentMemoryFilename(): string {
  if (Array.isArray(currentMemoryFilename)) {
    //   (qwen-latest critical, addresses divergence
    // with daemon's `extractContextFilename`): skip empty / whitespace
    // entries so callers that pass `[' ', 'AGENTS.md']` get
    // `'AGENTS.md'` instead of `''`. Without this filter the daemon's
    // `extractContextFilename` (which DOES skip empty) and this
    // process-global picker disagreed on the same input — daemon
    // parent would write `AGENTS.md` while the ACP child would read
    // `''`, leaving the init'd file orphaned.
    // （qwen-latest の重大指摘への対応。daemon の `extractContextFilename` との食い違いを解消）:
    // 空文字・空白だけの要素はスキップし、`[' ', 'AGENTS.md']` を渡された場合に
    // `''` ではなく `'AGENTS.md'` を返す。このフィルタが無いと、daemon の `extractContextFilename`
    // （こちらは空要素をスキップする）と、このプロセス全体の選択関数とで同じ入力に対する結果が食い違い、
    // daemon の親プロセスは `AGENTS.md` に書き込むのに ACP の子プロセスは `''` を読むことになり、
    // /init で作ったファイルが参照されない状態になっていた。
    for (const entry of currentMemoryFilename) {
      if (typeof entry === 'string' && entry.trim() !== '') {
        return entry.trim();
      }
    }
    // All entries empty/whitespace — fall back to the default rather
    // than return `undefined` (callers expect a non-empty string).
    // 全要素が空・空白のみ。`undefined` を返す代わりに既定名にフォールバックする
    // （呼び出し側は空でない文字列を期待している）。
    return DEFAULT_CONTEXT_FILENAME;
  }
  return currentMemoryFilename;
}

// 【補足】探索対象となる全ファイル名を配列で返す（単一名でも配列に包む）。
// 【注意】配列の場合は内部配列をそのまま返すため、呼び出し側が変更すると内部状態も変わる。
export function getAllMemoryFilenames(): string[] {
  if (Array.isArray(currentMemoryFilename)) {
    return currentMemoryFilename;
  }
  return [currentMemoryFilename];
}

// 【補足】以下 3 つは Gemini CLI 由来の旧名。外部互換のための別名で、中身は同じ関数を指す。
/** @deprecated Use `setMemoryFilename`; retained until a future major release. （`setMemoryFilename` を使うこと。将来のメジャーリリースまで残す） */
export const setGeminiMdFilename = setMemoryFilename;

/** @deprecated Use `getCurrentMemoryFilename`; retained until a future major release. （`getCurrentMemoryFilename` を使うこと。将来のメジャーリリースまで残す） */
export const getCurrentGeminiMdFilename = getCurrentMemoryFilename;

/** @deprecated Use `getAllMemoryFilenames`; retained until a future major release. （`getAllMemoryFilenames` を使うこと。将来のメジャーリリースまで残す） */
export const getAllGeminiMdFilenames = getAllMemoryFilenames;
