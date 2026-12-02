/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Strip a leading `export const meta = { ... }` declaration from a workflow
 * script. Required because Node's vm script mode rejects ES module syntax.
 *
 * P1 does not use meta semantically; it is removed so that Claude-Code-trained
 * models whose first line is `export const meta = {...}` do not produce a
 * SyntaxError at sandbox parse time.
 *
 * Recognises `//` / `/* *\/` comments and regex literals in addition to
 * string literals (single, double, template). Throws on unbalanced braces
 * instead of returning a truncated string — silently deleting the script
 * body produced the worst-case failure mode (workflow runs, returns
 * undefined, no diagnostic).
 *
 * Template-literal `${...}` substitutions that contain `{` or `}` are not
 * supported — model-authored `meta` should avoid them.
 *
 * 日本語
 * ワークフロースクリプト先頭の `export const `meta` = `{` ... }` 宣言を除去します。Node の VM のスクリプトモードは ES モジュール構文を受け付けないためです。
 * P1 は `meta` の内容を使いません。先頭に `export const `meta` = `{`...}` を書くよう学習したモデルがサンドボックスで構文解析時の SyntaxError を起こさないように除去します。
 * 一重引用符、二重引用符、テンプレートの各文字列リテラルに加え、行コメント、ブロックコメント、正規表現リテラルを認識します。波括弧が対応しない場合は例外を送出します。途中で切れた文字列を返すと本文全体が通知なく消え、ワークフローが診断もなく undefined を返す場合があるためです。
 * 波括弧を含むテンプレートリテラルの置換式には対応していないので、モデルが書く `meta` では避けます。
 */
export function stripExportMeta(source: string): string {
  const bounds = findMetaBlockBounds(source);
  if (!bounds) return source;
  return source.slice(0, bounds.exportIdx) + source.slice(bounds.afterMeta);
}

/**
 * Walk past leading whitespace and comments in `source` starting at
 * `from`, and return the resulting offset. Used by `findMetaBlockBounds`
 * to position the meta anchor.
 *
 * Why a walk, not a regex: a single-pass regex that skips leading
 * whitespace, line and block comments in one expression either lets the
 * inner quantifiers compete over trailing whitespace (K+1^N backtrack
 * paths on K-space × N-comment input — a ReDoS vector), or silently
 * extends a leading block comment past the comment terminator that lives
 * inside a template literal (the T33-class false match). A walk consumes
 * characters only from where it stands, so neither hazard is reachable.
 *
 * 日本語
 * `source` の `from` から先頭の空白とコメントを順に読み飛ばし、その直後のオフセットを返します。`findMetaBlockBounds` はこの値を meta 宣言の照合開始位置に使います。
 * 正規表現で一度に照合する代わりに、現在位置から順に読み進めて一貫した処理量とコメント範囲の正しい認識を保ちます。
 */
const LINE_TERMINATORS = new Set(['\n', '\r', '\u2028', '\u2029']);
const isLineTerminator = (ch: string) => LINE_TERMINATORS.has(ch);

function skipTrivia(source: string, from: number): number {
  let i = from;
  for (;;) {
    while (i < source.length && /\s/.test(source[i]!)) i++;
    if (source.startsWith('//', i)) {
      i += 2;
      while (i < source.length && !isLineTerminator(source[i]!)) i++;
      continue;
    }
    if (source.startsWith('/*', i)) {
      const end = source.indexOf('*/', i + 2);
      if (end === -1) return source.length; // unterminated — let the anchor check fail（終端が見つからない場合は、この後の先頭での照合が失敗するようにします。）
      i = end + 2;
      continue;
    }
    return i;
  }
}

function findMetaBlockBounds(source: string): {
  /** Start offset of the `export const meta` match. （`export const meta` に一致した部分の開始オフセットです。） */
  exportIdx: number;
  /** Offset of the `{` opening the meta object literal. （meta オブジェクトリテラルを開く `{` のオフセットです。） */
  startBrace: number;
  /** Offset of the matching `}` closing the literal (inclusive). （対応する閉じ波括弧 `}` のオフセットです。この位置をリテラルに含みます。） */
  endBraceIncl: number;
  /** Offset past meta + any trailing whitespace + optional `;`. （meta と後続の空白、および省略可能なセミコロンの直後を指すオフセットです。） */
  afterMeta: number;
} | null {
  // T33 (PR #4732 R4): the meta declaration must be the first
  // non-trivia token of the script. Walk past leading whitespace and
  // comments rather than regex-matching the whole shape — see `skipTrivia`
  // for the rationale. Once we are at the first non-trivia character,
  // the anchor matches `export const meta = {` with whitespace tolerance
  // (any number of spaces/tabs/newlines between the tokens), so:
  //  - A `{` inside a leading comment cannot be confused with the meta
  //    `{` (the brace-walker starts at the `=` after `meta`, not at index 0,
  //    so it never scans characters before `exportIdx`).
  //  - A template literal inside a leading block comment cannot
  //    contribute to a false match: the walk consumes the comment
  //    wholesale, including any `export const meta = {...}` it
  //    contains, then continues.
  //
  // 日本語
  // T33（PR #4732 R4）。meta 宣言は、空白やコメントを除いたスクリプトの最初のトークンでなければなりません。
  // 先頭の空白とコメントを順に読み飛ばします。構造全体を正規表現で照合しない理由は
  // `skipTrivia` の説明を参照してください。
  // 空白やコメント以外の最初の文字に達したら、
  // `export const meta = {` を照合します。トークン間の空白については
  // スペース、タブ、改行を任意の個数だけ許容するため、次のように扱えます。
  // 先頭コメントの中の `{` を、meta の開始波括弧と取り違えません。
  // 波括弧の走査はインデックス 0 ではなく `meta` の後の `=` から始まるため、
  // `exportIdx` より前の文字を調べることがありません。
  // 先頭のブロックコメント内にテンプレートリテラルがあっても誤って一致しません。
  // コメント内に export const meta = {...} が書かれていても、
  // コメント丸ごと読み飛ばしてから
  // 後続の照合を続けるためです。
  const exportIdx = skipTrivia(source, 0);
  // Match the meta anchor at the trivia offset. The walk already skipped
  // leading whitespace and comments, so this is anchored at a single
  // position and cannot extend through a `*/` inside a template
  // literal. Whitespace between `export`/`const`/`meta`/`=`/`{` is
  // tolerated to match the spellings Claude Code accepts.
  //
  // 日本語
  // 空白やコメントを読み飛ばした位置で meta 宣言の先頭を照合します。すでに先頭の
  // 空白とコメントの処理を終えているので、照合開始位置は 1 か所だけです。
  // テンプレートリテラル内のブロックコメント終端を越えて一致が広がることはありません。
  // `export`、`const`、`meta`、`=`、`{` の間の空白は、
  // Claude Code が受け付ける表記に合わせて許容します。
  const anchor = /^export\s+const\s+meta\s*=\s*\{/.exec(
    source.slice(exportIdx),
  );
  if (!anchor) return null;
  const startBrace = exportIdx + anchor[0].length - 1;
  let depth = 1;
  let i = startBrace + 1;
  while (i < source.length && depth > 0) {
    const ch = source[i];
    const next = source[i + 1];
    // Single-line comment: skip to end-of-line (all four ECMAScript
    // LineTerminators — T16 plus CR, LS, PS).
    //
    // 日本語
    // 行コメントは行末まで読み飛ばします。ECMAScript の行終端文字全 4 種、
    // すなわち T16 で扱ったものに加え CR、LS、PS に対応します。
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && !isLineTerminator(source[i]!)) i++;
      continue;
    }
    // Block comment: skip to closing `*/` (T16).
    //
    // 日本語
    // ブロックコメントは閉じる区切りまで読み飛ばします（T16）。
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/'))
        i++;
      i += 2;
      continue;
    }
    // Regex literal: skip to matching `/`. We accept the heuristic that a `/`
    // appearing as a value in `{` context is a regex literal, not division
    // — meta objects don't perform arithmetic on properties.
    //
    // 日本語
    // 正規表現リテラルは対応する終端の `/` まで読み飛ばします。
    // `{` の内側で、値が来る位置の / は除算ではなく正規表現の始まりとみなします。
    // meta オブジェクトはプロパティ値の算術演算を行わないためです。
    if (ch === '/' && isRegexContext(source, i)) {
      i++;
      let inClass = false;
      while (
        i < source.length &&
        (inClass || source[i] !== '/') &&
        !isLineTerminator(source[i]!)
      ) {
        if (source[i] === '\\') i += 2;
        else if (source[i] === '[') {
          inClass = true;
          i++;
        } else if (source[i] === ']') {
          inClass = false;
          i++;
        } else {
          i++;
        }
      }
      i++; // skip closing /（終端の / を読み飛ばします。）
      // Skip flags
      //
      // 日本語
      // フラグを読み飛ばします。
      while (i < source.length && /[gimsuy]/.test(source[i]!)) i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch;
      i++;
      while (i < source.length && source[i] !== q) {
        if (source[i] === '\\') i++; // skip escaped char（エスケープされた文字を読み飛ばします。）
        i++;
      }
      i++; // skip closing quote（閉じ引用符を読み飛ばします。）
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    i++;
  }
  // T9/T17: refuse to truncate the script when the meta block is unbalanced.
  // Returning `""` previously caused the entire workflow body to vanish
  // silently — the worst possible failure mode.
  //
  // 日本語
  // T9/T17。meta ブロックの波括弧が対応しないときはスクリプトを途中で切らず、拒否します。
  // 以前は `""` を返したため、ワークフローの本文全体が
  // 何の通知もなく消えるという最も困る結果になっていました。
  if (depth !== 0) {
    throw new Error(
      'unbalanced braces in export const meta declaration — ' +
        'the workflow script cannot be safely stripped. Check the meta block syntax.',
    );
  }
  const endBraceIncl = i - 1;
  // Skip trailing whitespace and an optional semicolon.
  //
  // 日本語
  // 後続の空白と、省略可能なセミコロンを読み飛ばします。
  while (i < source.length && /[\s;]/.test(source[i]!)) i++;
  return { exportIdx, startBrace, endBraceIncl, afterMeta: i };
}

/**
 * The `meta` object shape — verbatim from upstream Claude Code 2.1.168.
 * `name` and `description` are mandatory; `whenToUse` and `phases` are
 * optional. Each phase carries a mandatory `title` and optional `detail`
 * / `model`. P4 surfaces this shape on `WorkflowRunOutcome.meta` so
 * `/workflows` listing and the phase-tree UI can read it directly.
 *
 * 日本語
 * `meta` オブジェクトの構造は上流の Claude Code 2.1.168 と同一です。`name` と `description` は必須、`whenToUse` と `phases` は任意です。各フェーズでは `title` が必須で、`detail` と `model` は任意です。P4 はこの構造を `WorkflowRunOutcome.meta` に載せ、`/workflows` の一覧やフェーズツリーの UI が直接参照できるようにします。
 */
export interface WorkflowMeta {
  name: string;
  description: string;
  whenToUse?: string;
  phases?: Array<{ title: string; detail?: string; model?: string }>;
}

/**
 * Strip `export const meta = {...}` from the script AND extract the meta
 * object as a plain host-realm value, ready to surface on `WorkflowRunOutcome`.
 *
 * Implementation:
 *   1. `findMetaBlockBounds` (shared with `stripExportMeta`) locates the
 *      object-literal source range via the brace-walker.
 *   2. `parseWorkflowMetaLiteral` parses that range. Meta is a declaration —
 *      every contract field is a string — so it is parsed, never executed.
 *   3. `validateMeta` copies the contract fields into a fresh host object.
 *
 * Parsing rather than evaluating is what keeps this safe. The literal is
 * model-authored source, so executing it means executing whatever the model
 * wrote, and the ways that can go wrong are open-ended: a loop in a field
 * value, a getter that only spins when the value is read, a proxy trap, a
 * promise reaction that never settles, an allocation large enough to exhaust
 * memory, a dynamic `import()` whose rejection lands on a later tick and takes
 * the host process with it. Bounding each of those in turn is a moving target.
 * A parser has no execution semantics, so none of them can be expressed —
 * there is nothing to time out, sandbox, or isolate.
 *
 * Returns `{ stripped, meta: null }` when no meta declaration is present
 * (callers treat this as "no meta"). Throws when meta is present but
 * malformed: not a pure literal, missing required field, or wrong field type.
 * Error messages for the missing-required-field cases match upstream
 * 2.1.168 verbatim so script authors see one consistent error text.
 *
 * 日本語
 * スクリプトから `export const meta = {...}` を除去すると同時に、そのメタデータをホスト側の通常のオブジェクトとして抽出し、`WorkflowRunOutcome` に格納できるようにします。
 * 1. `stripExportMeta` と共通の `findMetaBlockBounds` が波括弧をたどり、オブジェクトリテラルのソース範囲を特定します。
 * 2. `parseWorkflowMetaLiteral` がその範囲を解析します。meta は宣言であり、仕様で定めた各フィールドの値は文字列です。宣言を実行せずに読み取ります。
 * 3. `validateMeta` が仕様で定めたフィールドをホストの新しいオブジェクトにコピーします。
 * モデルが作成したソースはデータとして解析します。式を実行する必要がないため、評価中の動作を個別に制限する必要もありません。
 * 宣言がなければ `{ stripped, meta: null }` を返し、呼び出し元はメタデータなしとして扱います。宣言があっても純粋なリテラルでない場合、必須項目がない場合、型が違う場合は例外にします。必須項目がない場合のメッセージは上流の 2.1.168 と同じ文面です。
 */
export function extractAndStripMeta(source: string): {
  stripped: string;
  meta: WorkflowMeta | null;
} {
  const bounds = findMetaBlockBounds(source);
  if (!bounds) return { stripped: source, meta: null };

  const metaSource = source.slice(bounds.startBrace, bounds.endBraceIncl + 1);
  const stripped =
    source.slice(0, bounds.exportIdx) + source.slice(bounds.afterMeta);

  let raw: unknown;
  try {
    raw = parseWorkflowMetaLiteral(metaSource);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`invalid meta object literal: ${msg}`);
  }

  const meta = validateMeta(raw);
  return { stripped, meta };
}

/** Filename V8 attributes the compiled workflow body to, in errors and stacks. （V8 がエラーやスタックトレースで、コンパイル済みワークフロー本文の出典として表示するファイル名です。） */
const WORKFLOW_SCRIPT_FILENAME = 'workflow.js';

/**
 * Wrap a stripped script body in the async IIFE the vm actually executes.
 *
 * `'use strict'` shares its line with the arrow deliberately. The wrapper
 * already shifts every body line number by one, and putting the directive on
 * its own line would shift them by two — so the directive costs nothing in
 * error legibility. Strict mode matters here because the body is
 * model-authored: in sloppy mode an undeclared assignment silently creates a
 * property on the sandbox global instead of throwing, which turns a typo into
 * state that outlives the statement that made it.
 *
 * 日本語
 * meta を除いたスクリプト本文を、VM が実際に実行する非同期の即時実行関数（IIFE）で包みます。
 * `'use strict'` は意図してアロー関数の開始と同じ行に置きます。ラッパーによる各行のずれはすでに 1 行あるため、指示を独立した行に置くと 2 行ずれます。同じ行ならエラーの位置をさらにずらさずに済みます。strict モードはモデルが書いた本文で特に重要です。通常のモードでは未宣言の変数への代入がサンドボックスのグローバルオブジェクトにプロパティを作り、単なるタイプミスがその文の実行後にも残ってしまいます。
 */
function wrapWorkflowBody(strippedSource: string): string {
  return `(async () => {'use strict';\n${strippedSource}\n})()`;
}

/**
 * Parse `export const meta`, strip it, and compile the remaining body.
 *
 * Exported so the pre-launch gate in `WorkflowRunner.start` and the run itself
 * compile through one function rather than two lookalikes. Throws
 * `extractAndStripMeta`'s errors for a malformed meta literal, V8's
 * `SyntaxError` for a body that does not parse, and
 * `WorkflowUnsupportedSyntaxError` for a body that uses dynamic `import()`.
 * The compile copy masks the meta declaration instead of deleting it so V8's
 * source lines still match the author's original script.
 *
 * 日本語
 * `export const meta` を解析して除去し、残りの本文をコンパイルします。
 * `WorkflowRunner.start` の起動前判定と実際の実行が同じ関数でコンパイルできるように公開します。meta リテラルが不正なら `extractAndStripMeta` のエラー、本文を構文解析できなければ V8 の `SyntaxError`、本文に動的 `import()` があれば `WorkflowUnsupportedSyntaxError` を送出します。コンパイル用のコピーでは meta 宣言を削除せずにマスクし、V8 の行番号を元のスクリプトに一致させます。
 */
export function compileWorkflowScript(scriptSource: string): {
  script: vm.Script;
  meta: WorkflowMeta | null;
} {
  const { stripped, meta } = extractAndStripMeta(scriptSource);
  const bounds = findMetaBlockBounds(scriptSource);
  const compilable = bounds
    ? scriptSource.slice(0, bounds.exportIdx) +
      scriptSource
        .slice(bounds.exportIdx, bounds.afterMeta)
        .replace(/[^\r\n\u2028\u2029]/g, ' ') +
      scriptSource.slice(bounds.afterMeta)
    : stripped;
  const wrapped = wrapWorkflowBody(compilable);
  const script = new vm.Script(wrapped, {
    filename: WORKFLOW_SCRIPT_FILENAME,
  });
  assertNoDynamicImport(wrapped);
  return { script, meta };
}

/**
 * The error a cancelled run settles with. Named `AbortError` so every
 * `isAbortError` check on the way up classifies it as a cancellation rather
 * than a failure.
 *
 * 日本語
 * キャンセルした実行の拒否理由にするエラーです。呼び出し元へ伝わる途中のすべての `isAbortError` 判定が失敗と区別してキャンセルに分類できるよう、`AbortError` と命名します。
 */
function workflowCancelledError(): Error {
  const error = new Error('Workflow run was aborted (cancelled).');
  error.name = 'AbortError';
  return error;
}

/** Longest source line rendered in a compile-failure message. （コンパイル失敗のメッセージに表示するソース行の最大長です。） */
const COMPILE_ERROR_LINE_WIDTH = 80;

/**
 * Turn a compile failure into something a script author can act on.
 *
 * V8 already builds the useful part — the offending source line with a caret
 * under the exact column — and puts it at the head of `error.stack`, ahead of
 * the host frames. Reuse it rather than reconstructing a caret from column
 * numbers, then fix the one thing it gets wrong for our purposes: the line
 * number counts the IIFE wrapper, so `workflow.js:2` is the script's line 1.
 *
 * Falls back to the bare message when the stack carries no source frame.
 *
 * 日本語
 * コンパイルエラーを、スクリプトの作者が修正に使える形に整えます。
 * V8 の `error.stack` の先頭には、ホストのスタックフレームより前に、該当するソース行と正確な列を示すキャレットが載ります。列番号からキャレットを作り直さず、この表示を再利用します。補正するのは、IIFE ラッパーを含んだ行番号だけです。`workflow.js:2` は作者のスクリプトの 1 行目に当たります。
 * スタックに該当するソース行がなければ、メッセージだけを使います。
 */
export function describeWorkflowCompileError(
  error: unknown,
  authorLineCount: number,
): string {
  const err = error instanceof Error ? error : new Error(String(error));
  const stack = typeof err.stack === 'string' ? err.stack : '';
  const frame: string[] = [];
  for (const line of stack.split('\n')) {
    if (frame.length >= 3 && /^\s+at\s/.test(line)) break;
    frame.push(line);
  }

  const header = frame[0] ?? '';
  const match = /^.*?:(\d+)$/.exec(header);
  if (frame.length < 3 || !match) {
    return err.message;
  }

  // Undo the wrapper's one-line offset. A later line is on the closing wrapper,
  // so describe the author's incomplete ending instead of naming our token.
  //
  // 日本語
  // ラッパーによる 1 行分のずれを補正します。それより後の行はラッパーの終端に当たるので、
  // ラッパー側のトークン名を示す代わりに、作者のスクリプトの末尾が未完であることを伝えます。
  const bodyLine = Number(match[1]) - 1;
  if (bodyLine < 1) return err.message;
  if (bodyLine > authorLineCount) {
    return (
      'The script ends with unmatched or incomplete syntax. Check ' +
      'parentheses, brackets, braces, quotes, and template literals near the end.'
    );
  }

  const rendered = clampSourceFrame(frame[1] ?? '', frame[2] ?? '');
  const tail = frame
    .slice(3)
    .filter((l) => l.trim().length > 0)
    .join('\n');
  return [`line ${bodyLine}`, rendered, tail].filter(Boolean).join('\n');
}

/**
 * The one pre-launch gate both the runner and the hosted daemon's
 * admission arm share instead of keeping lookalike checks: the compile
 * error in the runner's dialect (a `WorkflowUnsupportedSyntaxError`'s own
 * message verbatim, any other compile failure line-indexed) or the
 * determinism description when the script reads a clock or a random
 * source. `suppressSyntaxHint` marks the refusals that are not syntax
 * problems, where the runner's default TypeScript-syntax hint would
 * mislead. A script that passes hands back what the gate already built —
 * its meta and its shape — so no caller compiles or scans it again.
 *
 * 日本語
 * ランナーとホスト型デーモンの受付処理が共有する起動前判定です。コンパイルに失敗すればランナーの形式で報告します。`WorkflowUnsupportedSyntaxError` は元のメッセージをそのまま使い、それ以外には行番号を付けます。スクリプトが時計や乱数源を読めば、決定性に関する説明を返します。`suppressSyntaxHint` は構文とは別の理由で拒否したことを示し、既定の TypeScript 構文のヒントによる誤解を防ぎます。通過した場合は、判定時に取得済みの meta とスクリプトの構造を返し、呼び出し元による再コンパイルや再走査を省きます。
 */
export type WorkflowPreLaunchGate =
  | {
      readonly refusal: {
        readonly detail: string;
        readonly suppressSyntaxHint: boolean;
      };
    }
  | {
      readonly refusal: undefined;
      readonly meta: WorkflowMeta | null;
      readonly shape: WorkflowScriptShape;
    };

export function workflowPreLaunchGate(source: string): WorkflowPreLaunchGate {
  let meta: WorkflowMeta | null;
  try {
    meta = compileWorkflowScript(source).meta;
  } catch (cause) {
    if (cause instanceof WorkflowUnsupportedSyntaxError) {
      return { refusal: { detail: cause.message, suppressSyntaxHint: true } };
    }
    return {
      refusal: {
        detail: describeWorkflowCompileError(
          cause,
          source.split(/\r\n|[\n\r\u2028\u2029]/).length,
        ),
        suppressSyntaxHint: false,
      },
    };
  }
  const shape = scanWorkflowScriptShape(source);
  if (shape.determinismViolations.length > 0) {
    return {
      refusal: {
        detail: describeWorkflowDeterminismViolations(
          shape.determinismViolations,
        ),
        suppressSyntaxHint: true,
      },
    };
  }
  return { refusal: undefined, meta, shape };
}

/**
 * Keep a long source line readable without breaking caret alignment: slide a
 * window over the line and shift the caret by the same amount.
 *
 * 日本語
 * 長いソース行は表示範囲を移動して読みやすくし、キャレットも同じだけ移動して該当列との位置関係を保ちます。
 */
function clampSourceFrame(sourceLine: string, caretLine: string): string {
  if (sourceLine.length <= COMPILE_ERROR_LINE_WIDTH) {
    return `${sourceLine}\n${caretLine}`;
  }
  const caret = /\^+/.exec(caretLine);
  if (!caret) return '';
  const caretCol = caret.index;
  const start = Math.max(
    0,
    Math.min(
      caretCol - Math.floor(COMPILE_ERROR_LINE_WIDTH / 2),
      sourceLine.length - COMPILE_ERROR_LINE_WIDTH,
    ),
  );
  const prefix = start > 0 ? '…' : '';
  const window = sourceLine.slice(start, start + COMPILE_ERROR_LINE_WIDTH);
  const suffix =
    start + COMPILE_ERROR_LINE_WIDTH < sourceLine.length ? '…' : '';
  const visibleCaretStart = Math.max(caretCol, start);
  const visibleCaretEnd = Math.min(
    caretCol + caret[0].length,
    start + COMPILE_ERROR_LINE_WIDTH,
  );
  const shiftedCaret =
    ' '.repeat(prefix.length + visibleCaretStart - start) +
    '^'.repeat(visibleCaretEnd - visibleCaretStart);
  return `${prefix}${window}${suffix}\n${shiftedCaret}`;
}

/**
 * Validate the parsed meta value and copy it into a fresh plain object — the
 * parser returns null-prototype objects, and this is where the contract fields
 * cross over into ordinary ones. Throws on shape violation with the
 * upstream-aligned error message text for the required-field cases.
 *
 * Field rules:
 *   - `name`           required, non-empty string
 *   - `description`    required, non-empty string
 *   - `whenToUse`      optional, string (may be empty)
 *   - `phases`         optional, Array of plain objects with:
 *                        `title`   required, non-empty string
 *                        `detail`  optional, string
 *                        `model`   optional, string
 *
 * 日本語
 * 解析した meta を検証し、新しい通常のオブジェクトにコピーします。パーサーが返すのはプロトタイプが null のオブジェクトで、仕様にあるフィールドをここで通常のプロパティに移します。構造が違えば例外を送出します。必須フィールドのエラー文面は上流と同じです。
 * 各フィールドの規則は次のとおりです。
 * - `name` と `description` は必須で、空でない文字列です。
 * - `whenToUse` は任意の文字列で、空文字列も許容します。
 * - `phases` は任意で、通常のオブジェクトの配列です。各要素の `title` は必須の空でない文字列、`detail` と `model` は任意の文字列です。
 */
function validateMeta(value: unknown): WorkflowMeta {
  if (value === null || typeof value !== 'object') {
    throw new Error('meta must be an object');
  }
  const obj = value as Record<string, unknown>;
  if (typeof obj['name'] !== 'string' || (obj['name'] as string).length === 0) {
    // Verbatim from upstream Claude Code 2.1.168.
    //
    // 日本語
    // 上流の Claude Code 2.1.168 の文面をそのまま使います。
    throw new Error('meta.name must be a non-empty string');
  }
  if (
    typeof obj['description'] !== 'string' ||
    (obj['description'] as string).length === 0
  ) {
    // Verbatim from upstream Claude Code 2.1.168.
    //
    // 日本語
    // 上流の Claude Code 2.1.168 の文面をそのまま使います。
    throw new Error('meta.description must be a non-empty string');
  }
  if (obj['whenToUse'] !== undefined && typeof obj['whenToUse'] !== 'string') {
    throw new Error('meta.whenToUse must be a string');
  }
  let phases:
    | Array<{ title: string; detail?: string; model?: string }>
    | undefined;
  if (obj['phases'] !== undefined) {
    if (!Array.isArray(obj['phases'])) {
      throw new Error('meta.phases must be an array');
    }
    phases = [];
    for (const p of obj['phases'] as unknown[]) {
      if (p === null || typeof p !== 'object') {
        throw new Error('meta.phases entries must be objects');
      }
      const ph = p as Record<string, unknown>;
      if (
        typeof ph['title'] !== 'string' ||
        (ph['title'] as string).length === 0
      ) {
        throw new Error('meta.phases[].title must be a non-empty string');
      }
      const phase: { title: string; detail?: string; model?: string } = {
        title: ph['title'] as string,
      };
      if (ph['detail'] !== undefined) {
        if (typeof ph['detail'] !== 'string') {
          throw new Error('meta.phases[].detail must be a string');
        }
        phase.detail = ph['detail'] as string;
      }
      if (ph['model'] !== undefined) {
        if (typeof ph['model'] !== 'string') {
          throw new Error('meta.phases[].model must be a string');
        }
        phase.model = ph['model'] as string;
      }
      phases.push(phase);
    }
  }

  const out: WorkflowMeta = {
    name: obj['name'] as string,
    description: obj['description'] as string,
  };
  if (obj['whenToUse'] !== undefined) {
    out.whenToUse = obj['whenToUse'] as string;
  }
  if (phases !== undefined) {
    out.phases = phases;
  }
  return out;
}

/**
 * Heuristic: a `/` at offset `i` is a regex literal (not division) if the
 * previous non-whitespace character is an operator, opening brace/bracket,
 * comma, colon, or `=` — i.e. positions where a value is expected.
 *
 * 日本語
 * オフセット `i` の `/` が正規表現リテラルか除算かを見分ける規則です。直前の空白以外の文字が演算子、開き波括弧、開き角括弧、カンマ、コロン、`=` のいずれかなら、値が現れる位置なので正規表現として扱います。
 */
function isRegexContext(source: string, i: number): boolean {
  let j = i - 1;
  while (j >= 0 && /\s/.test(source[j]!)) j--;
  if (j < 0) return true;
  const prev = source[j]!;
  return /[{[(,;:=!&|?+\-*/%^~<>]/.test(prev);
}

import {
  readWorkflowStepId,
  type WorkflowCallTrace,
} from '../workflow-correlation.js';
import * as vm from 'node:vm';
import { createDebugLogger } from '../../utils/debugLogger.js';
import {
  normalizeReasoningEffort,
  REASONING_EFFORT_TIERS,
  type ReasoningEffort,
} from '../../core/reasoning-effort.js';
import {
  canonicalAgentToolName,
  describeAgentToolAllowEntryProblem,
} from './workflow-agent-tools.js';
import { stripAnsiAndControl } from '../../utils/textUtils.js';
import { parseWorkflowMetaLiteral } from './workflow-meta-literal.js';
import { assertNoDynamicImport } from './workflow-script-validation.js';
import { WorkflowUnsupportedSyntaxError } from './workflow-script-validation.js';
import {
  describeWorkflowDeterminismViolations,
  scanWorkflowScriptShape,
  type WorkflowScriptShape,
} from './workflow-script-shape.js';
import type { WorkflowDispatchScheduler } from './workflow-dispatch-scheduler.js';

// Shared with workflow-orchestrator (avoids a duplicate createDebugLogger
// instance with the same 'WORKFLOW' namespace). Re-exported so orchestrator
// imports the same instance — orchestrator already imports from this module,
// so this is the natural direction (the reverse would be a circular dep).
//
// 日本語
// workflow-orchestrator と共有し、同じ 'WORKFLOW' 名前空間を使う createDebugLogger の
// インスタンスを二重に作らないようにします。同じインスタンスをオーケストレーターが
// インポートできるよう再エクスポートします。オーケストレーターはすでにこのモジュールに依存しているので、
// この向きが自然です。逆にすると循環依存になります。
export const debugLogger = createDebugLogger('WORKFLOW');

// Cap log + phase lines to prevent unbounded memory growth from runaway
// model-authored loops.
//
// 日本語
// モデルが書いたループが意図せず走り続けてもメモリ使用量が際限なく増えないよう、
// ログの行数とフェーズの件数に上限を設けます。
const MAX_LOG_LINES = 10_000;
const MAX_PHASE_ENTRIES = 10_000;
// Max nesting depth for args; defends against stack-overflow on deeply
// nested model-authored input. Exported so the hosted admission arm
// refuses the same values instead of duplicating the bound.
//
// 日本語
// args の入れ子の深さの上限です。モデルが書いた入力を処理する際の
// スタックオーバーフローを防ぎます。ホスト側の受付処理でも同じ値を拒否するため、
// 上限を別に定義せず、この定数を公開します。
export const ARGS_MAX_DEPTH = 64;

/**
 * WorkflowAgentOpts — structured options for the `agent()` global.
 *
 * The named fields below are explicitly recognised. P1 throws for unsupported
 * fields (`schema`, `model`, `isolation`, `agentType`) rather than silently
 * dropping them. The runtime allowlist enforced in the vm-realm init script
 * additionally throws on ANY field not in the known set — catching typos
 * like `scema` before they reach dispatch.
 *
 * 日本語
 * WorkflowAgentOpts は、グローバルの `agent()` が受け取る構造化オプションです。
 * 以下に名前を挙げたフィールドを明示的に認識します。P1 は、未対応のフィールド（`schema`、`model`、`isolation`、`agentType`）があれば黙って捨てず、例外を送出します。さらに VM 側の初期化スクリプトが実行時の許可リストを適用し、未知のフィールドをすべて拒否します。`scema` のようなタイプミスもディスパッチ前に検出します。
 */
export interface WorkflowAgentOpts {
  stepId?: string;
  label?: string;
  phase?: string;
  schema?: object;
  model?: string;
  isolation?: 'worktree' | 'remote';
  agentType?: string;
  /**
   * Pin this agent to an EXISTING, caller-owned git worktree of the current
   * repository — the same contract as `AgentTool`'s `working_dir`, and
   * validated by the same check. The runtime neither creates nor removes the
   * directory; it only rebinds the subagent Config's cwd surfaces, so the
   * agent's file / shell / search tools resolve inside it.
   *
   * `isolation: 'worktree'` is not a substitute and the two are mutually
   * exclusive: isolation CREATES a worktree from the current tree and refuses
   * to run when the parent tree is dirty — which is the opposite of pinning an
   * agent to a directory whose uncommitted state is the whole point (a review
   * worktree, a scratch checkout a prior step provisioned).
   *
   * It is a cwd pin, not a filesystem sandbox: an explicit absolute path can
   * still reach outside it.
   *
   * 日本語
   * 現在のリポジトリで呼び出し元が所有する既存の Git worktree を、このエージェントの作業ディレクトリに固定します。仕様と検証は `AgentTool` の `working_dir` と同じです。ランタイムはディレクトリの作成や削除を行わず、サブエージェントの Config が持つ作業ディレクトリを更新し、ファイル、シェル、検索ツールの相対パスをその中で解決します。
   * `isolation: 'worktree'` とは併用できません。isolation を指定した場合は現在のツリーから新しい worktree を作成し、親に未コミットの変更があると実行を拒否します。レビュー用の worktree や前段で用意した一時チェックアウトのように、既存ディレクトリの未コミット状態をそのまま使う目的とは異なります。
   * この設定が固定するのは作業ディレクトリです。ファイルシステムを隔離する機能は提供しません。
   */
  workingDir?: string;
  /**
   * P-stall: per-call stall-watchdog timeout in milliseconds. The dispatch
   * is aborted + retried (up to 3 attempts) after this many ms of no
   * subagent progress (with no tool in flight). Defaults to 180_000 (env
   * override `QWEN_CODE_WORKFLOW_STALL_SECONDS`). `0` disables the watchdog
   * for this call.
   *
   * 日本語
   * P-stall。呼び出し単位で進捗を監視するタイマーの期限をミリ秒で指定します。ツールが実行中でなく、指定時間サブエージェントの進捗がなければ、ディスパッチを中止して再試行します（最大 3 回の試行）。既定値は 180_000 で、環境変数 `QWEN_CODE_WORKFLOW_STALL_SECONDS` から上書きできます。`0` はこの呼び出しでの監視を無効にします。
   */
  stallMs?: number;
  /**
   * Reasoning effort for this one agent (`low` … `max`). The sandbox accepts
   * the aliases `/effort` accepts and hands the host the canonical tier; the
   * dispatch writes it onto the agent's own content-generator config, never
   * the session's. Part of the resume key.
   *
   * 日本語
   * このエージェント 1 件に適用する推論強度（`low` から `max`）です。サンドボックスは `/effort` と同じ別名を受け付け、正規化したレベルをホストに渡します。ディスパッチはエージェント自身のコンテンツジェネレーター設定に書き込み、セッションの設定は変更しません。再開キーの一部です。
   */
  effort?: ReasoningEffort;
  /**
   * Tools this agent may not call, on top of the workflow floor. It only
   * narrows: the dispatch unions it with the floor and the agentType's own
   * denies, and refuses an entry that matches no tool. The sandbox hands the
   * host a sorted, de-duplicated list with built-in display names mapped to
   * tool names (and drops an empty one), so order, duplicates and the choice
   * of name never change the resume key.
   *
   * 日本語
   * ワークフロー全体の共通制限に加え、このエージェントで呼び出せないツールを指定します。ディスパッチは共通制限および agentType の拒否リストと合わせて適用するので、制限は狭まる方向にだけ働きます。どのツールにも一致しない項目は拒否します。組み込みツールの表示名をツール名に変換し、重複除去とソートを済ませてホストへ渡し、空のリストは取り除きます。したがって順序、重複、別名の選択は再開キーに影響しません。
   */
  disallowedTools?: string[];
  /**
   * The only tools this agent may be declared, as exact tool names. It only
   * narrows: the dispatch bounds it by the agentType's own allowlist and then
   * removes the workflow floor and every deny, so it never brings a tool back.
   * `'*'`, other patterns, a whole MCP server and `exec` are refused, and so is
   * an entry that names no tool. The sandbox hands the host a sorted,
   * de-duplicated list with built-in display names mapped to tool names;
   * any other name is compared as written, so only those two differences leave
   * the resume key unchanged.
   *
   * 日本語
   * このエージェントに宣言できるツールを正確な名前で指定します。ディスパッチは agentType 自身の許可リストの範囲内に絞り、ワークフロー共通の制限および各拒否リストの対象を除きます。禁止されたツールを再び有効にはできません。`'*'` などのパターン、MCP サーバー全体、`exec`、存在しないツールの名前は拒否します。組み込みツールの表示名はツール名に正規化し、リストをソートして重複を取り除き、ホストに渡します。ほかの名前は指定どおり比較するため、再開キーが同じになるのは正規化で吸収する差だけです。
   */
  tools?: string[];
  // The index signature exists so TypeScript accepts forward-compat opt names
  // at compile time; the runtime allowlist still rejects unknown names.
  //
  // 日本語
  // インデックスシグネチャは、将来追加されるオプション名を TypeScript が
  // コンパイル時に受け付けるためにあります。実行時には許可リストで未知の名前を拒否します。
  [key: string]: unknown;
}

/**
 * Agent dispatch return type. P1/P2 was `string` (the subagent's final text
 * verbatim). P3 widens to also allow a JSON-serializable object — the
 * validated arguments of the subagent's `structured_output` call when
 * `agent({schema})` is used. Strings remain the no-schema return shape;
 * the sandbox's `agent` wrapper revives object returns into the vm realm
 * per-call so a host-realm prototype escape (T1/T8/T14) cannot ride the
 * structured payload back into a script.
 *
 * 日本語
 * エージェントをディスパッチした結果の型です。P1/P2 ではサブエージェントの最終テキストをそのまま返す `string` でした。P3 では JSON にシリアライズできるオブジェクトも許容し、`agent({schema})` を使う場合はサブエージェントの `structured_output` 呼び出しで検証した引数を返します。スキーマを使わなければ引き続き文字列です。オブジェクトは `agent` ラッパーが呼び出しごとに VM の実行領域で復元し、構造化した結果を渡す場合にもホストと VM の境界を保ちます（T1/T8/T14）。
 */
export type WorkflowAgentResult = string | object;

/**
 * P5: budget global API surface. P1 default is throwing stubs (total = null,
 * spent()/remaining() throw). P5 will inject a real tracker.
 *
 * 日本語
 * P5 のグローバル budget API です。P1 の既定値は total = null で、spent() と remaining() は例外を送出するスタブです。P5 で実際の追跡処理を注入します。
 */
export interface WorkflowBudget {
  total: number | null;
  spent(): number;
  remaining(): number;
  /**
   * Host-only, never bridged into the script: this run's own agents' output
   * tokens, and the cap that applies to this run alone. The run registry
   * mirrors these, so a run's numbers never include tokens spent outside it
   * when `spent()` measures the whole turn. A budget without them (test
   * doubles) reports `spent()` / `total` instead.
   *
   * 日本語
   * この実行自身のエージェントが出力したトークン数と、この実行だけの上限です。ホスト専用で、スクリプトへのブリッジには公開しません。実行レジストリがこれらの値を反映するため、`spent()` がターン全体を計測していても、実行の表示にほかで消費したトークンは入りません。テストダブルなどで値を持たない budget は `spent()` と `total` を代わりに報告します。
   */
  runSpent?(): number;
  runCap?(): number | null;
}

/**
 * P4b: host-side live-event channel for the orchestrator and sandbox to
 * notify external consumers (typically the `WorkflowRunRegistry`) when
 * a phase boundary or agent dispatch happens, or when the script logs
 * something. Every method is host-realm (called from sandbox closures
 * and `countedDispatch`) — no vm-realm bridge concerns.
 *
 * All methods are no-ops by default — implementations are free to
 * implement only the events they care about.
 *
 * Truncation: `phaseStarted` / `logAppended` are NOT called once the
 * sandbox's internal `MAX_PHASE_ENTRIES` / `MAX_LOG_LINES` cap has
 * been reached, mirroring `getPhases()` / `getLogs()` so a chatty
 * workflow does not flood the registry with thousands of events.
 *
 * 日本語
 * P4b。オーケストレーターとサンドボックスが外部の購読先（通常は `WorkflowRunRegistry`）に、フェーズの切り替え、エージェントのディスパッチ、スクリプトのログ出力を通知するホスト側の経路です。すべてのメソッドはホストの実行領域に属し、サンドボックスのクロージャーと `countedDispatch` から呼び出します。
 * 既定ではどのメソッドも何もしないので、必要なイベントだけを実装できます。
 * `MAX_PHASE_ENTRIES` または `MAX_LOG_LINES` の上限に達した後は、対応する `phaseStarted` または `logAppended` を呼びません。`getPhases()` および `getLogs()` の内容と一致させ、出力の多いワークフローが何千ものイベントをレジストリに送るのを防ぎます。
 */
export interface WorkflowOrchestratorEmitter {
  workflowCallUpdated?(call: WorkflowCallTrace): void;
  workflowCallsTruncated?(): void;
  /** Sandbox `phase(title)` was called. （サンドボックスの `phase(title)` が呼ばれました。） */
  phaseStarted?(title: string): void;
  /** Sandbox `log(...)` produced one line of output (or `console.log`). （サンドボックスの `log(...)` または `console.log` が 1 行出力しました。） */
  logAppended?(line: string): void;
  /** Orchestrator's `countedDispatch` is about to invoke `dispatch(...)`. （オーケストレーターの `countedDispatch` が、これから `dispatch(...)` を呼びます。） */
  agentDispatched?(label?: string): void;
  /** `dispatch(...)` settled (success or thrown). `error` set on rejection. （`dispatch(...)` が成功または例外で決着しました。拒否された場合は `error` が設定されます。） */
  agentCompleted?(label?: string, error?: string): void;
  /** A dispatch was issued and joined to the runtime dependency graph. （ディスパッチが発行され、実行時の依存関係グラフに加わりました。） */
  dispatchQueued?(event: {
    stepId?: string;
    workflowCallId?: string;
    id: string;
    label?: string;
    prompt: string;
    dependsOn: string[];
    queuedAt: number;
    cached?: boolean;
  }): void;
  /** A queued dispatch acquired a scheduler slot. （待機中のディスパッチがスケジューラーの実行枠を取得しました。） */
  dispatchStarted?(id: string, startedAt: number): void;
  /** A dispatch reached a terminal state. （ディスパッチが終端状態に達しました。） */
  dispatchSettled?(id: string, error?: string, endedAt?: number): void;
  /**
   * P5: cumulative `spent` re-snapshot after each successful agent
   * completion. `total` is `null` when no per-run cap is set
   * (`QWEN_CODE_MAX_TOKENS_PER_WORKFLOW` unset). Caller (the
   * `WorkflowTool`) mirrors this into the `WorkflowRunRegistry` so the
   * pill / dialog / detail body surface the live token usage. The
   * orchestrator only fires this when a `budget` was passed to
   * `WorkflowRunRequest.budget`.
   *
   * 日本語
   * P5。エージェントが正常終了するたびに累積の `spent` を再取得します。実行単位の上限が未設定（`QWEN_CODE_MAX_TOKENS_PER_WORKFLOW` なし）なら `total` は `null` です。呼び出し元の `WorkflowTool` は `WorkflowRunRegistry` へ反映し、バッジ、ダイアログ、詳細画面に現在のトークン使用量を表示します。オーケストレーターがこれを通知するのは、`WorkflowRunRequest.budget` に `budget` が渡された場合だけです。
   */
  budgetUpdated?(spent: number, total: number | null): void;
  /** A resume ran a journaled call live again; `line` is also sandbox-logged. （再開時に、ジャーナルにある呼び出しを実際にもう一度実行しました。`line` はサンドボックスのログにも記録します。） */
  resumeRespawn?(line: string): void;
}

export interface SandboxOptions {
  /** Value bound to the `args` global inside the script. （スクリプト内のグローバル変数 `args` に割り当てる値です。） */
  args: unknown;
  /**
   * The owning run's id. Stamped onto every dispatch rejection that
   * crosses the vm boundary so the adoption-escape hook (see `run()`)
   * attributes a process-level unhandledRejection to THIS run when
   * multiple runs share one process (background runs). Omitted by
   * bare-sandbox tests.
   *
   * 日本語
   * 所属する実行の ID です。VM 境界を越えるディスパッチの拒否にこの ID を付け、`run()` のフックが、プロセスの unhandledRejection を発生元の実行に対応付けます。バックグラウンドなどで複数の実行が同じプロセスを使う場合のためです。最小構成のサンドボックスを使うテストでは省略します。
   */
  runId?: string;
  /**
   * Function called by the script's `agent(prompt, opts)` global. Returns the
   * agent's final text, or `null` when that agent failed on its own terms
   * (turn/time cap, model error, stall, or no structured result) —
   * the same value a fan-out slot has always carried for a missing agent.
   * Injected so tests can mock without spawning an LLM.
   *
   * 日本語
   * スクリプト内のグローバル関数 `agent(prompt, opts)` が呼び出す関数です。エージェントの最終テキストを返します。ターン数や時間の上限、モデルエラー、進捗停止、構造化結果の欠落など、エージェント自身の失敗では `null` を返します。これは並列実行で結果のないエージェントに従来から割り当てている値です。実装を注入するので、テストでは LLM を起動せずにモックできます。
   */
  dispatch: (
    prompt: string,
    opts: WorkflowAgentOpts,
  ) => Promise<WorkflowAgentResult | null>;
  /**
   * Forward-compatibility injection seams for P2 (parallel / pipeline) and
   * P5 (budget). When omitted the sandbox falls back to throwing stubs.
   *
   * 日本語
   * P2 の parallel および pipeline と、P5 の budget を将来注入するための箇所です。省略すると、サンドボックスは例外を送出するスタブを使います。
   */
  parallel?: (thunks: Array<() => Promise<unknown>>) => Promise<unknown[]>;
  pipeline?: (
    items: unknown[],
    ...stages: Array<
      (prev: unknown, item: unknown, idx: number) => Promise<unknown>
    >
  ) => Promise<unknown[]>;
  /**
   * Host-side `workflow(nameOrRef, args)` implementation. When provided, the
   * sandbox exposes the `workflow` global that resolves a saved workflow
   * (by name from `.qwen/workflows/<name>.js`, or by `{scriptPath}`) and runs
   * it as a nested orchestration sharing this run's agent-count cap and token
   * budget. When omitted the sandbox falls back to a throwing stub — this is
   * also how single-level nesting is enforced: the orchestrator injects
   * `workflow` only at the top level, so a nested workflow's sandbox has no
   * `workflow` impl and a second-level `workflow()` call throws.
   *
   * 日本語
   * ホスト側の `workflow(nameOrRef, args)` の実装です。指定すると、サンドボックスのグローバル関数 `workflow` が、保存済みのワークフローを `.qwen/workflows/<name>.js` の名前または `{scriptPath}` で解決して入れ子で実行します。エージェント数の上限とトークン予算は親の実行と共有します。省略時は例外を送出するスタブを使います。オーケストレーターが実装を注入するのは最上位だけなので、入れ子側からさらに `workflow()` を呼ぶと例外になり、入れ子は 1 段までに制限されます。
   */
  workflow?: (
    nameOrRef: string | { scriptPath: string },
    args: unknown,
    stepId?: string,
  ) => Promise<unknown>;
  budget?: WorkflowBudget;
  /**
   * T23 (PR #4732 R2): async wall-clock cap (ms) covering the entire script
   * including awaits. The vm `timeout` option only covers the synchronous
   * portion; once the IIFE yields its first `await`, the watchdog is
   * disarmed and `return new Promise(() => {})` would hang forever.
   *
   * Defaults to 30 minutes, override via `QWEN_CODE_MAX_WORKFLOW_SECONDS`
   * env var, or pass an explicit value here (tests use small values for
   * fast verification).
   *
   * This stays a permanent defense even after P5's `budget` ships:
   * budget caps tokens, but a 0-token hang (`new Promise(() => {})`) only
   * a wall-clock can catch.
   *
   * 日本語
   * T23（PR #4732 R2）。`await` を含むスクリプト全体の非同期実行に適用する実経過時間の上限（ミリ秒）です。VM の同期タイムアウトを補い、トークン予算を消費しない待機にも実時間の上限を設けます。
   * 既定値は 30 分で、環境変数 `QWEN_CODE_MAX_WORKFLOW_SECONDS` またはこのオプションで変更できます。テストでは短い値を明示します。P5 の `budget` 導入後も、この時間制限は維持します。
   */
  maxWallClockMs?: number;
  /**
   * T40 (PR #4732 R4): completes the R2 wall-clock defense. When the timer
   * fires, the sandbox `abort()`s this controller BEFORE rejecting. The
   * caller threads the same controller's `signal` into the dispatch
   * function (via `createProductionDispatch`) so in-flight subagents see
   * the abort and stop. Without this, the workflow user-side rejects but
   * the subagent keeps burning tokens until its own `max_time_minutes`
   * limit (10 min default).
   *
   * The caller is responsible for cleanup on natural completion (call
   * `abort()` in a `finally` block to cancel any straggler dispatch).
   *
   * 日本語
   * T40（PR #4732 R4）。R2 の実時間による制限を補完します。タイマー発火時は拒否する前に、このコントローラーの `abort()` を呼びます。呼び出し元が `createProductionDispatch` を通して同じコントローラーの `signal` をディスパッチに渡すことで、実行中のサブエージェントも中止を検出して停止します。これがない場合、ユーザー側でワークフローが拒否されてもサブエージェントは自身の `max_time_minutes`（既定 10 分）までトークンを消費し続けます。
   * 正常終了時の後始末は呼び出し元が担当します。`finally` ブロックで `abort()` を呼び、残ったディスパッチをキャンセルします。
   */
  abortOnTimeout?: AbortController;
  /**
   * P4b: optional host-side event channel. When provided, the sandbox's
   * `safePhase` / `safeLog` closures fire `phaseStarted` / `logAppended`
   * on every accepted entry (after the per-cap truncation guard). The
   * caller (typically `WorkflowTool` via `WorkflowOrchestrator`) wires
   * these into the `WorkflowRunRegistry` so the UI surfaces (pill /
   * dialog / detail body) can re-render without polling `getPhases()`.
   *
   * 日本語
   * P4b。任意のホスト側イベント経路です。指定するとサンドボックスの `safePhase` と `safeLog` が、上限を超えずに受け付けた各エントリについて `phaseStarted` と `logAppended` を通知します。通常は `WorkflowOrchestrator` を介して `WorkflowTool` が `WorkflowRunRegistry` に接続し、`getPhases()` をポーリングせずにバッジ、ダイアログ、詳細画面を再描画できるようにします。
   */
  emitter?: WorkflowOrchestratorEmitter;
  /**
   * The run's dispatch scheduler. When provided, the async wall-clock
   * watchdog suspends only while the scheduler is `paused`: by then no
   * dispatch is in flight or being issued, so paused time must neither
   * burn wall-clock budget nor let the timer kill the run mid-pause
   * (resume would then be impossible). During `pausing` the backstop
   * stays armed because an in-flight dispatch is typically still
   * executing real work. Known limitation: an in-flight dispatch parked
   * on a tool approval waits on the user rather than executing, but
   * `pausing` time still burns wall-clock budget until the approval is
   * answered (the watchdog cannot suspend on `pausing` without losing
   * the backstop for genuinely executing dispatches, and `resume()`
   * only works from `paused`).
   *
   * The guarantee covers dispatch-gated code only: script awaits outside
   * a scheduler gate keep executing while paused and are not covered by
   * the wall-clock backstop until resume.
   *
   * 日本語
   * この実行のディスパッチスケジューラーです。指定した場合、非同期処理の実時間を監視するタイマーを停止するのはスケジューラーが `paused` の間だけです。この状態では新規・進行中のディスパッチがないため、停止中の時間を予算から差し引かず、後で再開できる状態を保ちます。`pausing` の間は通常まだ処理が進行中なので、監視を継続します。
   * 既知の制約として、実行中のディスパッチがツールの承認待ちでも、ユーザーが応答するまで `pausing` の時間を予算に含めます。実際に処理中のディスパッチに必要な監視を保つためです。`resume()` が機能するのは `paused` のときだけです。この保証の範囲は、スケジューラーが制御するディスパッチまでです。
   */
  scheduler?: WorkflowDispatchScheduler;
}

/**
 * T23 (PR #4732 R2): default async wall-clock cap. The wall clock is a
 * 0-token-hang backstop, NOT a precise cost cap: it bounds patterns like an
 * in-script `await new Promise(() => {})` that the vm timeout cannot reach.
 * For genuine cost control, use the env-overridable per-run cap
 * (`QWEN_CODE_MAX_WORKFLOW_AGENTS`) and concurrency window
 * (`QWEN_CODE_MAX_WORKFLOW_CONCURRENCY`). 30 minutes is set generously
 * enough that typical workflows never see it but a hang doesn't waste
 * operator hours; raise via `QWEN_CODE_MAX_WORKFLOW_SECONDS` for long
 * legitimate fan-outs (1000 agents × 10-min subagent cap ÷ default
 * concurrency would already exceed 30 min).
 *
 * 日本語
 * T23（PR #4732 R2）。非同期処理の実経過時間に対する既定の上限です。これはトークンを消費しない停滞への備えです。実際の費用は、実行ごとのエージェント数の上限 `QWEN_CODE_MAX_WORKFLOW_AGENTS` と同時実行数 `QWEN_CODE_MAX_WORKFLOW_CONCURRENCY` で制御します。通常のワークフローに影響せず、停止した実行に何時間も費やさないよう、既定は 30 分です。長時間の並列実行では `QWEN_CODE_MAX_WORKFLOW_SECONDS` で引き上げられます。例えば 1000 エージェントが各 10 分を使えば、既定の同時実行数では 30 分を超えます。
 */
const DEFAULT_MAX_WALL_CLOCK_MS = 30 * 60 * 1000;

/**
 * How long the script's synchronous code may run before its first `await`
 * returns control. Exported so the authoring reference's statement of it is
 * pinned to this value.
 *
 * 日本語
 * スクリプトの同期コードが、最初の `await` で制御を返すまでの実行時間の上限です。作者向けリファレンスの記載を実際の設定値に対応付けられるように公開します。
 */
export const WORKFLOW_SYNC_EVALUATION_TIMEOUT_MS = 30_000;

/**
 * Most entries each list of one `parallel()` or `pipeline()` call may hold:
 * the thunks, the items, and the stages are each bounded separately. A longer
 * list rejects the whole call; it is never truncated. Exported so the
 * authoring reference's statement of it is pinned to this value.
 *
 * 日本語
 * `parallel()` または `pipeline()` の 1 回の呼び出しで、各リストが持てる要素数の上限です。実行する関数、処理対象、ステージの各リストに個別に適用します。超過時には切り詰めず、呼び出し全体を拒否します。作者向けリファレンスの記載を値に対応付けるため公開します。
 */
export const WORKFLOW_BATCH_LIMIT = 4096;

/** The rejection message for a `parallel()` / `pipeline()` list over the limit. （`parallel()` または `pipeline()` のリストが上限を超えた場合の拒否メッセージです。） */
export function describeOversizedBatch(list: string, length: number): string {
  return (
    `${list}: ${length} entries, over the limit of ` +
    `${WORKFLOW_BATCH_LIMIT} per call. Nothing in this call ran. Split the ` +
    `input into batches of at most ${WORKFLOW_BATCH_LIMIT}, await each ` +
    'batch in turn, and concatenate the results in order.'
  );
}

function resolveMaxWallClockMs(opts: SandboxOptions): number {
  if (typeof opts.maxWallClockMs === 'number' && opts.maxWallClockMs > 0) {
    return opts.maxWallClockMs;
  }
  const envSec = Number(process.env['QWEN_CODE_MAX_WORKFLOW_SECONDS']);
  if (Number.isFinite(envSec) && envSec > 0) return envSec * 1000;
  return DEFAULT_MAX_WALL_CLOCK_MS;
}

/**
 * Async wall-clock watchdog whose budget only accrues while armed.
 * `pause()` clears the timer and banks the unconsumed remainder;
 * `resume()` re-arms with that remainder — so pause/resume cycles
 * neither extend the total active-time budget nor lose any of it.
 *
 * 日本語
 * 作動中の時間だけを予算から差し引く、非同期処理の実時間監視タイマーです。`pause()` がタイマーを解除して未使用時間を保存し、`resume()` がその残り時間で再設定します。一時停止と再開を繰り返しても、使用できる時間の合計は増減しません。
 */
class WallClockWatchdog {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private remainingMs: number;
  private armedAt = 0;
  private paused = false;
  private stopped = false;

  constructor(
    budgetMs: number,
    private readonly onFire: () => void,
  ) {
    this.remainingMs = budgetMs;
    this.arm();
  }

  pause(): void {
    if (this.stopped || this.paused || this.timer === undefined) return;
    this.paused = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    // The deadline is a setTimeout (libuv's monotonic loop clock), so the
    // elapsed-armed-time deduction must measure with the monotonic clock
    // too: Date.now() diverges on system suspend and any NTP / manual
    // clock step, corrupting the banked remainder in both directions.
    //
    // 日本語
    // 期限は setTimeout で設定し、libuv のイベントループの単調時計を使います。
    // そのため、作動中に経過した時間を差し引く際も単調時計で計測する必要があります。
    // Date.now() はシステムのサスペンドや NTP、手動の時刻補正でずれるため、
    // 保存する残り時間が不当に増えたり減ったりします。
    this.remainingMs = Math.max(
      0,
      this.remainingMs - (performance.now() - this.armedAt),
    );
  }

  resume(): void {
    if (this.stopped || !this.paused) return;
    this.paused = false;
    this.arm();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private arm(): void {
    this.armedAt = performance.now();
    this.timer = setTimeout(() => {
      this.stopped = true;
      this.timer = undefined;
      this.onFire();
    }, this.remainingMs);
    // Don't keep the event loop alive on Node — if the run resolves
    // quickly, the timer will be stopped in finally; this guards against
    // edge cases where the caller drops the promise.
    //
    // 日本語
    // Node のイベントループをタイマーだけで維持しないようにします。実行が速やかに決着すれば
    // タイマーは finally で停止しますが、呼び出し元が Promise を手放すような
    // 場合にも備えます。
    this.timer.unref?.();
  }
}

export interface WorkflowSandbox {
  /**
   * Execute the user-authored script source. The script is wrapped as an async
   * IIFE so it may use top-level `await` and `return`. Returns the script's
   * top-level return value.
   *
   * `export const meta = {...}` is extracted before parsing and exposed via
   * `getMeta()` — the script body sees the meta-stripped source.
   *
   * 日本語
   * ユーザーが作成したスクリプトのソースを実行します。トップレベルの `await` と `return` を使えるよう非同期の即時実行関数（IIFE）で包み、トップレベルの戻り値を返します。
   * `export const meta = {...}` は本文の構文解析前に取り出し、`getMeta()` から参照できるようにします。本文には meta 宣言を取り除いたソースを使います。
   */
  run(scriptSource: string): Promise<unknown>;
  /** Phase titles announced by the script in order. （スクリプトが通知したフェーズのタイトルを順に保持します。） */
  getPhases(): string[];
  /** Log lines emitted by the script in order. （スクリプトが出力したログ行を順に保持します。） */
  getLogs(): string[];
  /** Merge a nested workflow log into the parent buffer without re-emitting. （入れ子のワークフローのログを再通知せず、親のバッファーにまとめます。） */
  appendLog(line: string): void;
  /**
   * The script's `export const meta = {...}` declaration, validated and
   * extracted before the script body runs. `null` when the script omits
   * the declaration. Throws (during `run`) when the declaration is
   * present but malformed.
   *
   * 日本語
   * スクリプト本文の実行前に検証、抽出した `export const meta = {...}` 宣言です。宣言を省略すれば `null` が返ります。宣言があって形式が不正な場合は `run` の実行中に例外を送出します。
   */
  getMeta(): WorkflowMeta | null;
}

/**
 * Validate `args` without mutating it. Throws on functions, BigInts, circular
 * references, and nesting beyond `ARGS_MAX_DEPTH`. The actual sandbox `args`
 * global is built INSIDE the vm context via `JSON.parse` so it inherits
 * vm-realm prototypes — this validation just gates what we hand to JSON
 * stringification.
 *
 * 日本語
 * `args` を変更せずに検証します。関数、BigInt、循環参照、`ARGS_MAX_DEPTH` を超える入れ子には例外を送出します。この検証が決めるのは JSON 文字列化に渡せる値の範囲です。実際のグローバル変数 `args` は VM コンテキスト内の `JSON.parse` で構築するため、VM 自身のプロトタイプを継承します。
 */
function validateArgs(
  val: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): void {
  if (depth > ARGS_MAX_DEPTH) {
    throw new Error(
      `WorkflowSandbox: args exceeded max nesting depth of ${ARGS_MAX_DEPTH}`,
    );
  }
  if (val === null) return;
  const t = typeof val;
  if (t === 'function') {
    throw new Error(
      'WorkflowSandbox: args must be JSON-serializable (functions are not allowed).',
    );
  }
  if (t === 'bigint') {
    throw new Error(
      'WorkflowSandbox: args must be JSON-serializable (BigInt is not allowed — pass as string).',
    );
  }
  if (t !== 'object') return;
  const obj = val as object;
  if (seen.has(obj)) {
    throw new Error(
      'WorkflowSandbox: args must be JSON-serializable (circular reference detected).',
    );
  }
  seen.add(obj);
  if (Array.isArray(val)) {
    for (const item of val) validateArgs(item, depth + 1, seen);
  } else {
    for (const v of Object.values(val as Record<string, unknown>)) {
      validateArgs(v, depth + 1, seen);
    }
  }
}

export function createWorkflowSandbox(opts: SandboxOptions): WorkflowSandbox {
  const phases: string[] = [];
  const logs: string[] = [];

  const emitLog = (line: string): void => {
    try {
      opts.emitter?.logAppended?.(line);
    } catch (e) {
      debugLogger.warn('emitter.logAppended threw:', e);
    }
  };

  const safeLog = (msg: unknown, notify = true): void => {
    if (logs.length < MAX_LOG_LINES) {
      const line = String(msg);
      logs.push(line);
      // P4b: emit to host-side subscriber (registry). Defensive try/catch
      // because a subscriber error must not interrupt script execution
      // — the script body has no business knowing about UI plumbing.
      //
      // 日本語
      // P4b。ホスト側の購読先であるレジストリに通知します。購読先のエラーで
      // スクリプトの実行を中断しないよう、try/catch で保護します。
      // スクリプト本文が UI の内部処理を意識する必要はありません。
      if (notify) emitLog(line);
    } else if (logs.length === MAX_LOG_LINES) {
      const line = `[workflow log truncated at ${MAX_LOG_LINES} lines]`;
      logs.push(line);
      if (notify) emitLog(line);
    }
  };

  const safePhase = (title: string): void => {
    if (phases.length < MAX_PHASE_ENTRIES) {
      // Normalize before collapse/push/emit so the sandbox list and the
      // registry mirror (same rule at its boundary) compare the same value:
      // titles colliding only after ANSI/control stripping or the 200-char
      // cap previously diverged the two phase surfaces of the same run.
      //
      // 日本語
      // 重複の集約、追加、通知の前に正規化し、サンドボックスのリストと
      // レジストリ側の写しが同じ値を比較するようにします。レジストリも境界で同じ規則を適用します。
      // 以前は、ANSI シーケンスや制御文字を除いた後、または 200 文字に制限した後で初めて一致する
      // タイトルがあると、同じ実行の 2 つのフェーズ表示が食い違いました。
      const t = stripAnsiAndControl(String(title)).slice(0, 200) || 'phase';
      // R7 (wenshao): collapse consecutive identical titles so the
      // sandbox is the single source of truth for the phase list.
      // Without this, `outcome.phases` (terminal `returnDisplay` JSON)
      // carried duplicates while `entry.phases` on the registry
      // (live UI / `/workflows` detail) was deduped by the registry's
      // own `onPhaseStarted` collapse — the same run showed different
      // phase counts in the terminal output vs the live UI. The
      // `agent({phase})` wrapper already dedups (see the `__b.lastPhase()`
      // check); this brings the bare `phase()` global into the same
      // contract.
      //
      // 日本語
      // R7（wenshao）。同じタイトルが連続した場合は 1 件にまとめ、サンドボックス側の
      // フェーズリストを各表示の共通の基準にします。
      // 以前は `outcome.phases`（ターミナルの `returnDisplay` の JSON）に
      // 重複が残る一方、レジストリの `entry.phases` は、
      // ライブ UI や `/workflows` の詳細用に、レジストリ自身の
      // `onPhaseStarted` で重複をまとめていました。そのため同じ実行でも、
      // ターミナルの出力とライブ UI とでフェーズ数が異なっていました。
      // `agent({phase})` ラッパーはすでに重複を除いています（`__b.lastPhase()` の判定を参照）。
      // グローバルの `phase()` を直接呼ぶ場合にも
      // 同じ規則を適用します。
      if (phases[phases.length - 1] === t) return;
      phases.push(t);
      // P4b: emit to host-side subscriber. Same defensive try/catch as
      // safeLog — subscriber errors must not bubble into the script.
      //
      // 日本語
      // P4b。ホスト側の購読先に通知します。safeLog と同じく try/catch で保護し、
      // 購読先のエラーをスクリプトに伝播させません。
      try {
        opts.emitter?.phaseStarted?.(t);
      } catch (e) {
        debugLogger.warn('emitter.phaseStarted threw:', e);
      }
    } else if (phases.length === MAX_PHASE_ENTRIES) {
      phases.push(
        `[workflow phases truncated at ${MAX_PHASE_ENTRIES} entries]`,
      );
    }
  };

  // FIX-Round1-T6: validate args structure (functions/BigInt/circular/depth)
  // before serialising. Without this, `JSON.stringify({fn: () => {}})` silently
  // drops the function key.
  //
  // 日本語
  // FIX-Round1-T6。シリアライズ前に args の構造を検証し、関数、BigInt、循環参照、入れ子の深さを調べます。
  // これを行わず `JSON.stringify({fn: () => {}})` を実行すると、
  // 関数を値とするキーが通知もなく取り除かれます。
  if (opts.args !== undefined) validateArgs(opts.args);
  const argsJson = opts.args === undefined ? null : JSON.stringify(opts.args);

  // Unconsumed-rejection mirror bookkeeping (see `observeDispatch` in the
  // init script below). The verdict is deferred to run settlement: an entry
  // recorded at rejection-settlement time is cleared if the script still
  // consumes the promise afterwards (a delayed `await` / `.catch`), and
  // only still-uncleared entries are flushed into the run log in `run()`'s
  // `finally`. A rejection whose root the script attached a rejection
  // handler to anywhere in the chain is never mirrored — the script had a
  // chance to surface it itself. Keys are opaque ids; the bridge contract
  // only allows primitives across, so the vm side passes ids and strings.
  //
  // All four are reset at the top of `run()`: the bookkeeping is per-run,
  // and latching it for the sandbox's lifetime would let a second `run()`
  // on the same sandbox bypass the deferred-verdict design entirely (every
  // rejection would take the post-settlement immediate-mirror path).
  // Per-root mirror state. rejectionHandled: the script attached a
  // visible rejection handler — the strongest "never mirror" marker.
  // adoptedOut: a native adoption attach (await / Promise.resolve / a
  // returned thenable) consumed the root; the rejection's fate then
  // rides the (unobserved) adopting promise, so the flush defers
  // forwarded sibling entries to the adopting chain — handled there
  // they need no signal, forgotten there the escape hook provides one.
  //
  // 日本語
  // 受け取られなかった拒否を実行ログに反映するための記録です。以下の初期化スクリプトの
  // observeDispatch を参照してください。最終判断は実行が決着するまで保留します。
  // 拒否された時点で記録しても、スクリプトが後からその Promise を受け取れば
  // （後から `await` または `.catch` した場合など）、記録を消去します。
  // `run()` の finally でログに書き出すのは、その時点で消去されていないエントリだけです。
  // 拒否が生じたルートから延びるチェーンのどこかにスクリプトが拒否ハンドラーを付けた場合、
  // スクリプト自身に報告の機会があるため、実行ログへ重ねて記録しません。
  // キーには内部構造に依存しない ID を使います。ブリッジを経由できるのはプリミティブ値だけなので、
  // VM 側からは ID と文字列を渡します。
  //
  // この 4 つはすべて `run()` の冒頭でリセットします。記録は実行単位です。
  // サンドボックスの存続中ずっと状態を保持すると、同じサンドボックスの 2 回目の `run()` は
  // 判断を保留する処理を通らず、
  // すべての拒否が決着後の即時記録として扱われてしまいます。
  // ルートごとのログ記録状態です。rejectionHandled はスクリプトが監視可能な拒否ハンドラーを
  // 接続したことを示し、重ねて記録しないための最優先の印です。
  // adoptedOut は、await、Promise.resolve、戻り値の thenable など、ネイティブ側が
  // 結果を引き継いだ際に元の Promise が受領されたことを示します。その後の拒否の扱いは、
  // 直接には監視していない引き継ぎ先の Promise に委ねます。ログへの書き出し時にも、
  // 転送された兄弟エントリは引き継ぎ先で判断します。そこで処理されたものは通知不要で、
  // 処理されずに残ったものだけを専用のフックが知らせます。
  const unconsumedRoots = new Map<
    number,
    { rejectionHandled: boolean; adoptedOut: boolean }
  >();
  interface UnconsumedRejectionEntry {
    rootId: number;
    isRoot: boolean;
    dispatchFailed: boolean;
    msg: string;
  }
  const unconsumedRejections = new Map<number, UnconsumedRejectionEntry>();
  let nextUnconsumedId = 1;
  let unconsumedSettled = false;
  // Per-run dedupe keys (rootId + msg) shared by the flush and the
  // adoption-escape hook in run(): one failed dispatch fanned out into
  // N unconsumed branches is one failure and must surface as exactly
  // one log line, whichever surface reports it first (R11-11).
  //
  // 日本語
  // 実行単位の重複除去キー（rootId + msg）を、ログの書き出しと
  // run() で引き継ぎ先の拒否を拾うフックとで共有します。1 件のディスパッチの失敗が
  // 未受領の N 個の分岐に伝わっても、失敗は 1 件です。どちらが先に報告しても
  // ログに出すのは必ず 1 行にします（R11-11）。
  let mirroredEscapeKeys = new Set<string>();

  // Precise attribution: 'dispatch failed' only when the root dispatch
  // itself rejected (marked at the vm boundary), '(result not consumed)'
  // only when the root was never attached to.
  //
  // 日本語
  // 原因を正しく表示します。'dispatch failed' は元のディスパッチ自体が拒否された場合だけに使い、
  // VM 境界で付けた印で判定します。'(result not consumed)' は
  // 元の Promise に何も接続していない場合だけに使います。
  const unconsumedRejectionLine = (rec: UnconsumedRejectionEntry): string => {
    if (rec.dispatchFailed) {
      return rec.isRoot
        ? 'dispatch failed (result not consumed): ' + rec.msg
        : 'dispatch failed (rejection not handled): ' + rec.msg;
    }
    // The root WAS attached to in every shape that reaches this branch
    // (a derived node exists only because the root was attached), so
    // '(result not consumed)' contradicts the attribution contract —
    // '(rejection not handled)' matches the sibling non-root branch.
    //
    // 日本語
    // この分岐に入った時点で、元の Promise には必ず何かが接続されています。
    // 元の Promise に接続したからこそ派生ノードが存在するためです。したがって
    // '(result not consumed)' は原因の表示規則と矛盾します。ルート以外を扱うもう一方の
    // 分岐に合わせ、'(rejection not handled)' とします。
    return 'script handler failed (rejection not handled): ' + rec.msg;
  };

  // FIX-Round1-T1/T8/T14: build EVERY sandbox global inside the vm-realm
  // via the init script below. Host-realm objects (Promises returned by host
  // async functions, Error objects thrown by host code) leak the host Function
  // constructor through their prototype chains:
  //   `agent("x").constructor.constructor("return process")()` (T8, success path)
  //   `try { throw new Error } catch(e) { e.constructor.constructor(...)() }` (T1)
  // The fix is to NEVER expose a host object across the vm boundary. Instead
  // we expose a primitive bridge (functions and strings) on globalThis,
  // delete it as the first init action, and have the init script build vm-realm
  // wrappers that internally call the bridge but only return / throw vm-realm
  // values.
  const bridge = {
    argsJson,
    pushPhase: safePhase,
    pushLog: safeLog,
    lastPhase: () => phases[phases.length - 1],
    hostAgent: (
      prompt: string,
      agentOpts: WorkflowAgentOpts,
      stepId: unknown,
    ) => {
      const validatedStepId = readWorkflowStepId(stepId);
      const hostOpts = { ...agentOpts };
      delete hostOpts.stepId;
      if (validatedStepId !== undefined) hostOpts.stepId = validatedStepId;
      return opts.dispatch(prompt, hostOpts);
    },
    // Effort tiers are resolved host-side so the sandbox accepts exactly the
    // aliases `/effort` does without a second copy of the alias table. Takes
    // and returns primitives only.
    //
    // 日本語
    // 推論強度のレベルはホスト側で解決します。これにより、別名の対応表を複製せず、
    // サンドボックスが `/effort` と同じ別名を受け付けられます。
    // 入出力はプリミティブ値だけです。
    normalizeEffort: (raw: unknown): string | null =>
      typeof raw === 'string' ? (normalizeReasoningEffort(raw) ?? null) : null,
    effortTiers: REASONING_EFFORT_TIERS.join(', '),
    // A built-in tool named by its display name or a legacy alias becomes its
    // tool name, so both spellings share one resume key; any other entry comes
    // back as given for the host to judge. Used for both disallowedTools and
    // tools. Primitives only.
    //
    // 日本語
    // 組み込みツールを表示名や旧名称で指定した場合は正式なツール名に正規化するため、
    // どちらの表記でも再開キーは同じになります。それ以外の項目は入力どおりに返し、
    // ホスト側で判断します。disallowedTools と tools の両方で使い、
    // 入出力はプリミティブ値だけです。
    canonicalToolName: (raw: unknown): string | null =>
      typeof raw === 'string' ? canonicalAgentToolName(raw) : null,
    // Why a tools entry cannot name a tool to allow (a pattern, a whole MCP
    // server, exec), already stripped of control characters, or null.
    // Primitives only.
    //
    // 日本語
    // tools の項目が許可対象のツールを指定できない理由を返します。パターン、MCP サーバー全体、
    // exec などが該当します。理由から制御文字は除去済みで、該当しなければ null です。
    // 入出力はプリミティブ値だけです。
    toolAllowEntryProblem: (raw: unknown): string | null => {
      if (typeof raw !== 'string') return null;
      const problem = describeAgentToolAllowEntryProblem(raw);
      return problem === null ? null : stripAnsiAndControl(problem);
    },
    // JSON.stringify escapes only C0: strip DEL / C1 (incl. NEL) from a
    // script-controlled echo so it cannot fragment a rejection message.
    sanitizeForMessage: (raw: unknown): string =>
      typeof raw === 'string' ? stripAnsiAndControl(raw) : '',
    // PR #4947 R2 T7 (qwen-code-ci-bot): host-side log hook for reviveInRealm's
    // catch path. Mirrors the rejection-logging in settleToNullArray so an
    // operator running with debug logging can distinguish "thunk rejected"
    // (settleToNullArray.warn) from "thunk resolved to a non-JSON-serializable
    // value" (this warn). Receives only primitive strings/numbers — the bridge
    // contract forbids host objects crossing back to the script.
    //
    // 日本語
    // PR #4947 R2 T7（qwen-code-ci-bot）。reviveInRealm の catch 経路に使うホスト側のログフックです。
    // settleToNullArray で拒否を記録する処理と対応させることで、
    // デバッグログを有効にした運用者が、関数自体が拒否された場合
    // （settleToNullArray.warn）と、関数は成功したが値を JSON に変換できない場合
    // （この警告）を区別できます。受け取るのはプリミティブな文字列と数値だけです。
    // ブリッジの仕様では、ホストのオブジェクトをスクリプトに渡しません。
    logRevivalFailure: (idx: number, reason: string): void => {
      debugLogger.warn(
        `Workflow result revival failed at index ${idx}: ${reason}; ` +
          `slot set to null (non-JSON-serializable thunk return).`,
      );
    },
    // --- Unconsumed-rejection mirror bookkeeping ---
    //
    // 日本語
    // ── 未受領の拒否を実行ログに反映するための記録 ──
    wfRegisterRoot: (): number => {
      const id = nextUnconsumedId++;
      unconsumedRoots.set(id, { rejectionHandled: false, adoptedOut: false });
      return id;
    },
    wfMarkRejectionHandled: (rootId: number): void => {
      const root = unconsumedRoots.get(rootId);
      if (root) root.rejectionHandled = true;
    },
    wfIsRootHandled: (rootId: number): boolean =>
      unconsumedRoots.get(rootId)?.rejectionHandled === true,
    wfMarkAdopted: (rootId: number): void => {
      const root = unconsumedRoots.get(rootId);
      if (root) root.adoptedOut = true;
    },
    runId: opts.runId ?? '',
    wfReportUnconsumed: (
      rootId: number,
      isRoot: boolean,
      dispatchFailed: boolean,
      msg: string,
    ): number => {
      if (unconsumedSettled) {
        // Post-settlement rejection: the script can no longer consume it
        // (the run's finally already flushed), so mirror it immediately.
        //
        // 日本語
        // 実行の決着後に届いた拒否は、スクリプトが後から受け取る余地がありません。
        // 実行の finally での書き出しは済んでいるので、直ちにログに記録します。
        const rec: UnconsumedRejectionEntry = {
          rootId,
          isRoot,
          dispatchFailed,
          msg,
        };
        const rootState = unconsumedRoots.get(rootId);
        if (
          !rootState?.rejectionHandled &&
          !(dispatchFailed && rootState?.adoptedOut)
        ) {
          safeLog(unconsumedRejectionLine(rec));
        }
        return 0;
      }
      const id = nextUnconsumedId++;
      unconsumedRejections.set(id, { rootId, isRoot, dispatchFailed, msg });
      return id;
    },
    wfClearUnconsumed: (id: number): void => {
      unconsumedRejections.delete(id);
    },
    // R10-1: teardown discrimination cannot key on the error name alone.
    // The dominant in-flight cancellation path (controller.abort() →
    // subagent returns terminateMode=CANCELLED → runSingleDispatch throws
    // a PLAIN Error) never produces an 'AbortError', so the mirror would
    // log a spurious dispatch failure for a correctly-cancelled run. Once
    // the run's abort signal has fired, the run is already settling as
    // cancelled / timed-out — every rejection still crossing the boundary
    // is teardown noise regardless of its shape.
    //
    // 日本語
    // R10-1。後始末による拒否かどうかはエラー名だけでは判別できません。
    // よくある処理中のキャンセルでは、controller.abort() が呼ばれ、
    // サブエージェントが terminateMode=CANCELLED を返し、runSingleDispatch が
    // 通常の Error を送出します。'AbortError' は生成されないので、名前しか見ないと
    // 正しくキャンセルされた実行をディスパッチ失敗として誤記録します。
    // 実行の中止シグナルが発火した時点で、実行はすでにキャンセルまたはタイムアウトとして
    // 決着しつつあります。それ以降に境界を越えて届く拒否は、
    // 形式にかかわらず後始末に伴うものです。
    isRunAborted: (): boolean => opts.abortOnTimeout?.signal.aborted === true,
    // The truthy flags distinguish "injected" from "default stub" inside the
    // init script without leaking the host function itself when not used.
    //
    // 日本語
    // 真と評価されるフラグにより、初期化スクリプト内で注入済みの実装と既定のスタブを識別します。
    // 使わない場合にホストの関数自体を公開せずに済みます。
    hasParallel: !!opts.parallel,
    hasPipeline: !!opts.pipeline,
    hasWorkflow: !!opts.workflow,
    hasBudget: !!opts.budget,
    hostParallel: opts.parallel,
    hostPipeline: opts.pipeline,
    batchLimit: WORKFLOW_BATCH_LIMIT,
    describeOversizedBatch,
    hostWorkflow: (
      ref: string | { scriptPath: string },
      args: unknown,
      stepId: unknown,
    ) => {
      const validated = readWorkflowStepId(stepId);
      return validated === undefined
        ? opts.workflow!(ref, args)
        : opts.workflow!(ref, args, validated);
    },
    budgetTotal: opts.budget ? opts.budget.total : null,
    hostBudgetSpent: opts.budget ? opts.budget.spent.bind(opts.budget) : null,
    hostBudgetRemaining: opts.budget
      ? opts.budget.remaining.bind(opts.budget)
      : null,
  };

  // T22 (PR #4732 R2): sever the host Object.prototype on both the
  // bridge AND the sandboxGlobals container. Without this,
  // `globalThis.constructor.constructor("return process")()` inside the
  // sandbox reaches the host Object → host Function → host process,
  // bypassing every other vm-realm hardening measure in this file.
  // PoC confirmed leak prior to fix; regression covered by
  // "globalThis.constructor cannot reach host process".
  Object.setPrototypeOf(bridge, null);
  const sandboxGlobals: { __workflowBridge: typeof bridge } = Object.assign(
    Object.create(null) as { __workflowBridge: typeof bridge },
    { __workflowBridge: bridge },
  );
  const ctx = vm.createContext(sandboxGlobals);

  // FIX-D + FIX-Round1: build Math, Date, args, all async/sync globals,
  // and the console object entirely inside the vm-realm. After this init
  // script completes, `globalThis.__workflowBridge` is deleted so the user
  // script cannot reach it.
  vm.runInContext(
    `(() => {
      const __b = globalThis.__workflowBridge;
      delete globalThis.__workflowBridge;

      // --- Math (vm-realm, random throws) ---
      const realMath = Math;
      const safeMath = Object.create(null);
      for (const k of Object.getOwnPropertyNames(realMath)) {
        if (k === 'random' || k === 'constructor') continue;
        safeMath[k] = realMath[k];
      }
      safeMath.random = () => {
        throw new Error(
          'Math.random() is unavailable in workflow scripts (breaks resume). ' +
          'For N independent samples, include the index in the agent label or prompt.'
        );
      };
      globalThis.Math = safeMath;

      // --- Date (vm-realm function that throws on any access) ---
      const dateMsg = 'Date.now() / new Date() are unavailable in workflow ' +
        'scripts (breaks resume). Stamp results after the workflow returns, ' +
        'or pass timestamps via args.';
      const safeDate = function Date() { throw new Error(dateMsg); };
      safeDate.now = () => { throw new Error(dateMsg); };
      safeDate.UTC = () => { throw new Error(dateMsg); };
      safeDate.parse = () => { throw new Error(dateMsg); };
      Object.setPrototypeOf(safeDate, null);
      Object.defineProperty(safeDate, 'constructor', {
        value: undefined, writable: false, configurable: false,
      });
      globalThis.Date = safeDate;

      // --- args (parsed via vm-realm JSON → vm-realm objects/arrays) ---
      // FIX-Round1-T2: vm-realm arrays keep their vm-realm Array.prototype,
      // so for...of, .map, .forEach, spread, destructuring all work — and
      // their inherited methods' constructors are vm-realm Function, which
      // cannot reach host process.
      globalThis.args = __b.argsJson === null ? undefined : JSON.parse(__b.argsJson);

      // --- Wrap a host async function so it returns a vm-realm Promise ---
      // FIX-Round1-T1/T8/T14: success and failure both cross the boundary
      // as vm-realm values: resolve with the host's value (a primitive
      // string for dispatch; vm-realm arrays for parallel/pipeline because
      // those wrappers will produce vm-realm results); reject with a
      // freshly-constructed vm-realm Error so e.constructor.constructor
      // stays in the vm realm.
      // Dispatch promises are ObservedPromise instances (a vm-realm
      // Promise subclass). Its then override marks the result consumed
      // and re-attaches the teardown observer to the derived promise, so
      // script-derived chains (agent(...).then(...), await, and the
      // ELEMENTS of static-combinator aggregates — everything that
      // funnels through then) stay observed at every depth. The
      // AGGREGATES of Promise.all/race/any are built by the native
      // statics and never pass through the observed then, so those
      // statics are wrapped explicitly below (observeAggregate).
      // Without this, a correctly-cancelled run holding a pending derived
      // chain fired a process-level unhandledRejection even though the
      // bare dispatch promise was observed.
      //
      // Unconsumed rejections of an observed node are recorded through
      // the bridge and mirrored into the run log at run settlement (a
      // later consumption clears the record first) — a dispatch refused
      // at the entry gate (budget / agent cap) or failing mid-run reaches
      // no other surface, so without the mirror the failure leaves no
      // log, alarm, or telemetry.
      function mapDispatchError(hostErr) {
        var msg;
        try {
          msg = (hostErr && hostErr.message != null)
            ? String(hostErr.message)
            : String(hostErr);
        } catch (e) {
          msg = '[unserializable rejection value]';
        }
        const vmErr = new Error(msg);
        // Teardown discrimination at the host boundary — before the error
        // is flattened into a vm-realm Error. Two shapes count as
        // teardown: an error NAMED 'AbortError' (the scheduler's
        // abortError() DOMException), and ANY rejection that crosses
        // after the run's abort signal has fired — the dominant
        // cancellation path rejects with a plain Error ('did not complete
        // (terminate mode: CANCELLED).'), which a name-only match would
        // mirror as a spurious dispatch failure on a correctly-cancelled
        // run. Matching the name here (rather than the message text)
        // still suppresses teardown noise without swallowing genuine
        // failures whose message merely contains 'aborted' (e.g. a
        // network-layer 'connection aborted by peer').
        var isAbort = false;
        try {
          isAbort = !!(hostErr && hostErr.name === 'AbortError');
        } catch (e) {
          isAbort = false;
        }
        if (isAbort || __b.isRunAborted()) vmErr.__wfAbort = true;
        var isRunFailure = false;
        try {
          isRunFailure = !!(hostErr && (
            hostErr.__wfRunFailure === true ||
            hostErr.name === 'WorkflowBudgetExceededError' ||
            hostErr.name === 'WorkflowAgentCapExceededError'
          ));
        } catch (e) {
          isRunFailure = false;
        }
        if (isRunFailure) vmErr.__wfRunFailure = true;
        vmErr.__wfDispatchFailed = true;
        return vmErr;
      }
      function readFlag(value, name) {
        try {
          return !!(value && value[name]);
        } catch (e) {
          return false;
        }
      }
      function observeDispatch(promise) {
        // Direct native-then call: routing through ObservedPromise.then
        // would mark the promise consumed and recurse the observer. The
        // observer body must be exception-safe on ANY rejection value:
        // a script handler can throw an exotic value (a message getter
        // that throws, a Proxy with throwing traps), and an observer
        // killed mid-body would turn the very rejection it watches into
        // a process-level unhandledRejection — the exact failure class
        // the observer exists to remove.
        Promise.prototype.then.call(promise, undefined, function (err) {
          if (promise.__wfConsumed) return;
          // R11-30: also suppress on the run-level abort state, not just
          // the rejection's own marker — a wrapped Promise.any aggregate
          // rejects with a natively built AggregateError that carries
          // neither marker, so teardown rejections of a correctly-
          // cancelled run would still be mirrored when it is unconsumed.
          if (readFlag(err, '__wfAbort') || __b.isRunAborted()) return;
          var dispatchFailed = readFlag(err, '__wfDispatchFailed');
          var errors = null;
          try {
            if (err && Array.isArray(err.errors)) errors = err.errors;
          } catch (e) {
            errors = null;
          }
          if (!dispatchFailed && errors) {
            // R11-4: Promise.any rejects with a fresh vm-realm
            // AggregateError carrying no flags; the element errors are
            // reachable on .errors with their markers preserved. Derive
            // the attribution from the causes instead of blaming the
            // script for a dispatch failure.
            for (var i = 0; i < errors.length; i++) {
              if (readFlag(errors[i], '__wfDispatchFailed')) {
                dispatchFailed = true;
                break;
              }
            }
          }
          // R11-15: cross-root suppression — aggregate roots track
          // rejectionHandled independently of their elements' roots, so
          // a forwarded dispatch failure whose originating element root
          // the script already handled must not mirror from the
          // aggregate. The element rootId is stamped in vmAsync;
          // Promise.all/race forward the element's own reason,
          // Promise.any surfaces them on .errors.
          try {
            var sourceIds = [];
            if (err && err.__wfRootId) {
              sourceIds.push(err.__wfRootId);
            } else if (errors) {
              for (var j = 0; j < errors.length; j++) {
                if (errors[j] && errors[j].__wfRootId) {
                  sourceIds.push(errors[j].__wfRootId);
                }
              }
            }
            for (var k = 0; k < sourceIds.length; k++) {
              if (
                sourceIds[k] !== promise.__wfRootId &&
                __b.wfIsRootHandled(sourceIds[k])
              ) {
                return;
              }
            }
          } catch (e) {
            // A throwing exotic value must not kill the observer; fall
            // through and mirror conservatively.
          }
          var msg;
          try {
            msg = String(err && err.message != null ? err.message : err);
          } catch (e) {
            msg = '[unserializable rejection value]';
          }
          promise.__wfUnconsumedId = __b.wfReportUnconsumed(
            promise.__wfRootId,
            promise.__wfIsRoot === true,
            dispatchFailed,
            msg,
          );
        });
      }
      // R11-3: await / Promise.resolve / returning a thenable from a
      // handler adopts an ObservedPromise through this then with the
      // adopting promise's capability (resolve, reject) pair — native
      // functions, indistinguishable from real handlers by arity. They
      // are detected by the native toString signature. Adoption
      // CONSUMES the result (a delayed adoption clears a recorded
      // verdict exactly like a delayed await) but is NOT a rejection
      // handler: the rejection transfers into the adopting promise —
      // typically an async wrapper's implicit promise, which is a plain
      // vm-realm Promise the mirror cannot observe. Marking adoption as
      // handling would silently disarm the mirror for the forgotten-
      // await failure class; the run-level escape hook in the host
      // surfaces those escapes instead. Bound script functions also
      // stringify as native code; misreading one as adoption only
      // forgoes the rejectionHandled marking, never native semantics.
      function isAdoptionAttach(handler) {
        try {
          return (
            typeof handler === 'function' &&
            Function.prototype.toString
              .call(handler)
              .indexOf('[native code]') !== -1
          );
        } catch (e) {
          return false;
        }
      }
      class ObservedPromise extends Promise {
        then(onFulfilled, onRejected) {
          // R11-26: introspect the handler BEFORE any state mutation.
          // The read is guarded because a script-supplied handler can
          // be exotic (a revoked Proxy wrapping a function, a throwing
          // accessor) — an unguarded read made .then() throw
          // synchronously, something native then never does, leaving
          // the promise marked consumed with no handler attached.
          var rethrows = false;
          try {
            rethrows = !!(onRejected && onRejected.__wfRethrows);
          } catch (e) {
            rethrows = false;
          }
          this.__wfConsumed = true;
          // An attached rejection handler means the script can surface the
          // root rejection itself; the mirror stays silent for it. The
          // finally override below routes through this then with marked
          // rethrow combinators — those re-raise the rejection instead of
          // handling it, so they must NOT set the flag (marking them
          // handled would silently drop a fire-and-forget
          // agent(...).finally(...) failure). Adoption attaches count
          // as consumption only, never handling (see isAdoptionAttach):
          // they mark adoptedOut so forwarded sibling entries defer to
          // the adopting chain / escape hook instead of mirroring.
          if (isAdoptionAttach(onRejected)) {
            __b.wfMarkAdopted(this.__wfRootId);
          } else if (typeof onRejected === 'function' && !rethrows) {
            __b.wfMarkRejectionHandled(this.__wfRootId);
          }
          // A delayed consumption clears a verdict recorded at
          // rejection-settlement time, so a late-but-real await is not
          // misreported as unconsumed.
          if (this.__wfUnconsumedId !== undefined) {
            __b.wfClearUnconsumed(this.__wfUnconsumedId);
            this.__wfUnconsumedId = undefined;
          }
          const derived = super.then(onFulfilled, onRejected);
          derived.__wfRootId = this.__wfRootId;
          observeDispatch(derived);
          return derived;
        }
        finally(onFinally) {
          // Native Promise.prototype.finally calls the observed then with
          // two function combinators, indistinguishable there from a real
          // then(f, g) — which would mark the root rejection handled even
          // though finally rethrows it. Implement finally through the
          // observed then with an explicitly-marked rethrow combinator so
          // the mirror stays armed for finally-only chains.
          if (typeof onFinally !== 'function') {
            return this.then(undefined, undefined);
          }
          const onRethrow = function (err) {
            return Promise.resolve(onFinally()).then(function () {
              throw err;
            });
          };
          onRethrow.__wfRethrows = true;
          return this.then(
            function (value) {
              return Promise.resolve(onFinally()).then(function () {
                return value;
              });
            },
            onRethrow,
          );
        }
      }
      // --- Static combinators: observe the aggregate promise ---
      // Promise.all/race/any build their aggregate via the native static;
      // it never passes through the observed then, so a fire-and-forget
      // aggregate holding a failed dispatch would escape the run-log
      // mirror. While the run is live the host's adoption-escape hook
      // (R11-3) still catches and mirrors the process-level
      // unhandledRejection — a round-14 A/B confirmed that hook, not
      // this wrap, is the live-run backstop — but only with the coarse
      // '(rejection not handled)' wording, and once the run's hook is
      // detached nothing in the sandbox catches the escape. R14-A:
      // wrapping the statics gives each aggregate its own observer, so
      // consumption tracking works through the aggregate's own observed
      // then (await / .catch / .then marks it handled) and the mirror
      // itself classifies the rejection; the elements still funnel
      // through the then override via the native static's internal
      // attach, so they stay marked consumed.
      function observeAggregate(nativeAggregate) {
        const rootId = __b.wfRegisterRoot();
        const observed = new ObservedPromise(function (resolve, reject) {
          Promise.prototype.then.call(nativeAggregate, resolve, reject);
        });
        observed.__wfRootId = rootId;
        observed.__wfIsRoot = true;
        observeDispatch(observed);
        return observed;
      }
      const nativePromiseAll = Promise.all;
      const nativePromiseRace = Promise.race;
      const nativePromiseAny = Promise.any;
      // R11-16: a static called on a script-defined Promise subclass
      // must honor the species contract and return a subclass instance,
      // so non-default receivers bypass observation (their elements
      // still funnel through the observed then, and a fire-and-forget
      // dispatch failure escaping such an aggregate is still caught by
      // the host's adoption-escape hook via its stamped markers).
      Promise.all = function (items) {
        if (this !== Promise) return nativePromiseAll.call(this, items);
        return observeAggregate(nativePromiseAll.call(this, items));
      };
      Promise.race = function (items) {
        if (this !== Promise) return nativePromiseRace.call(this, items);
        return observeAggregate(nativePromiseRace.call(this, items));
      };
      Promise.any = function (items) {
        if (this !== Promise) return nativePromiseAny.call(this, items);
        return observeAggregate(nativePromiseAny.call(this, items));
      };
      function vmAsync(hostFn) {
        return function (...vmArgs) {
          const rootId = __b.wfRegisterRoot();
          const p = new ObservedPromise(function (resolve, reject) {
            function rejectMapped(hostErr) {
              const vmErr = mapDispatchError(hostErr);
              // Stamp the originating root and run BEFORE the error can
              // be forwarded into aggregate promises: the observer's
              // cross-root suppression (R11-15) reads __wfRootId and
              // the host's adoption-escape hook (R11-3) attributes by
              // __wfRunId.
              try {
                vmErr.__wfRootId = rootId;
                vmErr.__wfRunId = __b.runId;
              } catch (e) {}
              reject(vmErr);
            }
            try {
              const hostPromise = hostFn.apply(null, vmArgs);
              hostPromise.then(
                function (value) { resolve(value); },
                rejectMapped
              );
            } catch (hostErr) {
              rejectMapped(hostErr);
            }
          });
          p.__wfRootId = rootId;
          p.__wfIsRoot = true;
          observeDispatch(p);
          return p;
        };
      }

      // --- phase / log ---
      globalThis.phase = function phase(title) {
        __b.pushPhase(String(title));
      };
      globalThis.log = function log(msg) {
        __b.pushLog(msg);
      };

      // --- console (object with hardened methods, all in vm-realm) ---
      const safeConsole = Object.create(null);
      safeConsole.log = function () {
        const parts = [];
        for (let i = 0; i < arguments.length; i++) parts.push(String(arguments[i]));
        __b.pushLog(parts.join(' '));
      };
      safeConsole.warn = safeConsole.log;
      safeConsole.error = safeConsole.log;
      globalThis.console = safeConsole;

      // --- agent (with runtime allowlist + named throws, all vm-realm) ---
      // FIX-Round1-T13: throw on any opts key not in the allowlist — catches
      // typos like { scema: ... } that previously slipped through the
      // [key:string]: unknown index signature.
      const KNOWN_AGENT_OPTS = ['stepId', 'label', 'phase', 'schema', 'model', 'effort', 'isolation', 'agentType', 'stallMs', 'workingDir', 'disallowedTools', 'tools'];
      globalThis.agent = vmAsync(function (prompt, agentOpts) {
        agentOpts = agentOpts || {};
        const keys = Object.keys(agentOpts);
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          if (KNOWN_AGENT_OPTS.indexOf(k) === -1) {
            throw new Error(
              "agent({" + k + "}): unknown option. " +
              "Known options are: " + KNOWN_AGENT_OPTS.join(', ') + "."
            );
          }
        }
        // P3: schema + model + agentType + isolation are all wired through
        // createProductionDispatch → SubagentManager.createAgentHeadless.
        // The dispatch surfaces descriptive errors for "agent type not found",
        // "isolation:'remote' is not available in this build", parent-dirty
        // refuse, worktree creation failures, schemas refused before dispatch,
        // and structured_output contract violations (no valid result after
        // the failed submissions it names).
        if (
          agentOpts.isolation !== undefined &&
          agentOpts.isolation !== 'worktree' &&
          agentOpts.isolation !== 'remote'
        ) {
          throw new Error(
            "agent({isolation: '" + agentOpts.isolation + "'}): unknown isolation mode. " +
            "Known modes are: 'worktree', 'remote'."
          );
        }
        // NOTE: this init script is a host-side template literal — no
        // backticks anywhere below, in code or comments.
        //
        // A non-number stallMs is silently dropped downstream and the
        // default watchdog applies, contradicting "0 disables the watchdog"
        // — refuse it loudly like the other option gates.
        if (agentOpts.stallMs !== undefined && (typeof agentOpts.stallMs !== 'number' || !Number.isFinite(agentOpts.stallMs))) {
          throw new Error("agent({stallMs}): must be a finite number of milliseconds (0 disables the watchdog).");
        }
        // workingDir pins the agent to a worktree the CALLER already owns;
        // isolation creates and reaps one. Asking for both is a contradiction
        // about who owns the directory's lifetime, so name it here rather than
        // silently letting one win.
        if (agentOpts.workingDir !== undefined) {
          if (typeof agentOpts.workingDir !== 'string' || agentOpts.workingDir.trim().length === 0) {
            throw new Error(
              "agent({workingDir}): must be a non-empty string naming an existing " +
              "git worktree of this repository."
            );
          }
          if (agentOpts.isolation !== undefined) {
            throw new Error(
              "agent({workingDir, isolation}): incompatible options. workingDir " +
              "pins the agent to a worktree you already own; isolation creates " +
              "a fresh one and removes it afterwards. Pass one."
            );
          }
        }
        // SECURITY (P3 R2 self-review): user-script-controlled agentOpts
        // cross the vm/host boundary verbatim via vmAsync's hostFn.apply.
        // A Proxy / inherited-getter / non-plain object in agentOpts.schema
        // would let host-side code (SyntheticOutputTool constructor + AJV
        // compile) trigger user-controlled trap handlers that execute with
        // the host realm's full surface. Revive agentOpts through JSON
        // round-trip BEFORE crossing so the host only ever sees vm-realm
        // plain objects with vm-realm prototypes. Same mechanism that
        // makes args + parallel/pipeline results safe.
        var safeOpts;
        try {
          safeOpts = JSON.parse(JSON.stringify(agentOpts));
        } catch (e) {
          throw new Error(
            "agent() opts contain a non-JSON-serializable value: " +
            String(e && e.message != null ? e.message : e)
          );
        }
        // effort, disallowedTools and tools are validated on the REVIVED
        // copy: that is the object the host dispatch and the resume key see,
        // so a getter cannot show one value here and hand another to the
        // dispatch. All three are normalized in place (an effort alias becomes
        // its tier; a tool list has built-in display names mapped to tool
        // names and is sorted and de-duplicated) so equivalent spellings share
        // one resume key.
        if (safeOpts.effort !== undefined) {
          var tier = __b.normalizeEffort(safeOpts.effort);
          if (tier === null) {
            throw new Error(
              "agent({effort}): unknown effort tier " + __b.sanitizeForMessage(JSON.stringify(safeOpts.effort)) + ". " +
              "Known tiers are: " + __b.effortTiers + "."
            );
          }
          safeOpts.effort = tier;
        }
        if (safeOpts.disallowedTools !== undefined) {
          var denied = safeOpts.disallowedTools;
          if (
            !Array.isArray(denied) ||
            denied.some(function (name) {
              return typeof name !== 'string' || name.length === 0 || name !== name.trim();
            })
          ) {
            throw new Error(
              "agent({disallowedTools}): must be an array of non-empty tool-name strings " +
              "without surrounding whitespace, e.g. ['run_shell_command', 'write_file']."
            );
          }
          var uniqueDenied = [];
          for (var d = 0; d < denied.length; d++) {
            var deniedName = __b.canonicalToolName(denied[d]);
            if (uniqueDenied.indexOf(deniedName) === -1) uniqueDenied.push(deniedName);
          }
          uniqueDenied.sort();
          if (uniqueDenied.length === 0) {
            delete safeOpts.disallowedTools;
          } else {
            safeOpts.disallowedTools = uniqueDenied;
          }
        }
        // An empty allowlist would leave the agent nothing to call, so unlike
        // an empty deny list it is refused rather than dropped.
        if (safeOpts.tools !== undefined) {
          var allowed = safeOpts.tools;
          if (
            !Array.isArray(allowed) ||
            allowed.length === 0 ||
            allowed.some(function (name) {
              return typeof name !== 'string' || name.length === 0 || name !== name.trim();
            })
          ) {
            throw new Error(
              "agent({tools}): must be a non-empty array of tool-name strings " +
              "without surrounding whitespace, e.g. ['run_shell_command', 'read_file']. " +
              "Omit tools to keep every tool."
            );
          }
          var uniqueAllowed = [];
          for (var a = 0; a < allowed.length; a++) {
            var problem = __b.toolAllowEntryProblem(allowed[a]);
            if (problem !== null) {
              throw new Error("agent({tools}): " + problem);
            }
            var allowedName = __b.canonicalToolName(allowed[a]);
            if (uniqueAllowed.indexOf(allowedName) === -1) uniqueAllowed.push(allowedName);
          }
          uniqueAllowed.sort();
          safeOpts.tools = uniqueAllowed;
        }
        // The phase is recorded only once every option gate above has passed,
        // so a call its options rejected leaves no phase that dispatched
        // nothing.
        if (typeof agentOpts.phase === 'string' && agentOpts.phase.length > 0) {
          if (__b.lastPhase() !== agentOpts.phase) {
            __b.pushPhase(agentOpts.phase);
          }
        }
        // SECURITY (PR #4947 R1 wenshao, extended for P3): vmAsync's resolve
        // path is verbatim (no re-wrap of resolved values). Host-realm
        // strings cross the boundary harmlessly because primitives have no
        // prototype identity. But P3's schema-mode dispatch returns the
        // validated structured_output args as a host-realm OBJECT --
        // handing that to the script reopens the T1/T8/T14 escape:
        // result.constructor.constructor("return process")() would walk
        // the host Object.prototype chain to the host Function
        // constructor. Per-call JSON revival inside this vm runInContext
        // block makes the returned object carry vm-realm prototypes (same
        // mechanism as parallel/pipeline reviveInRealm and the args
        // global revival). The fallback to null on a non-serializable
        // resolve mirrors the errors-as-data convention parallel/pipeline
        // already use for individual slot failures.
        // R3 review (wenshao T3 [Suggestion]): the null fallback below is
        // a SECURITY backstop, not a contract path. In schema mode the
        // host return is the validated args of a structured_output tool
        // call -- LLM tool_call payloads are always JSON-serializable
        // (the model sends them through the OpenAI tool-call protocol
        // which serializes through JSON itself) and SyntheticOutputTool's
        // AJV validation runs over the parsed JSON, so a non-serializable
        // host return is unreachable in production schema mode. The
        // sentinel preserves the errors-as-data convention parallel /
        // pipeline already use for individual slot failures, and stays as
        // residual defense for any future dispatch path whose return
        // value isn't a tool_call payload. logRevivalFailure surfaces
        // the actionable detail (slot 0 + the error string) to operators
        // so a real trigger in production isn't silent.
        return __b.hostAgent(prompt, safeOpts, safeOpts.stepId).then(function (value) {
          if (value === null || typeof value !== 'object') {
            return value;
          }
          try {
            return JSON.parse(JSON.stringify(value));
          } catch (e) {
            __b.logRevivalFailure(0, String(e && e.message != null ? e.message : e));
            return null;
          }
        });
      });

      // --- parallel / pipeline ---
      // SECURITY (PR #4732 P2): the host impl resolves with a HOST-realm array.
      // vmAsync's resolve path is verbatim (it does NOT re-wrap resolved
      // values), so handing that host array to the script would reopen the
      // T1/T8/T14 escape: result.constructor.constructor('return process')()
      // walks the host Array.prototype chain to the host Function constructor.
      // We revive the array INSIDE the vm realm with JSON.parse(JSON.stringify)
      // -- the same mechanism that makes the args global safe (see the args
      // revival above) -- so the value the script sees has vm-realm prototypes
      // whose constructors can't reach host process. Agent results are JSON
      // strings (and null slots), so the round-trip is lossless for P2.
      //
      // EAD-1 (P2 self-review): revive PER-ELEMENT, not the whole array in one
      // JSON.stringify. A single slot whose VALUE is non-serializable (a thunk
      // that returns a BigInt or a circular object) must become null at its
      // index -- it must NOT throw on the whole array and destroy every sibling
      // result, which would defeat errors-as-data for return values. The outer
      // [] is built in-realm here, so the result keeps vm-realm prototypes.
      //
      // SECURITY (PR #4947 R1 wenshao): reviveInRealm MUST remain inside this
      // vm init runInContext block. JSON, Array, Object here are vm-realm
      // globals; extracting this function to a host-side utility (e.g. a
      // shared utils/jsonRevive.ts) would resolve those references against
      // the HOST realm, silently reopening the T1/T8/T14 escape that the
      // revival is designed to prevent. The textual identity to a host-side
      // util is exactly the trap.
      function reviveInRealm(hostArr) {
        const out = [];
        for (let i = 0; i < hostArr.length; i++) {
          try {
            out[i] = JSON.parse(JSON.stringify(hostArr[i]));
          } catch (e) {
            // Cross to host realm for debug logging. The bridge function
            // accepts only primitive strings/numbers; the error message is
            // coerced to a String here so no vm-realm Error object crosses.
            __b.logRevivalFailure(i, String(e?.message ?? e));
            out[i] = null;
          }
        }
        return out;
      }
      if (__b.hasParallel) {
        const callParallel = vmAsync(function (thunks) {
          return __b.hostParallel(thunks);
        });
        globalThis.parallel = function parallel(thunks) {
          return callParallel(thunks).then(reviveInRealm);
        };
      } else {
        globalThis.parallel = function parallel() {
          return new Promise(function (_, reject) {
            reject(new Error(
              'parallel() is unavailable: this sandbox was created without a ' +
              'parallel implementation. The orchestrator injects one; a bare ' +
              'sandbox has no concurrent-dispatch capability.'
            ));
          });
        };
      }
      if (__b.hasPipeline) {
        const callPipeline = vmAsync(function (items) {
          // Refuse before copying an oversized stage list; the host checks
          // the final list again.
          if (arguments.length - 1 > __b.batchLimit) {
            throw new Error(
              __b.describeOversizedBatch('pipeline() stages', arguments.length - 1)
            );
          }
          const stages = [];
          for (let i = 1; i < arguments.length; i++) stages.push(arguments[i]);
          return __b.hostPipeline.apply(null, [items].concat(stages));
        });
        globalThis.pipeline = function pipeline() {
          return callPipeline.apply(null, arguments).then(reviveInRealm);
        };
      } else {
        globalThis.pipeline = function pipeline() {
          return new Promise(function (_, reject) {
            reject(new Error(
              'pipeline() is unavailable: this sandbox was created without a ' +
              'pipeline implementation. The orchestrator injects one; a bare ' +
              'sandbox has no staggered multi-stage capability.'
            ));
          });
        };
      }
      // --- workflow (nested, single-level) ---
      // Mirrors agent(): args cross vm→host verbatim (safe direction), the
      // single result is revived back into the vm realm via JSON round-trip
      // (same T1/T8/T14 escape defense as agent / parallel / pipeline). The
      // host impl resolves a saved workflow and runs it sharing this run's
      // agent-count cap + token budget. When __b.hasWorkflow is false, the
      // sandbox is either bare (no resolver wired) OR is itself a nested
      // workflow — in both cases workflow() must throw, which is how the
      // single-level nesting limit is enforced (a nested sandbox is created
      // without a workflow impl, so its workflow() lands in the else branch).
      if (__b.hasWorkflow) {
        const callWorkflow = vmAsync(function (nameOrRef, wfArgs, wfOpts) {
          if (wfOpts !== undefined && (wfOpts === null || typeof wfOpts !== 'object' || Array.isArray(wfOpts) || Object.keys(wfOpts).some(function (key) { return key !== 'stepId'; }))) {
            throw new Error('workflow() options must be an object containing only stepId.');
          }
          const stepId = wfOpts === undefined ? undefined : wfOpts.stepId;
          // Sanitize args through a JSON round-trip BEFORE crossing so the
          // host only ever sees vm-realm plain objects (same defense as
          // agent()'s safeOpts). nameOrRef may be a string or {scriptPath}.
          var safeRef;
          var safeArgs;
          try {
            safeRef = nameOrRef === undefined
              ? undefined
              : JSON.parse(JSON.stringify(nameOrRef));
            safeArgs = wfArgs === undefined
              ? undefined
              : JSON.parse(JSON.stringify(wfArgs));
          } catch (e) {
            throw new Error(
              'workflow() received a non-JSON-serializable argument: ' +
              String(e && e.message != null ? e.message : e)
            );
          }
          return __b.hostWorkflow(safeRef, safeArgs, stepId).then(function (value) {
            if (value === null || typeof value !== 'object') {
              return value;
            }
            try {
              return JSON.parse(JSON.stringify(value));
            } catch (e) {
              __b.logRevivalFailure(0, String(e && e.message != null ? e.message : e));
              return null;
            }
          });
        });
        globalThis.workflow = function workflow(nameOrRef, wfArgs, wfOpts) {
          return callWorkflow(nameOrRef, wfArgs, wfOpts);
        };
      } else {
        globalThis.workflow = function workflow() {
          return new Promise(function (_, reject) {
            reject(new Error(
              "workflow() is unavailable here. Either this sandbox was created " +
              "without a saved-workflow resolver, or this script is already " +
              "running as a nested workflow — workflow() nesting is limited to " +
              "a single level (a workflow cannot call another workflow that " +
              "itself calls workflow())."
            ));
          });
        };
      }

      // --- budget ---
      const safeBudget = Object.create(null);
      Object.defineProperty(safeBudget, 'total', {
        value: __b.budgetTotal,
        writable: false, configurable: false,
      });
      if (__b.hasBudget) {
        Object.defineProperty(safeBudget, 'spent', {
          value: function spent() { return __b.hostBudgetSpent(); },
          writable: false, configurable: false,
        });
        Object.defineProperty(safeBudget, 'remaining', {
          value: function remaining() { return __b.hostBudgetRemaining(); },
          writable: false, configurable: false,
        });
      } else {
        Object.defineProperty(safeBudget, 'spent', {
          value: function spent() {
            throw new Error(
              'budget.spent() is not supported in P1. Token tracking is scheduled for P5.'
            );
          },
          writable: false, configurable: false,
        });
        Object.defineProperty(safeBudget, 'remaining', {
          value: function remaining() {
            throw new Error(
              'budget.remaining() is not supported in P1. Token tracking is scheduled for P5.'
            );
          },
          writable: false, configurable: false,
        });
      }
      globalThis.budget = safeBudget;
    })();`,
    ctx,
    { filename: 'workflow-sandbox-init.js' },
  );

  const maxWallClockMs = resolveMaxWallClockMs(opts);

  // Flush still-unconsumed rejection entries into the run log. Called from
  // `run()`'s finally: the one-macrotask yield lets rejection observers
  // queued behind the script's settlement microtasks land before the
  // verdict. When no dispatch root was ever registered the yield is skipped
  // — dispatch-free runs keep their settlement free of timer dependencies
  // (load-bearing for fake-timer tests of the wall-clock backstop).
  //
  // 日本語
  // まだ受領されていない拒否のエントリを実行ログへ書き出します。
  // `run()` の finally から呼び出し、マクロタスク 1 回分だけ制御を譲ります。
  // スクリプトが決着するマイクロタスクより後ろに並んだ拒否監視処理が、
  // 最終判断の前に実行されるようにするためです。ディスパッチのルートを一度も
  // 登録していなければ制御を譲らずに決着し、タイマーに依存しません。
  // これは疑似タイマーで実時間の監視を確認するテストに必要です。
  const flushUnconsumedRejections = async (): Promise<void> => {
    unconsumedSettled = true;
    if (nextUnconsumedId === 1) return;
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    for (const rec of unconsumedRejections.values()) {
      // Contract: a rejection whose root the script attached a
      // rejection handler to anywhere in the chain is never mirrored —
      // regardless of attribution (R11-14). A forwarded dispatch
      // rejection whose root was adopted out defers to the adopting
      // chain too (see unconsumedRoots): handled there it needs no
      // signal, forgotten there the escape hook provides it, deduped
      // by the shared key below.
      //
      // 日本語
      // ログに記録する条件です。拒否のルートから続くチェーンのどこかに
      // スクリプトが拒否ハンドラーを接続していれば、原因の分類にかかわらず
      // 転記しません（R11-14）。ディスパッチの拒否が転送され、元の結果を別の
      // Promise が引き継いだ場合も、引き継ぎ先のチェーンの判断に従います。
      // unconsumedRoots を参照してください。そこで処理したものには通知は不要で、
      // 未処理のものは専用のフックが報告します。以下の共通キーを使って
      // 重複を除きます。
      const rootState = unconsumedRoots.get(rec.rootId);
      if (rootState?.rejectionHandled) {
        continue;
      }
      if (rec.dispatchFailed && rootState?.adoptedOut) {
        continue;
      }
      const key = rec.rootId + '\u0000' + rec.msg;
      if (mirroredEscapeKeys.has(key)) continue;
      mirroredEscapeKeys.add(key);
      safeLog(unconsumedRejectionLine(rec));
    }
    // Clear after flushing so a subsequent flush (a reused sandbox's next
    // run) does not re-log entries this run already reported.
    //
    // 日本語
    // 書き出し後は状態を消去し、同じサンドボックスの次の実行で再び書き出しても、
    // 今回すでに報告したエントリをもう一度ログに出さないようにします。
    unconsumedRejections.clear();
  };

  // R11-3: adoption (await / Promise.resolve / returning a thenable
  // from a handler) forwards a root rejection into the adopting
  // promise — typically an async wrapper's implicit promise, a plain
  // vm-realm Promise the mirror cannot observe. When the script never
  // handles that promise, Node fires a process-level
  // 'unhandledRejection' carrying the marked vm-realm error; this hook
  // mirrors those escapes into the run log while the run is live, so a
  // forgotten dispatch failure no longer loses its only log / alarm /
  // telemetry surface. Roots whose rejection the script handled stay
  // silent here too (the contract keys on the root, same as the flush).
  // The hook is installed per run() and matches only this run's stamped
  // rejections, so concurrent runs don't log into each other. Known
  // limits: a rejection landing after this run's flush (a fire-and-
  // forget dispatch outliving the run) escapes as before, and the event
  // itself cannot be cancelled from inside the sandbox — a host with
  // its own unhandledRejection listener still observes it.
  //
  // 日本語
  // 実行が続いている間、このフックは未処理の拒否を実行ログに反映します。
  // これにより、ディスパッチの失敗が見落とされ、ログ、アラーム、テレメトリのすべてから
  // 消えることを防ぎます。ルートの拒否をスクリプトが処理した場合はここでも報告しません。
  // 書き出し時と同じく、ルートの状態で判断する規則です。
  // フックは run() ごとに取り付け、その実行の印が付いた拒否だけを照合するので、
  // 並行する別の実行のログに紛れ込みません。
  const hookRunId = opts.runId ?? '';
  const adoptionEscapeHook = (
    reason: unknown,
    _promise: Promise<unknown>,
  ): void => {
    try {
      if (!reason || typeof reason !== 'object') return;
      const marked = reason as {
        __wfDispatchFailed?: unknown;
        __wfRunId?: unknown;
        __wfRootId?: unknown;
        message?: unknown;
      };
      if (marked.__wfDispatchFailed !== true) return;
      if (String(marked.__wfRunId ?? '') !== hookRunId) return;
      const rootId =
        typeof marked.__wfRootId === 'number' ? marked.__wfRootId : undefined;
      if (
        rootId !== undefined &&
        unconsumedRoots.get(rootId)?.rejectionHandled
      ) {
        return;
      }
      let msg: string;
      try {
        msg = marked.message != null ? String(marked.message) : String(reason);
      } catch {
        msg = '[unserializable rejection value]';
      }
      const key = String(rootId ?? '') + '\u0000' + msg;
      if (mirroredEscapeKeys.has(key)) return;
      mirroredEscapeKeys.add(key);
      safeLog('dispatch failed (rejection not handled): ' + msg);
    } catch (e) {
      debugLogger.warn('adoptionEscapeHook failed:', e);
    }
  };

  let extractedMeta: WorkflowMeta | null = null;
  return {
    async run(scriptSource: string): Promise<unknown> {
      // R10-7: the unconsumed-rejection bookkeeping is per-run. Reset it
      // here (not just in flush) so a second run() on the same sandbox
      // starts from the same clean slate as a fresh sandbox — otherwise
      // the first run's flush latches unconsumedSettled for the sandbox's
      // lifetime and every later rejection takes the immediate-mirror
      // path, bypassing the deferred verdict.
      //
      // 日本語
      // R10-7。未受領の拒否の記録は実行単位です。書き出し時だけでなく、
      // ここでもリセットします。同じサンドボックスで 2 回目に run() を呼んだ場合も、
      // 新しいサンドボックスと同じ初期状態から開始するためです。
      // そうしないと、最初の書き出しで unconsumedSettled が設定されたままとなり、
      // 以後の拒否はすべて即時にログへ記録され、
      // 判断を保留する処理を通らなくなります。
      unconsumedSettled = false;
      unconsumedRoots.clear();
      unconsumedRejections.clear();
      nextUnconsumedId = 1;
      mirroredEscapeKeys = new Set();

      let watchdog: WallClockWatchdog | undefined;
      let stopWatchingState: (() => void) | undefined;
      let rearmWatchdogOnAbort: (() => void) | undefined;
      let settleOnAbort: (() => void) | undefined;
      let wallClockFired = false;
      process.on('unhandledRejection', adoptionEscapeHook);
      try {
        // P4: extract `export const meta = {...}` once before the body runs.
        // The stripped source is what the vm executes; the meta object is
        // surfaced via `getMeta()` after the run (or after a malformed-meta
        // throw, in which case the caller's catch block sees a clear error).
        //
        // Compilation goes through the same exported helper the pre-launch
        // gate calls. Sharing the function is the whole point: a gate that
        // compiled the script even slightly differently from the run would
        // wave through something that then fails after the run is registered,
        // which is the failure the gate exists to prevent.
        //
        // 日本語
        // P4。本文を実行する前に `export const meta = {...}` を 1 回だけ抽出します。
        // VM が実行するのは宣言を除去したソースです。メタデータに関する情報は
        // 実行後に `getMeta()` を通じて参照でき、形式が不正な場合は例外を送出して
        // 呼び出し元の catch ブロックに明確なエラーを伝えます。
        //
        // コンパイルには、起動前判定が使うものと同じ公開ヘルパーを通します。
        // 関数を共有すること自体が重要です。判定と実行とでコンパイルの内容が
        // わずかでも異なると、実行の登録後に失敗するスクリプトを起動前判定が
        // 通してしまいます。これこそが起動前判定で
        // 防ぎたい失敗です。
        const { script, meta } = compileWorkflowScript(scriptSource);
        extractedMeta = meta;
        // A run cancelled before its script started must not start it: the
        // registry pre-registers the run and shares this controller, so a
        // user cancel can land before `run()` is entered.
        //
        // 日本語
        // スクリプトの開始前にキャンセルされた実行は、スクリプトを開始してはいけません。
        // レジストリは先に実行を登録し、このコントローラーを共有するため、
        // `run()` に入る前にユーザーのキャンセルが届くことがあります。
        if (opts.abortOnTimeout?.signal.aborted) {
          throw workflowCancelledError();
        }
        // 30s sync wall-clock cap inside vm — covers `while(true){}` style
        // synchronous loops only. Once the IIFE hits its first `await`,
        // `runInContext` returns and this timer is disarmed.
        //
        // 日本語
        // VM 内の同期処理に適用する実経過時間の上限は 30 秒です。
        const runOpts: vm.RunningScriptOptions = {
          timeout: WORKFLOW_SYNC_EVALUATION_TIMEOUT_MS,
        };
        const result = script.runInContext(ctx, runOpts) as Promise<unknown>;

        // T23 (PR #4732 R2): async wall-clock cap covers everything past the
        // first await — `return new Promise(() => {})`, async infinite loops,
        // hung network calls — none of which the vm timeout or future P5
        // budget can stop (a 0-token hang spends no budget). Permanent
        // defense-in-depth; default 30 min, env-tunable.
        //
        // 日本語
        // T23（PR #4732 R2）。最初の await より後の処理には、非同期の実経過時間の上限を適用します。
        // この保護は継続して適用します。既定は 30 分で、環境変数で調整できます。
        const timeoutPromise = new Promise<never>((_, reject) => {
          watchdog = new WallClockWatchdog(maxWallClockMs, () => {
            // T40 (PR #4732 R4): abort linked controller BEFORE rejecting so
            // in-flight subagents see the cancellation and stop. Order
            // matters: rejecting first then aborting would race the
            // caller's finally block. The abort arm below must let this
            // abort through untouched — a timeout is not a cancellation,
            // and it has to be reported as the timeout it is.
            //
            // 日本語
            // T40（PR #4732 R4）。拒否する前に連動するコントローラーを中止し、
            // 実行中のサブエージェントがキャンセルを検出して停止できるようにします。
            // 先に拒否してから中止すると、呼び出し元の finally ブロックと競合するため、
            // 順序が重要です。後続の中止処理は、この中止をそのまま伝える必要があります。
            // タイムアウトとユーザーによるキャンセルは区別し、
            // タイムアウトが原因なら、そのとおり報告します。
            wallClockFired = true;
            opts.abortOnTimeout?.abort();
            reject(
              new Error(
                `Workflow execution exceeded ${maxWallClockMs} ms of active time (paused time is not counted). ` +
                  'Override via SandboxOptions.maxWallClockMs or QWEN_CODE_MAX_WORKFLOW_SECONDS env var.',
              ),
            );
          });
        });
        // Pause-aware watchdog: suspend only while the scheduler is
        // `paused` — once truly idle, the run must neither burn budget it
        // will need after resume nor be killed mid-pause (resume would
        // then be impossible). During `pausing` the backstop stays armed:
        // an in-flight dispatch is typically still executing real work.
        // Known edge: an in-flight dispatch parked on a tool approval
        // waits on the user, not on real work, yet still burns budget
        // until it is answered — see the `scheduler` option docs.
        // Note the suspension assumes the script is idle while paused
        // (blocked at a dispatch gate); ungated script awaits still run
        // and are not covered by the backstop until resume. Once the run
        // is aborted the watchdog must stay armed: a draining in-flight
        // dispatch can still land a `pausing` → `paused` transition after
        // the abort, and re-suspending would orphan a hung script.
        //
        // 日本語
        // 一時停止に対応する監視タイマーです。停止するのはスケジューラーの状態が
        // `paused` になった間だけです。実際にアイドル状態になったら再開後に必要な予算を消費せず、
        // 一時停止中に実行を打ち切ることも避けます。終了すると再開できなくなるためです。
        // 一方、`pausing` の間は監視を続けます。
        // この状態では、進行中のディスパッチが通常まだ実作業を行っているためです。
        // 既知の例外として、ディスパッチがツールの承認待ちの場合は
        // 実作業でなくユーザーの応答を待っていますが、承認が返るまで予算を消費します。
        // `scheduler` オプションの説明を参照してください。
        // 実行が中止された後も、監視タイマーは作動状態を保ちます。後始末中のディスパッチが
        // 中止後に `pausing` から `paused` へ移行する場合があり、
        // 再び監視を止めると応答しないスクリプトが取り残されるためです。
        const aborted = (): boolean =>
          opts.abortOnTimeout?.signal.aborted === true;
        stopWatchingState = opts.scheduler?.onStateChange(({ state }) => {
          if (state === 'paused' && !aborted()) watchdog?.pause();
          else watchdog?.resume();
        });
        // A nested sandbox created while the scheduler is ALREADY `paused`
        // never receives a `paused` transition (the subscription only sees
        // future transitions), so seed the current state — otherwise the
        // watchdog stays armed and kills the nested run mid-pause.
        //
        // 日本語
        // スケジューラーがすでに `paused` のときに作成した入れ子のサンドボックスには、
        // `paused` に移った通知が届きません。購読で分かるのは以後の状態遷移だけなので、
        // 初期化時には現在の状態を読み取ります。そうしないと監視タイマーが動いたままとなり、
        // 一時停止中に入れ子の実行を終了させてしまいます。
        if (opts.scheduler?.snapshot().state === 'paused' && !aborted()) {
          watchdog?.pause();
        }
        // Belt to the abort arm's braces below: `registry.cancel()` aborts
        // this controller, but `abortPending()` emits no state transition,
        // so a pause-suspended watchdog would otherwise stay suspended.
        // Re-arm it with the banked remainder so the wall clock keeps
        // bounding the run independently of the abort arm.
        //
        // 日本語
        // 後述の中止処理とは別の備えです。`registry.cancel()` はこのコントローラーを中止しますが、
        // `abortPending()` は状態遷移を通知しないので、一時停止中に止めた監視タイマーが
        // そのまま再開されないことがあります。
        // そこで保存していた残り時間で再設定し、中止処理とは独立に
        // 実経過時間でも実行を制限し続けます。
        rearmWatchdogOnAbort = (): void => watchdog?.resume();
        opts.abortOnTimeout?.signal.addEventListener(
          'abort',
          rearmWatchdogOnAbort,
          { once: true },
        );
        // Cancellation settles the run now, not when the wall clock runs
        // out. Without this arm a script that is not currently blocked on a
        // dispatch — sitting in ungated `await`s, or simply hung — keeps the
        // run open until the banked remainder of the clock expires, and the
        // user watches a cancelled run refuse to end. The script's own
        // promise is left to settle by itself: its dispatches see the
        // aborted signal and reject, so its `finally` blocks still run, and
        // `Promise.race` keeps a handler attached so that later rejection
        // is never an unhandled one.
        //
        // 日本語
        // キャンセル時には、実時間の予算が切れるのを待たずに実行を直ちに決着させます。
        // スクリプト自身の Promise は独立して決着するようにします。
        // スクリプトのディスパッチは中止済みシグナルを認識して
        // 拒否されるため、スクリプトが持つ `finally` ブロックは実行されます。
        // `Promise.race` はハンドラーを接続したままにするので、後から発生する拒否も
        // 未処理にはなりません。
        const abortPromise = new Promise<never>((_, reject) => {
          const signal = opts.abortOnTimeout?.signal;
          if (!signal) return;
          settleOnAbort = (): void => {
            // The watchdog aborts the controller itself on the way to
            // rejecting with the timeout; that abort is not a cancellation.
            //
            // 日本語
            // 監視タイマーはタイムアウトとして拒否する過程で、自らコントローラーを中止します。
            // この中止はキャンセルとしては扱いません。
            if (!wallClockFired) reject(workflowCancelledError());
          };
          signal.addEventListener('abort', settleOnAbort, { once: true });
        });
        return await Promise.race([result, timeoutPromise, abortPromise]);
      } finally {
        if (rearmWatchdogOnAbort) {
          opts.abortOnTimeout?.signal.removeEventListener(
            'abort',
            rearmWatchdogOnAbort,
          );
        }
        if (settleOnAbort) {
          opts.abortOnTimeout?.signal.removeEventListener(
            'abort',
            settleOnAbort,
          );
        }
        stopWatchingState?.();
        watchdog?.stop();
        // R11-10: the flush shares the finally that wraps the ENTIRE
        // run body, so a synchronous throw before the race — most
        // notably runInContext's 30s sync vm timeout, which precedes
        // it — still surfaces already-queued mirror entries instead of
        // discarding them with the per-run sandbox.
        //
        // 日本語
        // R11-10。ログの書き出しを、実行本体全体を囲む finally に置きます。
        // これにより、競合する Promise を待つ前に同期的に例外が起きても、
        // 特にそれより先に実行する runInContext で VM の 30 秒の同期タイムアウトが起きても、
        // すでにキューにあるログ用エントリは報告され、
        // 実行ごとのサンドボックスとともに捨てられることはありません。
        await flushUnconsumedRejections();
        process.off('unhandledRejection', adoptionEscapeHook);
      }
    },
    getPhases: () => [...phases],
    getLogs: () => [...logs],
    appendLog: (line: string) => safeLog(line, false),
    getMeta: () => extractedMeta,
  };
}
