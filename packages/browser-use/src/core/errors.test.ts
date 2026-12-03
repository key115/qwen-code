/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';

import { invalidArguments, sanitizeOperationError } from './errors.js';
import { commandSchemas } from './schemas.js';

// 【補足】このファイルの役割: src/core/errors.ts の 2 つの変換関数を検証する。
//   - invalidArguments(): zod の検証エラーを、モデル（LLM）が読んで直せる INVALID_ARGUMENT メッセージにする
//   - sanitizeOperationError(): Playwright 操作中の例外を、安定したエラーコード（STALE_TAB 等）に分類する
// 後者の要点はセキュリティ: ページ側の JavaScript は任意のエラーメッセージを投げられるため、
// ページが制御しうるテキスト（evaluate チャネル、2 行目以降、"Error: " で包まれた文）でコードを
// 偽装できないこと（fail closed＝迷ったら OPERATION_FAILED に倒す）を多数のケースで確認する。
// 呼び出し元は src/playwright/playwright-runtime.ts の dispatch 処理など。

// 【補足】モデルに返す引数エラーの文面を検証する。
describe('model-facing argument errors', () => {
  // 【補足】keys に配列ではなく文字列を渡した場合: メッセージにフィールド名と zod の指摘文、
  // 正しい呼び方の例（keys: ["Enter"]）が含まれ、入力値そのもの（'private input'）は含まれないこと。
  // 入力値をエコーしないのは、パスワード等の機微な文字列をログやモデル応答に漏らさないため。
  it('includes the field, expected type and keypress usage without echoing its value', () => {
    const result = commandSchemas['cua.keypress'].safeParse({
      tabId: 'tab-1',
      keys: 'private input',
    });
    expect(result.success).toBe(false);
    if (result.success) throw new Error('Expected invalid keys');

    const error = invalidArguments('cua.keypress', result.error);
    // invalidArguments republishes Zod's own sentence behind the field prefix,
    // so take the sentence from the error instead of restating it: what this
    // module owes the model is the named field plus the library's complaint,
    // whichever wording the installed Zod major uses.
    //
    // 日本語
    // invalidArguments は Zod 自身の文をフィールド名の接頭辞の後ろにそのまま載せ直すので、文面を
    // テスト側で書き直さずエラーから取り出して使う。このモジュールがモデルに対して負う責務は
    // 「フィールド名」と「ライブラリの指摘内容」であり、インストールされた Zod のメジャー版が
    // どんな言い回しを使っていても構わない。
    const [issue] = result.error.issues;
    expect(error.message).toContain(`keys: ${issue.message}`);
    expect(error.message).toContain('cua.keypress({ keys: ["Enter"] })');
    expect(error.message).not.toContain('private input');
    expect(error.details).toMatchObject({
      issues: [
        { code: 'invalid_type', path: 'keys', message: expect.any(String) },
      ],
    });
  });

  // 【補足】非常に長い未知のキー（'unknown' × 1000）を渡しても、メッセージは 400 文字未満に抑えられ
  // （各 issue を 200 文字で切り詰め）、それでも「click でフォーカスしてから type する」案内が残ること。
  it('bounds validation output while retaining the focus-based typing guidance', () => {
    const result = commandSchemas['dom_cua.type'].safeParse({
      tabId: 'tab-1',
      text: 'hello',
      ['unknown'.repeat(1_000)]: true,
    });
    expect(result.success).toBe(false);
    if (result.success) throw new Error('Expected unknown field');

    const error = invalidArguments('dom_cua.type', result.error);
    expect(error.message.length).toBeLessThan(400);
    // Same rule, and the same trap: "Unrecognized key" is Zod's phrasing too.
    // The offending key in the text is what proves the unknown-key issue reached
    // the model; `details.issues` keeps the code and the path.
    //
    // 日本語
    // 同じ規則で、同じ落とし穴がある: "Unrecognized key" も Zod の言い回しである。
    // 未知キーの指摘がモデルに届いたことを証明するのは、文中に現れる問題のキー名そのものだ。
    // コードとパスは `details.issues` が保持している。
    expect(error.message).toContain('unknownunknownunknown');
    expect(error.message).toContain('dom_cua.click({ node_id })');
    expect(error.message).toContain('dom_cua.type({ text })');
  });
});

// 【補足】sanitizeOperationError() のエラーコード分類を検証する。
describe('operation error classification', () => {
  // 【補足】Playwright がメッセージ先頭に付ける API 名（"locator.fill: " など）ではなく、その後ろの失敗テキストで
  // 分類すること。TimeoutError は OPERATION_TIMEOUT、strict mode 違反（"Error: " で包まれていても）は
  // LOCATOR_NOT_UNIQUE、それ以外は OPERATION_FAILED。
  it('classifies the failure text rather than the Playwright API prefix', () => {
    expect(
      sanitizeOperationError(
        'locator.fill',
        new Error('locator.fill: Element is not an <input> element'),
      ),
    ).toMatchObject({ code: 'OPERATION_FAILED' });
    const timeout = new Error('locator.click: Timeout 5000ms exceeded');
    timeout.name = 'TimeoutError';
    expect(sanitizeOperationError('locator.click', timeout)).toMatchObject({
      code: 'OPERATION_TIMEOUT',
    });
    // A genuine strict-mode violation crosses CDP as the raw exception
    // description, so Playwright's phrase sits behind an "Error: " layer.
    // 本物の strict mode 違反は CDP を生の例外説明文として越えてくるので、Playwright のフレーズは "Error: " の層の後ろに来る。
    expect(
      sanitizeOperationError(
        'locator.click',
        new Error(
          "locator.click: Error: strict mode violation: locator('button') resolved to 2 elements:",
        ),
      ),
    ).toMatchObject({ code: 'LOCATOR_NOT_UNIQUE' });
    expect(
      sanitizeOperationError(
        'locator.click',
        new Error(
          "strict mode violation: locator('button') resolved to 2 elements:",
        ),
      ),
    ).toMatchObject({ code: 'LOCATOR_NOT_UNIQUE' });
  });

  // 【補足】evaluate 以外のチャネルでの本物のロケーター失敗（frame was detached）は INVALID_LOCATOR に分類されること。
  it('keeps classifying genuine locator failures', () => {
    expect(
      sanitizeOperationError(
        'locator.waitFor',
        new Error('locator.waitFor: frame was detached'),
      ),
    ).toMatchObject({ code: 'INVALID_LOCATOR' });
  });

  // 【補足】タブ／ページのクラッシュ（Target crashed / Page crashed）は STALE_TAB（タブが使えなくなった）に分類されること。
  // 末尾にセレクターを含むブラウザーログが付いていても同様。
  it('reports a crashed target as STALE_TAB', () => {
    expect(
      sanitizeOperationError('locator.click', new Error('Target crashed ')),
    ).toMatchObject({ code: 'STALE_TAB' });
    expect(
      sanitizeOperationError('tab.screenshot', new Error('Page crashed')),
    ).toMatchObject({ code: 'STALE_TAB' });
    // ...even when the appended browser log quotes a selector.
    // ……追記されたブラウザーログがセレクターを引用している場合でも同様。
    expect(
      sanitizeOperationError(
        'locator.click',
        new Error('Target crashed {"method":"DOM.querySelector"}'),
      ),
    ).toMatchObject({ code: 'STALE_TAB' });
  });

  // 【補足】ターゲットが閉じられた場合、エラー名ではなくテキストで STALE_TAB と判定すること。
  // ただし evaluate チャネルでは同じ文面でも OPERATION_FAILED に倒すこと。
  it('classifies a closed target from its text, never from a client name', () => {
    // playwright-core's client-side TargetClosedError extends a base that
    // never assigns `name` (only TimeoutError does), so a closed target
    // arrives as a plain Error. Off the evaluate channel the message still
    // classifies it; on the evaluate channel text fails closed and the
    // dispatcher decides tab-gone from the tab's own state instead.
    //
    // 日本語
    // playwright-core のクライアント側 TargetClosedError は、`name` を設定しない基底クラスを継承している
    // （name を設定するのは TimeoutError だけ）。そのため閉じたターゲットは普通の Error として届く。
    // evaluate 以外のチャネルではメッセージで分類できるが、evaluate チャネルではテキストによる分類を
    // 行わず（fail closed）、代わりにディスパッチャがタブ自身の状態から「タブが消えた」を判定する。
    const closed = new Error(
      'locator.click: Target page, context or browser has been closed',
    );
    expect(closed.name).toBe('Error');
    expect(sanitizeOperationError('locator.click', closed)).toMatchObject({
      code: 'STALE_TAB',
    });
    expect(
      sanitizeOperationError(
        'playwright.evaluate',
        new Error(
          'page.evaluate: Target page, context or browser has been closed',
        ),
      ),
    ).toMatchObject({ code: 'OPERATION_FAILED' });
  });

  // 【補足】Playwright のエラー名（TimeoutError）はページが偽装できないので最優先で採用し、
  // ページの影響を受けうるテキスト（ページが投げた文、"Error: " で包まれた文、2 行目以降のログ・マークアップ、
  // 要素数の無い strict mode もどき）ではコードを決めないことを確認する。
  it('prefers Playwright error names over page-influenced message text', () => {
    const timeout = new Error('locator.click: waiting for selector "button"');
    timeout.name = 'TimeoutError';
    expect(sanitizeOperationError('locator.click', timeout)).toMatchObject({
      code: 'OPERATION_TIMEOUT',
    });
    // Page-authored text must not pick the reported code.
    // ページが書いたテキストに、報告するエラーコードを選ばせてはならない。
    expect(
      sanitizeOperationError(
        'locator.evaluate',
        new Error('page threw: invalid selector, timeout imminent'),
      ),
    ).toMatchObject({ code: 'OPERATION_FAILED' });
    // Page-thrown values render behind an "Error: " wrapper, and appended
    // log tails quote page markup; neither may pick the code.
    // ページが投げた値は "Error: " で包まれて表示され、追記されたログ末尾はページのマークアップを引用する。
    // どちらにもコードを選ばせてはならない。
    expect(
      sanitizeOperationError(
        'locator.evaluate',
        new Error('locator.evaluate: Error: page has been closed'),
      ),
    ).toMatchObject({ code: 'OPERATION_FAILED' });
    expect(
      sanitizeOperationError(
        'locator.evaluate',
        new Error('locator.evaluate: Error: strict mode violation'),
      ),
    ).toMatchObject({ code: 'OPERATION_FAILED' });
    // A page-thrown strict-mode lookalike lacks the element count Playwright
    // always appends, so it must not pick the code either.
    // ページが投げた strict mode もどきには、Playwright が必ず付ける要素数（"resolved to N elements:"）が
    // 無いので、これにもコードを選ばせてはならない。
    expect(
      sanitizeOperationError(
        'locator.evaluate',
        new Error(
          'locator.evaluate: Error: strict mode violation: resolved to elements',
        ),
      ),
    ).toMatchObject({ code: 'OPERATION_FAILED' });
    expect(
      sanitizeOperationError(
        'locator.click',
        new Error('locator.click: slow response\nTarget crashed'),
      ),
    ).toMatchObject({ code: 'OPERATION_FAILED' });
    expect(
      sanitizeOperationError(
        'locator.click',
        new Error(
          'locator.click: failed\n<button>Page has been closed</button>',
        ),
      ),
    ).toMatchObject({ code: 'OPERATION_FAILED' });
    // A genuine Playwright timeout wins over crash-shaped page text.
    // 本物の Playwright のタイムアウトは、クラッシュのように見えるページテキストより優先される。
    const slowCrash = new Error('locator.click: slow\npage crashed');
    slowCrash.name = 'TimeoutError';
    expect(sanitizeOperationError('locator.click', slowCrash)).toMatchObject({
      code: 'OPERATION_TIMEOUT',
    });
  });

  // 【補足】evaluate チャネル（apiName に evaluate を含む: locator.evaluate / page.evaluate / evaluateHandle）では、
  // 1 行目がクラッシュ・切り離し・タブ消失・strict mode 違反の文面でも、すべて OPERATION_FAILED に倒すこと。
  // 同じ文面でも、ページのコードを実行しないチャネル（locator.click）では従来どおり分類されることも確認する。
  it('does not let a page-thrown primitive pick the code on the evaluate channel', () => {
    // A page-thrown primitive string crosses CDP verbatim behind the
    // evaluate apiName, with no "Error: " wrapper, so on that channel the
    // first line is page-controlled and must not match Playwright's own
    // crash/close phrases.
    //
    // 日本語
    // ページが投げたプリミティブの文字列は、"Error: " で包まれずに evaluate の apiName の後ろへ
    // そのまま CDP を越えてくる。そのためこのチャネルでは 1 行目がページの制御下にあり、
    // Playwright 自身のクラッシュ／クローズのフレーズと一致させてはならない。
    expect(
      sanitizeOperationError(
        'locator.evaluate',
        new Error('locator.evaluate: Target crashed'),
      ),
    ).toMatchObject({ code: 'OPERATION_FAILED' });
    expect(
      sanitizeOperationError(
        'playwright.evaluate',
        new Error('page.evaluate: Page crashed'),
      ),
    ).toMatchObject({ code: 'OPERATION_FAILED' });
    expect(
      sanitizeOperationError(
        'locator.evaluate',
        new Error('locator.evaluate: frame was detached'),
      ),
    ).toMatchObject({ code: 'OPERATION_FAILED' });
    expect(
      sanitizeOperationError(
        'locator.type',
        new Error('locator.evaluateHandle: no tab with id 7'),
      ),
    ).toMatchObject({ code: 'OPERATION_FAILED' });
    // A strict-mode lookalike thrown as a primitive carries no wrapper, and
    // its element count is page-authored text, so it must not classify.
    // プリミティブとして投げられた strict mode もどきは包まれておらず、その要素数もページが書いたテキストなので、分類してはならない。
    expect(
      sanitizeOperationError(
        'locator.evaluate',
        new Error(
          "locator.evaluate: strict mode violation: locator('button') resolved to 2 elements:",
        ),
      ),
    ).toMatchObject({ code: 'OPERATION_FAILED' });
    expect(
      sanitizeOperationError(
        'playwright.evaluate',
        new Error(
          "page.evaluate: strict mode violation: locator('button') resolved to 2 elements:",
        ),
      ),
    ).toMatchObject({ code: 'OPERATION_FAILED' });
    // A page-thrown Error object crosses CDP rendered as "Error: message",
    // byte-identical to the wrapped genuine failure, so on the evaluate
    // channel even the wrapped strict-mode form fails closed; the phrase
    // stays visible in the message for the model.
    //
    // 日本語
    // ページが投げた Error オブジェクトは "Error: message" と表示されて CDP を越え、包まれた本物の失敗と
    // バイト単位で同一になる。そのため evaluate チャネルでは包まれた strict mode の形式でさえ
    // fail closed とする。フレーズ自体はモデル向けにメッセージ内に見えるまま残る。
    expect(
      sanitizeOperationError(
        'locator.evaluate',
        new Error(
          "locator.evaluate: Error: strict mode violation: locator('button') resolved to 2 elements:",
        ),
      ),
    ).toMatchObject({
      code: 'OPERATION_FAILED',
      message: expect.stringContaining('strict mode violation'),
    });
    expect(
      sanitizeOperationError(
        'locator.evaluateHandle',
        new Error(
          "locator.evaluateHandle: Error: strict mode violation: locator('button') resolved to 2 elements:",
        ),
      ),
    ).toMatchObject({ code: 'OPERATION_FAILED' });
    // The same phrases stay classified on channels that never run page code.
    // ページのコードを一切実行しないチャネルでは、同じフレーズが引き続き分類される。
    expect(
      sanitizeOperationError('locator.click', new Error('Target crashed ')),
    ).toMatchObject({ code: 'STALE_TAB' });
  });

  // 【補足】メッセージ中にエラーコード名そのもの（'STALE_TAB' など）が書かれていても、それで分類しないこと。
  // 内部でコード名をテキストとして出力する箇所は無いので、そのような文字列は外部（ページ）由来とみなせる。
  it('ignores error-code tokens that no internal producer emits as text', () => {
    for (const token of ['STALE_TAB', 'LOCATOR_NOT_UNIQUE', 'INVALID_LOCATOR'])
      expect(
        sanitizeOperationError(
          'locator.click',
          new Error(`locator.click: ${token}`),
        ),
      ).toMatchObject({ code: 'OPERATION_FAILED' });
  });
});
