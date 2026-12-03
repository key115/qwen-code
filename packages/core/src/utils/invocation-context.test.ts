/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  getInvocationContext,
  INVOCATION_CONTEXT_META_KEY,
  parseInvocationContext,
  PRIVATE_PARENT_CAPABILITY_META_KEY,
  runWithInvocationContext,
  type InvocationContextV1,
} from './invocation-context.js';

// 【補足】このファイルの役割: invocation-context.ts のテスト。
// 「呼び出しコンテキスト（invocation context）」は、どのセッション・どのプロンプトのための処理かを
// 非同期処理の連鎖全体に暗黙的に引き回す仕組み（Node.js の AsyncLocalStorage を使用）。
// ACP（Agent Client Protocol）リクエストの `_meta` に載って外部から届くため、
//   - 前半（wire contract）: 受信データを厳格に検証する parseInvocationContext と予約キー名
//   - 後半（async storage）: runWithInvocationContext / getInvocationContext の入れ子・並行実行時の分離
// を検証する。受信側は packages/cli/src/acp-integration/acpAgent.ts、読み出し側は tools/mcp-tool.ts など。

// 【補足】テスト全体で使う正しい形のコンテキスト。`: InvocationContextV1` の型注釈により、
// version が 1 以外などの誤りはコンパイル時に検出される。
const context: InvocationContextV1 = {
  version: 1,
  sessionId: 'session-1',
  promptId: 'prompt-1',
  originatorClientId: 'client-1',
};

// 【補足】「通信上の契約（wire contract）」= プロセス間でやり取りする形式の検証。
// キー名や検証ルールが変わると、別バージョンのクライアント／デーモンとの互換性が壊れる。
describe('invocation context wire contract', () => {
  // 【補足】_meta のキー名は他プロセスとの取り決めなので、文字列値を固定で検査する。
  it('exports the reserved metadata keys', () => {
    expect(INVOCATION_CONTEXT_META_KEY).toBe('qwen-code/invocation');
    expect(PRIVATE_PARENT_CAPABILITY_META_KEY).toBe(
      'qwen-code/private-parent-capability',
    );
  });

  // 【補足】正しい入力はそのままの内容で返り、かつ Object.freeze 済み（不変）であること。
  // originatorClientId は省略可能なので、無い形も受理されることを確認する。
  it('strictly parses valid contexts', () => {
    const parsed = parseInvocationContext(context);
    expect(parsed).toEqual(context);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(
      parseInvocationContext({
        version: 1,
        sessionId: 'session-2',
        promptId: 'prompt-2',
      }),
    ).toEqual({
      version: 1,
      sessionId: 'session-2',
      promptId: 'prompt-2',
    });
  });

  // 【補足】workflowModeWriteAllowed（ワークフローモードで書き込みを許すか）は boolean のときだけ受理し、
  // null・文字列 'true'・数値 1・オブジェクトなどの「それっぽい値」が来たらコンテキスト全体を拒否（undefined）する。
  // 権限に関わる値なので、曖昧な値を true と解釈して書き込みを許してしまう事故を防ぐ。
  // テスト名の '%#' は it.each の行番号（インデックス）に置き換わる。
  it.each([false, true])(
    'preserves Workflow write permission %s',
    (allowed) => {
      const value = { ...context, workflowModeWriteAllowed: allowed };
      expect(parseInvocationContext(value)).toEqual(value);
    },
  );

  it.each([null, undefined, 'true', 1, {}])(
    'rejects malformed Workflow write permission %#',
    (value) => {
      expect(
        parseInvocationContext({ ...context, workflowModeWriteAllowed: value }),
      ).toBeUndefined();
    },
  );

  // 【補足】不正な入力はすべて undefined（＝コンテキストなし扱い）になること:
  // 非オブジェクト・配列、未知のバージョン（2）、空白だけ／空文字の ID、
  // そして定義にない余分なキー（ingress）を含むもの（厳格な検証のため未知キーも拒否する）。
  it.each([
    undefined,
    null,
    [],
    { version: 2, sessionId: 'session', promptId: 'prompt' },
    { version: 1, sessionId: ' ', promptId: 'prompt' },
    { version: 1, sessionId: 'session', promptId: '' },
    {
      version: 1,
      sessionId: 'session',
      promptId: 'prompt',
      originatorClientId: ' ',
    },
    {
      version: 1,
      sessionId: 'session',
      promptId: 'prompt',
      ingress: 'daemon',
    },
  ])('rejects malformed context %#', (value) => {
    expect(parseInvocationContext(value)).toBeUndefined();
  });
});

// 【補足】AsyncLocalStorage を使ったコンテキストの保持を検証する。
// AsyncLocalStorage は Java の ThreadLocal に近いが、スレッドではなく async/await や Promise の
// 連鎖単位で値が受け継がれる。
describe('invocation context async storage', () => {
  // 【補足】入れ子で別のコンテキストを設定しても、内側を抜ければ外側の値に戻ること。
  // また undefined を渡すと内側だけ「コンテキストなし」に明示的にクリアできること。
  it('restores nested and explicitly cleared contexts', () => {
    const nested = { ...context, promptId: 'prompt-2' };

    expect(getInvocationContext()).toBeUndefined();
    runWithInvocationContext(context, () => {
      expect(getInvocationContext()).toBe(context);
      runWithInvocationContext(nested, () => {
        expect(getInvocationContext()).toBe(nested);
      });
      runWithInvocationContext(undefined, () => {
        expect(getInvocationContext()).toBeUndefined();
      });
      expect(getInvocationContext()).toBe(context);
    });
    expect(getInvocationContext()).toBeUndefined();
  });

  // 【補足】2 つの非同期処理を Promise.all で同時に走らせ、await（イベントループへの制御の返却）を
  // 挟んでも、それぞれが自分のコンテキスト（prompt-a / prompt-b）を読めることを確認する。
  // グローバル変数で実装していたら値が混ざってしまう。複数セッションを並行処理するデーモンで重要。
  it('isolates concurrent async execution trees', async () => {
    const readPromptId = (promptId: string) =>
      runWithInvocationContext({ ...context, promptId }, async () => {
        await Promise.resolve();
        return getInvocationContext()?.promptId;
      });

    await expect(
      Promise.all([readPromptId('prompt-a'), readPromptId('prompt-b')]),
    ).resolves.toEqual(['prompt-a', 'prompt-b']);
  });
});
