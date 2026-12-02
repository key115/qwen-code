/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Node.js（V8 エンジン）のヒープ上限フラグ `--max-old-space-size` を
// オプション文字列から読み取り・除去・引き上げする関数と、テスト実行がメモリ不足で落ちたかを判定する関数。
// - 呼び出し元: packages/cli/src/commands/review/build-test.ts（buildRunEnv() で raiseHeap / raiseNpmHeap を使い
//   NODE_OPTIONS と npm_config_node_options のヒープを引き上げ、コマンド実行後に heapBannerIn で heapExhausted を判定）、
//   lib/sandboxed-exec.ts（raiseNpmHeap で npm_config_node_options を作る）、
//   lib/workspaces.ts（heapFlagMb）、lib/npm-toolchain.ts（ranOutOfHeap / killedFromOutside で失敗理由を 'heap' / 'killed' に分類）
// 用途: build-test 段階のテスト/ビルドの失敗が「差分の欠陥」か「メモリ不足というインフラ要因」かを
// 区別し、レビュー用メモの文言を変える（npm-toolchain.ts の memoryDeath / failureSentences）。
// また sandboxed-exec.ts ではテスト実行時のヒープ上限を引き上げる。

/** V8's heap-limit flag, in the spellings V8 accepts. */
// V8 が受け付ける各表記のヒープ上限フラグ。
export const MAX_OLD_SPACE_FLAG = '--max[-_]old[-_]space[-_]size';

/**
 * The flag as one token of an options string, with its value: `=6144`, or
 * the next word.
 */
// オプション文字列の中から、フラグとその値をひとまとまりとして見つける。
// 値は「=6144」のような指定か、次の単語に入る。
const HEAP_TOKEN_RE = new RegExp(
  `(?:^|\\s)${MAX_OLD_SPACE_FLAG}(?:=(\\d*)|\\s+(\\d+))?(?=\\s|$)`,
  'g',
);

/**
 * The heap (MB) an options string sets, or undefined when it sets none. With
 * several, the last: it is the one V8 applies.
 */
// オプション文字列で指定されたヒープ容量（MB）。
// 指定がなければ undefined。
// 複数あるときは、V8 が採用する最後の指定を返す。
export function heapFlagMb(options: string): number | undefined {
  // 【補足】matchAll は g フラグ付き正規表現の全一致を順に返すイテレーター。
  // m[1] は `=6144` 形式の値、m[2] は空白区切り形式の値（どちらか一方だけが入る）。
  let mb: number | undefined;
  for (const m of options.matchAll(HEAP_TOKEN_RE)) {
    const value = m[1] || m[2];
    if (value) mb = Number(value);
  }
  return mb;
}

/** An options string with every heap flag (and its value) taken out. */
// ヒープのフラグとその値をすべて取り除いたオプション文字列。
export function withoutHeapFlag(options: string): string {
  return options.replace(HEAP_TOKEN_RE, '').trim();
}

/**
 * `options` with its heap raised to `mb` — every other option kept as written
 * — or undefined when it already sets at least that much.
 */
// options の他のオプションは表記をそのまま保ち、ヒープを mb まで増やす。
// すでにそれ以上が指定されていれば undefined。
export function raiseHeap(options: string, mb: number): string | undefined {
  if ((heapFlagMb(options) ?? 0) >= mb) return undefined;
  return `${withoutHeapFlag(options)} --max-old-space-size=${mb}`.trim();
}

/** npm's `${VAR}`, with the backslashes that escape it (`@npmcli/config`). */
// npm の ${VAR} と、それをエスケープするバックスラッシュ（@npmcli/config）。
const NPM_ENV_REF_RE = /(?<!\\)(\\*)\$\{([^${}]+)\}/g;

/**
 * `raiseHeap` for npm's own `node-options`, as the value to hand back through
 * `npm_config_node_options`. npm expands a `${VAR}` in what it reads there,
 * and `options` is already expanded (`npmNodeOptions`), so each one is
 * escaped the way npm unescapes it: the script gets the value as npm
 * computed it, not a second expansion of it.
 */
// npm 自身の node-options に raiseHeap を適用し、npm_config_node_options で戻す値を作る。
// npm はここから読んだ ${VAR} を展開する一方、options は npmNodeOptions ですでに展開済みである。
// npm がエスケープを外す規則に合わせて個々の表記をエスケープし、スクリプトには二重展開せず、npm が算出した値を渡す。
export function raiseNpmHeap(options: string, mb: number): string | undefined {
  // 【補足】`?.` はオプショナルチェーン: raiseHeap が undefined（引き上げ不要）なら replace を呼ばず undefined を返す。
  // 置換関数は `${X}` の直前のバックスラッシュ列を 2 倍にし、さらに `${` の直前へ `\` を 1 つ付けて npm の展開を抑止する
  // （例: `${HOME}` → `\${HOME}`、`\${HOME}` → `\\\${HOME}`）。
  return raiseHeap(options, mb)?.replace(
    NPM_ENV_REF_RE,
    (_, esc: string, name: string) => `${esc}${esc}\\\${${name}}`,
  );
}

/**
 * The line V8 prints when a Node process dies of heap exhaustion — `FATAL
 * ERROR: Reached heap limit Allocation failed - JavaScript heap out of
 * memory` and its variants. Anchored at the start of a line, where V8 prints
 * it: a test runner that echoes the text — an assertion diff (`+ FATAL …`),
 * `expected '…FATAL ERROR…'`, a code frame (`  12|   'FATAL ERROR…`) — puts
 * something before it, and is not taken for a process that died of it.
 * Measured on vitest 3: a worker that dies of heap exits the run with status
 * 1 and the banner at a line start, so the exit status cannot tell the two
 * apart.
 */
// Node プロセスがヒープ枯渇で終了するとき V8 が出力する「FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory」などの行を識別する。
// V8 が出力する行頭に限定すれば、テストランナーのアサーション差分、期待値、ソース抜粋に同じ文言が現れても、先頭に別の文字が付くため、プロセスの異常終了と取り違えずに済む。
// Vitest 3 ではワーカーのヒープが枯渇すると行頭にこのメッセージが出て実行全体はステータス 1 で終わるため、終了ステータスだけでは区別できない。
const HEAP_BANNER_RE = /^FATAL ERROR: [^\n]*JavaScript heap out of memory/m;

/** Whether a command's raw output carries V8's heap-exhaustion banner. */
// コマンドの生の出力に、V8 がヒープ枯渇時に出すメッセージが含まれるか。
export function heapBannerIn(raw: string): boolean {
  return HEAP_BANNER_RE.test(raw);
}

/**
 * Whether a failed command died of heap exhaustion. Read from
 * `heapExhausted`, which `run()` measures off the UNTRIMMED output — the
 * trimmed `output` can lose the banner to its middle cut when more than its
 * kept tail follows it. Absent means no measurement (an injected result), and
 * the trimmed output is read instead.
 */
// コマンドの失敗がヒープ枯渇によるものかを調べる。
// run() が省略前の出力から判定した heapExhausted を使う。
// メッセージの後に大量の出力が続くと、末尾だけを残す際に中央と一緒にメッセージも消えるためである。
// この値がない場合は未測定（外部から渡された結果）なので、省略後の出力を調べる。
export function ranOutOfHeap(r: {
  exitCode: number | null;
  output: string;
  heapExhausted?: boolean;
}): boolean {
  return r.exitCode !== 0 && (r.heapExhausted ?? heapBannerIn(r.output));
}

/**
 * Whether a command was SIGKILLed by something other than its deadline:
 * exit 137 (128 + 9, which npm passes through from the script it ran), or
 * killed by SIGKILL itself when the shell around it was the process killed.
 * Most often the kernel's OOM killer or a container's memory cap — the death
 * that prints no heap banner.
 *
 * Not a bare null status: that is also a command that could not start
 * (`spawnError` ENOENT/EACCES), a crash (SIGSEGV), and the boxed spawn's own
 * SIGKILL when the output overran its buffer (`spawnError` ENOBUFS).
 */
// コマンドが期限切れ以外の理由で SIGKILL されたかを調べる。
// 終了値 137（128 + 9。npm は実行したスクリプトの終了値をそのまま返す）、
// またはコマンドを包むシェル自体が SIGKILL で終了させられた場合が該当する。
// 多くはカーネルの OOM キラーやコンテナのメモリ上限によるもので、ヒープ枯渇のメッセージは出ない。
// ステータスが null というだけでは足りない。
// 起動失敗（spawnError が ENOENT/EACCES）、クラッシュ（SIGSEGV）、出力がバッファを超えて起動処理自身が送った SIGKILL（spawnError が ENOBUFS）も null になる。
export function killedFromOutside(r: {
  exitCode: number | null;
  timedOut: boolean;
  signal?: string;
  spawnError?: string;
}): boolean {
  return (
    !r.timedOut &&
    r.spawnError === undefined &&
    (r.exitCode === 137 || (r.exitCode === null && r.signal === 'SIGKILL'))
  );
}
