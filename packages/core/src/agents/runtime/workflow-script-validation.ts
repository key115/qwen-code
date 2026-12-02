/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { parse } from 'acorn';
import type { Node } from 'acorn';
import { simple } from 'acorn-walk';

/**
 * A script that compiles but uses syntax a workflow cannot run, or that the
 * check could not read. Raised before the body executes, so callers can refuse
 * the script without the hint for ordinary syntax errors.
 *
 * 日本語
 * コンパイルできても、ワークフローで実行できない構文を使うか、検査で解析できなかったスクリプトに対するエラーです。本体の実行前に投げるため、呼び出し元は通常の構文エラー向けの案内を付けずに拒否できます。
 */
export class WorkflowUnsupportedSyntaxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkflowUnsupportedSyntaxError';
  }
}

/**
 * Refuse a wrapped workflow body that contains a dynamic `import()` anywhere
 * in its syntax tree. V8 only fails such a call when it is reached, which is
 * after any earlier agent() calls have already been dispatched, so the check
 * runs on the parsed tree instead of waiting for execution.
 *
 * `wrappedSource` must be the exact text V8 compiled: the wrapper adds one
 * line ahead of the author's first line, which is taken off the reported
 * line number. A parse or walk failure is thrown, never waved through.
 *
 * 日本語
 * ラップしたワークフロー本体の構文木に動的 import() が一箇所でもあれば拒否します。V8 はその箇所の実行時に失敗するため、実行を待つと先行する agent() がすでに起動しています。そこで解析済みの構文木を検査します。
 * wrappedSource は V8 がコンパイルしたテキストそのものである必要があります。ラッパーが元の一行目より前に一行加えるため、報告する行番号からその一行を引きます。解析や走査に失敗した場合も、通過させず例外を投げます。
 */
export function assertNoDynamicImport(wrappedSource: string): void {
  let first: Node | undefined;
  try {
    const ast = parse(wrappedSource, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      locations: true,
    });
    simple(ast, {
      ImportExpression(node) {
        if (!first || node.start < first.start) first = node;
      },
    });
  } catch (error) {
    const err = error as { message?: unknown; loc?: { line: number } };
    const message = String(err.message).replace(/ \(\d+:\d+\)$/, '');
    const line = err.loc ? `line ${err.loc.line - 1}: ` : '';
    throw new WorkflowUnsupportedSyntaxError(
      `${line}the script could not be checked for unsupported syntax: ${message}`,
    );
  }
  if (!first) return;
  throw new WorkflowUnsupportedSyntaxError(
    `line ${first.loc!.start.line - 1}: dynamic import() is not supported in ` +
      'workflow scripts, so the script was refused before it ran. A workflow ' +
      'cannot load modules; do file, network, or package work inside an ' +
      'agent() call and use the result it returns.',
  );
}
