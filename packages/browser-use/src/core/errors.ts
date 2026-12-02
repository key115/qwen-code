/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Browser Use ランタイムで発生する例外を、モデル（LLM）に返す
// 安定したエラーコード付きの BrowserRuntimeError（定義は src/bridge/errors.ts）へ変換する。
// - invalidArguments: zod による引数検証失敗を INVALID_ARGUMENT に変換する。
// - staleSessionError: カーネルリセット等でセッションが無効化されたときのエラーを作る。
// - sanitizeOperationError: Playwright が投げた任意の例外を分類してコードを付ける。
// 主な呼び出し元: src/playwright/playwright-runtime.ts の dispatch 処理、
// src/playwright/playwright-session.ts、src/sdk/context.ts、src/playwright/playwright-core-loader.ts。
import type { ZodError } from 'zod';
import { BrowserRuntimeError } from '../bridge/index.js';

// 【補足】bridge 側の定義を再エクスポートし、core 配下の利用者がここだけを import すればよいようにしている。
// `type RuntimeErrorCode` は型のみのエクスポート（TypeScript 固有。実行時には消える）。
export { BrowserRuntimeError, type RuntimeErrorCode } from '../bridge/index.js';

// 【補足】zod の検証エラー（ZodError）を INVALID_ARGUMENT に変換する。
// メッセージには先頭 3 件の issue だけを各 200 文字以内で要約し、全件は details.issues に入れる。
// keypress / dom_cua.type はモデルが誤った引数形式で呼びがちなため、正しい呼び方のヒントを付け足す。
export function invalidArguments(
  method: string,
  error: ZodError,
): BrowserRuntimeError {
  const issues = error.issues.map((issue) => ({
    code: issue.code,
    path: issue.path.join('.'),
    message: issue.message,
  }));
  const summary = issues
    .slice(0, 3)
    .map(({ path, message }) =>
      `${path || 'options'}: ${message}`.slice(0, 200),
    )
    .join('; ');
  const hint =
    method === 'cua.keypress' || method === 'dom_cua.keypress'
      ? ` Use ${method}({ keys: ["Enter"] }); a chord uses an array such as ["Control", "a"].`
      : method === 'dom_cua.type'
        ? ' Use dom_cua.click({ node_id }) followed by dom_cua.type({ text }) to type at the current focus.'
        : '';
  return new BrowserRuntimeError(
    'INVALID_ARGUMENT',
    `Invalid arguments for ${method}: ${summary}.${hint}`,
    { issues },
  );
}

// 【補足】ランタイムのセッションが無効（古い）になったときのエラー。
// 例: Node REPL カーネルのリセット後に古いタブハンドルを使った場合など。
export function staleSessionError(): BrowserRuntimeError {
  return new BrowserRuntimeError(
    'STALE_BROWSER_SESSION',
    'This Browser Use session is stale; initialize Browser Use and claim the tab again',
  );
}

// 【補足】Playwright 操作中に発生した任意の例外（unknown 型）を、エラーコード付きの
// BrowserRuntimeError に分類・変換する。src/playwright/playwright-runtime.ts の
// dispatch の catch 節から呼ばれる。分類の優先順位:
//   1. 既に BrowserRuntimeError ならそのまま返す
//   2. error.name が TimeoutError → OPERATION_TIMEOUT
//   3. 1 行目のテキストで判定（evaluate チャネル以外のみ）:
//      crashed → STALE_TAB / strict mode violation → LOCATOR_NOT_UNIQUE /
//      closed 系 → STALE_TAB / frame was detached → INVALID_LOCATOR
//   4. いずれにも該当しなければ OPERATION_FAILED
// セキュリティ上の意図: ページ側のスクリプトが任意のエラーメッセージを投げてコードを偽装
// できないよう、ページ由来になり得るテキストでは分類しない（fail closed）。
export function sanitizeOperationError(
  method: string,
  error: unknown,
): BrowserRuntimeError {
  if (error instanceof BrowserRuntimeError) return error;

  const rawMessage = operationErrorMessage(error);
  const message = rawMessage
    ? `${method} failed: ${rawMessage}`
    : `${method} failed`;
  // Playwright prefixes every client error with the API name
  // ("locator.fill: ..."); classify on the failure text, not the call site.
  //
  // 日本語
  // Playwright はクライアント側のエラーすべての先頭に API 名（"locator.fill: ..."）を付ける。
  // 呼び出し箇所ではなく、その後ろの失敗テキストで分類する。
  // 【補足】`?.[0]` はオプショナルチェーン（マッチしなければ undefined）。Java の Optional に近い。
  const apiName = /^[a-zA-Z][\w$]*(?:\.[\w$]+)*:\s/.exec(rawMessage)?.[0];
  const failure = rawMessage.slice(apiName?.length ?? 0);
  // Only TimeoutError carries its name across Playwright's client boundary
  // in the pinned playwright-core; a closed target arrives as a plain Error,
  // so tab-gone is decided by the dispatcher from the tab's own state before
  // this classifier runs. The name decides before any text is read.
  //
  // 日本語
  // 固定バージョンの playwright-core では、Playwright のクライアント境界を越えて名前（name）が
  // 保持されるのは TimeoutError だけである。閉じたターゲットは普通の Error として届くため、
  // 「タブが消えた」判定はこの分類器が動く前にディスパッチャがタブ自身の状態から行う。
  // テキストを読む前に、まず名前で判定する。
  const name = error instanceof Error ? error.name : '';
  if (name === 'TimeoutError')
    return new BrowserRuntimeError('OPERATION_TIMEOUT', message);
  // Playwright renders its own failure as the first line of the message.
  // Later lines quote page content (appended log tails, selectors), and a
  // page-thrown Error arrives behind an "Error: " wrapper — neither may pick
  // the code, so text phrases match only at the start of the first line.
  //
  // 日本語
  // Playwright は自身の失敗内容をメッセージの 1 行目に出力する。2 行目以降はページ内容
  // （追記されたログ末尾やセレクター）を引用しており、ページが投げた Error は "Error: " で
  // 包まれて届く。どちらにもエラーコードを決めさせてはならないので、テキストのフレーズは
  // 1 行目の先頭でのみ照合する。
  const firstLine = failure.split('\n', 1)[0] ?? '';
  // Page code runs only on Playwright's evaluate channel, so text arriving
  // under an evaluate apiName is page-controlled whether it is wrapped (a
  // page-thrown Error renders as "Error: message") or not (a page-thrown
  // primitive arrives verbatim). Every text phrase therefore fails closed to
  // OPERATION_FAILED there; the phrase stays visible in the message.
  //
  // 日本語
  // ページのコードは Playwright の evaluate チャネル上でしか実行されない。したがって evaluate
  // の apiName で届いたテキストは、包まれていても（ページが投げた Error は "Error: message"
  // と表示される）、包まれていなくても（ページが投げたプリミティブ値はそのまま届く）、
  // ページが制御できる内容である。そのため evaluate 上ではどのフレーズも OPERATION_FAILED に
  // 倒す（fail closed）。フレーズ自体はメッセージ内にそのまま残る。
  const pageChannel = apiName !== undefined && /evaluate/i.test(apiName);
  if (!pageChannel && /^(?:target|page) crashed/i.test(firstLine))
    return new BrowserRuntimeError('STALE_TAB', message);
  // A genuine strict-mode failure crosses CDP as the raw exception
  // description, so Playwright's own phrase sits behind an "Error: " layer —
  // the same rendering a page-thrown Error produces, so the wrapped form
  // cannot classify on the evaluate channel either.
  //
  // 日本語
  // 本物の strict mode 違反（ロケーターが複数要素に一致）は、CDP を生の例外説明文として
  // 越えてくるため、Playwright 自身のフレーズが "Error: " の層の後ろに来る。これはページが
  // 投げた Error と同じ表示形式なので、包まれた形式は evaluate チャネル上では分類できない。
  if (
    !pageChannel &&
    /^(?:Error: )?strict mode violation: .* resolved to \d+ elements:/i.test(
      firstLine,
    )
  )
    return new BrowserRuntimeError('LOCATOR_NOT_UNIQUE', message);
  if (
    !pageChannel &&
    /^(?:target (?:page|context|browser).*closed|page has been closed|no tab with id)/i.test(
      firstLine,
    )
  )
    return new BrowserRuntimeError('STALE_TAB', message);
  if (!pageChannel && /^frame was detached/i.test(firstLine))
    return new BrowserRuntimeError('INVALID_LOCATOR', message);
  return new BrowserRuntimeError('OPERATION_FAILED', message);
}

// 【補足】unknown 型の例外からメッセージ文字列を安全に取り出す（Error 以外でも message
// プロパティが文字列なら採用）。前後空白を除き、最大 4000 文字に切り詰める。
// JS では Error 以外の値（文字列やオブジェクト）も throw できるため、このような防御が必要。
export function operationErrorMessage(error: unknown): string {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'object' &&
          error !== null &&
          'message' in error &&
          typeof error.message === 'string'
        ? error.message
        : '';
  return message.trim().slice(0, 4_000);
}
