/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { safeJsonStringify } from './safeJsonStringify.js';

// 【補足】このファイルの役割: safeJsonStringify（safeJsonStringify.ts）の単体テスト。
// safeJsonStringify は JSON.stringify の replacer で「祖先スタック」を管理し、
// 本当の循環参照だけを '[Circular]' に置き換える関数。テレメトリーのログ出力
// （telemetry/loggers.ts など）で HttpsProxyAgent のような循環を含むオブジェクトを安全に文字列化するために使う。
// 検証の観点は大きく 2 つ:
//   1. 循環参照（自分の祖先を指す参照）は '[Circular]' になること
//   2. 単なる重複参照（兄弟位置に同じオブジェクト）は循環扱いせず完全に出力すること
//      （素朴に「一度見たオブジェクト」を全部記録する実装だと 2 が壊れるため、回帰防止として多数のケースがある）

describe('safeJsonStringify', () => {
  it('should stringify normal objects without issues', () => {
    const obj = { name: 'test', value: 42 };
    const result = safeJsonStringify(obj);
    expect(result).toBe('{"name":"test","value":42}');
  });

  it('should handle circular references by replacing them with [Circular]', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const obj: any = { name: 'test' };
    obj.circular = obj; // Create circular reference （循環参照を作る）

    const result = safeJsonStringify(obj);
    expect(result).toBe('{"name":"test","circular":"[Circular]"}');
  });

  // 【補足】HttpsProxyAgent は sockets → ソケット → agent と自分自身に戻る構造を持つ。
  // 実際にプロキシ設定時のログ出力でこの形のオブジェクトが渡されるため、それを模した最小構造で検証する。
  it('should handle complex circular structures like HttpsProxyAgent', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const agent: any = {
      sockets: {},
      options: { host: 'example.com' },
    };
    agent.sockets['example.com'] = [{ agent }];

    const result = safeJsonStringify(agent);
    expect(result).toContain('[Circular]');
    expect(result).toContain('example.com');
  });

  it('should respect the space parameter for formatting', () => {
    const obj = { name: 'test', value: 42 };
    const result = safeJsonStringify(obj, 2);
    expect(result).toBe('{\n  "name": "test",\n  "value": 42\n}');
  });

  it('should handle circular references with formatting', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const obj: any = { name: 'test' };
    obj.circular = obj;

    const result = safeJsonStringify(obj, 2);
    expect(result).toBe('{\n  "name": "test",\n  "circular": "[Circular]"\n}');
  });

  it('should handle arrays with circular references', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const arr: any[] = [{ id: 1 }];
    arr[0].parent = arr; // Create circular reference （循環参照を作る）

    const result = safeJsonStringify(arr);
    expect(result).toBe('[{"id":1,"parent":"[Circular]"}]');
  });

  // 【補足】JSON.stringify(undefined) は文字列ではなく undefined を返す。戻り値型は string だが、
  // その挙動をそのまま引き継いでいることを確認している。
  it('should handle null and undefined values', () => {
    expect(safeJsonStringify(null)).toBe('null');
    expect(safeJsonStringify(undefined)).toBe(undefined);
  });

  it('should handle primitive values', () => {
    expect(safeJsonStringify('test')).toBe('"test"');
    expect(safeJsonStringify(42)).toBe('42');
    expect(safeJsonStringify(true)).toBe('true');
  });

  it('should preserve duplicate sibling references as full copies', () => {
    // The same object referenced from two sibling properties is not a cycle:
    // both branches must serialize in full, matching native JSON.stringify.
    //
    // 日本語
    // 兄弟の 2 つのプロパティから同じオブジェクトを参照しているのは循環ではない。
    // ネイティブの JSON.stringify と同じく、両方の枝を完全に出力しなければならない。
    const shared = { name: 'shared', n: 1 };
    const obj = { a: shared, b: shared };

    const result = safeJsonStringify(obj);
    expect(result).toBe(
      '{"a":{"name":"shared","n":1},"b":{"name":"shared","n":1}}',
    );
    expect(result).not.toContain('[Circular]');
  });

  it('should preserve duplicate references repeated in an array', () => {
    const shared = { id: 1 };
    const arr = [shared, shared, shared];

    const result = safeJsonStringify(arr);
    expect(result).toBe('[{"id":1},{"id":1},{"id":1}]');
    expect(result).not.toContain('[Circular]');
  });

  it('should preserve a shared leaf appearing on multiple branches', () => {
    const leaf = { kind: 'leaf' };
    const tree = { left: { sub: leaf }, right: { sub: leaf } };

    const result = safeJsonStringify(tree);
    expect(result).toBe(
      '{"left":{"sub":{"kind":"leaf"}},"right":{"sub":{"kind":"leaf"}}}',
    );
    expect(result).not.toContain('[Circular]');
  });

  // 【補足】parent → child → parent のように、間に別オブジェクトを挟んだ間接的な循環も検出できることを確認する。
  it('should detect indirect cycles via an intermediate object', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const parent: any = { name: 'parent' };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const child: any = { name: 'child' };
    parent.child = child;
    child.parent = parent;

    const result = safeJsonStringify(parent);
    expect(result).toBe(
      '{"name":"parent","child":{"name":"child","parent":"[Circular]"}}',
    );
  });

  it('should preserve a shared subtree alongside a real cycle', () => {
    const shared = { tag: 'shared' };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const root: any = { a: shared, b: shared };
    root.self = root;

    const result = safeJsonStringify(root);
    expect(result).toBe(
      '{"a":{"tag":"shared"},"b":{"tag":"shared"},"self":"[Circular]"}',
    );
  });

  it('should preserve a shared leaf reached through deep ancestor chains', () => {
    // Forces the unwind loop to pop five frames between the deep branch and
    // the sibling branch. Without the pop, the second occurrence of `shared`
    // would still see `shared` on the stack and emit [Circular].
    //
    // 日本語
    // 深い枝から兄弟の枝へ移る間に、巻き戻しループ（unwind loop）が 5 フレーム分 pop するよう強制する。
    // pop しないと、2 回目に現れた `shared` を処理するときにまだスタック上に `shared` が残っており、
    // 誤って [Circular] を出力してしまう。
    // 【補足】実装側の `while (ancestors[末尾] !== this) ancestors.pop()` が正しく動くかの回帰テスト。
    const shared = { tag: 'shared' };
    const root = {
      l1: { l2: { l3: { l4: { l5: { leaf: shared } } } } },
      sibling: { leaf: shared },
    };

    const result = safeJsonStringify(root);
    expect(result).toBe(
      '{"l1":{"l2":{"l3":{"l4":{"l5":{"leaf":{"tag":"shared"}}}}}},"sibling":{"leaf":{"tag":"shared"}}}',
    );
    expect(result).not.toContain('[Circular]');
  });

  // 【補足】逆に、深い階層から根（root）へ戻る本物の循環は、pop しすぎずに検出できることを確認する。
  it('should detect a real cycle through deep ancestor chains', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const root: any = { l1: { l2: { l3: { l4: { l5: { back: null } } } } } };
    root.l1.l2.l3.l4.l5.back = root;

    const result = safeJsonStringify(root);
    expect(result).toBe(
      '{"l1":{"l2":{"l3":{"l4":{"l5":{"back":"[Circular]"}}}}}}',
    );
  });

  it('should preserve a shared object returned by toJSON from sibling positions', () => {
    // JSON.stringify calls toJSON() before invoking the replacer, so the
    // replacer sees the post-toJSON value. Two siblings whose toJSON returns
    // the same object are duplicate refs, not a cycle.
    //
    // 日本語
    // JSON.stringify は replacer を呼ぶ前に toJSON() を呼ぶため、replacer には toJSON 適用後の値が渡る。
    // toJSON が同じオブジェクトを返す 2 つの兄弟は重複参照であり、循環ではない。
    const shared = { tag: 'shared' };
    const root = {
      a: { toJSON: () => shared },
      b: { toJSON: () => shared },
    };

    const result = safeJsonStringify(root);
    expect(result).toBe('{"a":{"tag":"shared"},"b":{"tag":"shared"}}');
    expect(result).not.toContain('[Circular]');
  });

  // 【補足】toJSON が祖先（root）を返す場合は本物の循環なので '[Circular]' になることを確認する。
  it('should detect a cycle when toJSON returns an ancestor', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const root: any = { name: 'root' };
    root.child = { toJSON: () => root };

    const result = safeJsonStringify(root);
    expect(result).toBe('{"name":"root","child":"[Circular]"}');
  });
});
