/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { prepareNodeReplCell } from './cell-transform.js';

// 【補足】このファイルの役割: cell-transform.ts の prepareNodeReplCell()（node_repl に渡された JavaScript の「セル」を、
// 永続 REPL で実行できる ES モジュールのソースに変換する関数）の単体テスト。
// 実際には実行せず、生成された source 文字列と bindingExports（セルをまたいで引き継ぐ変数の一覧）を検査する。
// 確認する主な性質:
// - 前のセルの変数が '@prev' モジュール経由で引き継がれ、宣言種別（const / let / var）も保たれる
// - 自動生成する内部名がユーザーの変数名と衝突しない
// - 文ごとの「スナップショット」挿入で、途中で例外が出てもそこまでの変数が保存される
// - await / for await に中断ガードが入る
// - 静的 import・構文エラー・巨大入力などは明確なエラーで拒否する
describe('prepareNodeReplCell', () => {
  // 【補足】基本形: 前セルの previous を @prev から受け取り、今回宣言した next と合わせて名前順で export 対象になること。最後の式 next; も残ること。
  it('carries previous bindings through @prev and exports current bindings', async () => {
    const prepared = await prepareNodeReplCell(
      'const next = previous + 1; next;',
      {
        previousBindings: [{ name: 'previous', kind: 'const' }],
        cellId: 'cell-1',
      },
    );
    expect(prepared.source).toContain("from '@prev'");
    expect(prepared.source).toMatch(/const previous = .*previous/);
    expect(prepared.bindingExports.map((entry) => entry.bindingName)).toEqual([
      'next',
      'previous',
    ]);
    expect(
      prepared.bindingExports.map(({ bindingName, bindingKind }) => [
        bindingName,
        bindingKind,
      ]),
    ).toEqual([
      ['next', 'const'],
      ['previous', 'const'],
    ]);
    expect(prepared.source).toContain('next;');
  });

  // 【補足】前セルと同名の const を再宣言した場合、引き継いだ側も const として宣言されるので、JavaScript 本来の「再宣言エラー」がそのまま発生する設計であることを確認。
  it('carries a previous binding with its declaration kind so conflicts are native', async () => {
    const prepared = await prepareNodeReplCell('const value = 2;', {
      previousBindings: [{ name: 'value', kind: 'const' }],
      cellId: 'cell-2',
    });
    expect(prepared.source).toMatch(/const value = .*previous/);
    expect(prepared.source).toContain('["value"] =');
  });

  // 【補足】変換で生成する内部名（__qwen_repl_<cellId>_<n>__snapshot など）が、ユーザーの変数名と衝突しないこと。
  // ユーザーが同じ名前を前セルで使っていた場合や、\u005f（'_' の Unicode エスケープ）で同名を書いた場合（宣言/参照の両方）でも、
  // 生成側が別の名前を選ぶことを確認する。String.raw は \u をエスケープとして解釈させずにそのままソースに渡すため。
  it('keeps generated names distinct from carried bindings', async () => {
    const colliding = '__qwen_repl_collision_0__snapshot';
    const prepared = await prepareNodeReplCell('1;', {
      previousBindings: [{ name: colliding, kind: 'let' }],
      cellId: 'collision',
    });
    expect(prepared.source).toContain(`let ${colliding} =`);
    expect(prepared.snapshotExportName).not.toBe(
      '__qwen_repl_collision_0__snapshot_export',
    );

    const escapedCollision = await prepareNodeReplCell(
      String.raw`const \u005f\u005fqwen_repl_escape_0__snapshot = 1;`,
      { previousBindings: [], cellId: 'escape' },
    );
    expect(escapedCollision.snapshotExportName).not.toBe(
      '__qwen_repl_escape_0__snapshot_export',
    );

    const escapedReference = await prepareNodeReplCell(
      String.raw`typeof \u005f\u005fqwen_repl_escape_0__snapshot;`,
      { previousBindings: [], cellId: 'escape' },
    );
    expect(escapedReference.snapshotExportName).not.toBe(
      '__qwen_repl_escape_0__snapshot_export',
    );
  });

  // 【補足】\u0061（= 'a'）のような Unicode エスケープで書かれた識別子も、実際の名前 'a' として扱われ、前セルの 'a' との再宣言も検出されること。
  it('normalizes Unicode escapes to their JavaScript binding names', async () => {
    const prepared = await prepareNodeReplCell(String.raw`const \u0061 = 1;`, {
      previousBindings: [],
      cellId: 'escaped-binding',
    });
    expect(prepared.bindingExports.map((entry) => entry.bindingName)).toEqual([
      'a',
    ]);
    expect(prepared.source).toContain('get value(){return a;}');
    expect(prepared.source).toMatch(
      /\["a"\] = \{binding:.*value:.*\["a"\]\.value\}/,
    );

    const redeclared = await prepareNodeReplCell(
      String.raw`const \u0061 = 2;`,
      {
        previousBindings: [{ name: 'a', kind: 'const' }],
        cellId: 'escaped-redeclaration',
      },
    );
    expect(redeclared.source).toMatch(/const a = .*previous/);
  });

  // 【補足】分割代入（destructuring）・関数宣言・クラス宣言・非 ASCII（中国語）の変数名もすべて収集されること。
  // 関数とクラスは再代入可能な束縛として 'let' 扱いになる。
  it('collects destructuring, function, class, and Unicode names', async () => {
    const prepared = await prepareNodeReplCell(
      [
        'const { a: renamed, nested: [first] } = { a: 1, nested: [2] };',
        'function read() { return renamed; }',
        'class Box {}',
        'const 变量 = first;',
      ].join('\n'),
      { previousBindings: [], cellId: 'cell-3' },
    );
    expect(prepared.bindingExports.map((entry) => entry.bindingName)).toEqual([
      'Box',
      'first',
      'read',
      'renamed',
      '变量',
    ]);
    expect(
      Object.fromEntries(
        prepared.bindingExports.map(({ bindingName, bindingKind }) => [
          bindingName,
          bindingKind,
        ]),
      ),
    ).toEqual({
      Box: 'let',
      first: 'const',
      read: 'let',
      renamed: 'const',
      变量: 'const',
    });
  });

  it('persists var declarations nested inside top-level statements (hoisting)', async () => {
    const prepared = await prepareNodeReplCell(
      [
        'if (true) { var fromBlock = 1; }',
        'for (var loopIndex = 0; loopIndex < 1; loopIndex++) {}',
        'for (; false;) var fromBareLoopBody = 1;',
        'for (const value of []) var fromBareForOfBody = value;',
        'function nested() { var hidden = 1; }',
      ].join('\n'),
      { previousBindings: [], cellId: 'hoisted-var' },
    );
    // `var` hoists to module scope from blocks and loop bodies, so all of these
    // must persist. `hidden` must NOT: it belongs to nested()'s function scope.
    // 日本語
    // var はブロックやループ本体の中からモジュールスコープへ巻き上げられる（hoisting）ので、これらはすべて保存されなければならない。
    // 一方 hidden は保存してはいけない。nested() 関数のスコープに属するため。
    expect(
      prepared.bindingExports.map((entry) => entry.bindingName).sort(),
    ).toEqual([
      'fromBareForOfBody',
      'fromBareLoopBody',
      'fromBlock',
      'loopIndex',
      'nested',
    ]);
  });

  // 【補足】関数・アロー関数・メソッドの内側の var は関数スコープなので引き継がない（トップレベルの var だけ）。
  it('does not persist var declarations from inner function scopes', async () => {
    const prepared = await prepareNodeReplCell(
      [
        'function fn() { var inFn = 1; }',
        'const arrow = () => { var inArrow = 2; };',
        'class Klass { method() { var inMethod = 3; } }',
        'var kept = 4;',
      ].join('\n'),
      { previousBindings: [], cellId: 'fn-scope-var' },
    );
    expect(
      prepared.bindingExports.map((entry) => entry.bindingName).sort(),
    ).toEqual(['Klass', 'arrow', 'fn', 'kept']);
  });

  // 【補足】for / for-in / for-of（分割代入付き）の初期化部で宣言した var も引き継がれること。
  it('persists var bindings from each top-level loop initializer form', async () => {
    const prepared = await prepareNodeReplCell(
      [
        'for (var classic = 0; classic < 1; classic++) {}',
        'for (var objectKey in {}) {}',
        'for (var [arrayValue] of []) {}',
      ].join('\n'),
      { previousBindings: [], cellId: 'loop-initializers' },
    );
    expect(prepared.bindingExports.map((entry) => entry.bindingName)).toEqual([
      'arrayValue',
      'classic',
      'objectKey',
    ]);
  });

  // 【補足】各トップレベル文の後にスナップショット代入が挿入されることの確認:
  // 変数 变量 の保存（firstCommit）は throw より前、throw の後にある関数 ghost の保存はさらに後に置かれる。
  // このため throw で止まっても 变量 は保存済みになる。マルチバイト文字の位置計算がずれてソースが壊れないことも確認。
  it('inserts statement-boundary snapshots without corrupting Unicode', async () => {
    const prepared = await prepareNodeReplCell(
      'const 变量 = "你好";\nthrow new Error("停止");\nfunction ghost() {}',
      {
        previousBindings: [{ name: 'old', kind: 'const' }],
        cellId: 'cell-4',
      },
    );
    expect(prepared.source).toContain('const 变量 = "你好",');
    expect(prepared.source).toContain('throw new Error("停止");');
    const firstCommit = prepared.source.indexOf('["变量"] = {binding:');
    const thrown = prepared.source.indexOf('throw new Error');
    const ghostCommit = prepared.source.indexOf('["ghost"] = {binding:');
    expect(firstCommit).toBeGreaterThan(0);
    expect(firstCommit).toBeLessThan(thrown);
    expect(ghostCommit).toBeGreaterThan(thrown);
  });

  // 【補足】最後の式の値を export に変換したりしない（値の表示は別の仕組みで行う）ことを確認。
  it('does not synthesize an export for the final expression', async () => {
    const prepared = await prepareNodeReplCell('const value = 1; value + 1;', {
      previousBindings: [],
      cellId: 'cell-5',
    });
    expect(prepared.source).toContain('value + 1;');
    expect(prepared.source).not.toContain('_result_export');
  });

  // 【補足】中断（キャンセル）後に処理が再開しないよう、すべての await を nodeRepl.signal.guardAwait(...) で、
  // for await の反復対象を guardAsyncIterable(...) で包むこと。関数内部の await も対象。
  it('guards every explicit and implicit async continuation', async () => {
    const prepared = await prepareNodeReplCell(
      [
        'const first = await load();',
        'async function nested() { return await loadAgain(); }',
        'for await (const item of stream) { nodeRepl.write(item); }',
      ].join('\n'),
      { previousBindings: [], cellId: 'async-guards' },
    );
    expect(prepared.source).toContain(
      'await  nodeRepl.signal.guardAwait(load())',
    );
    expect(prepared.source).toContain(
      'return await  nodeRepl.signal.guardAwait(loadAgain())',
    );
    expect(prepared.source).toContain(
      'for await (const item of nodeRepl.signal.guardAsyncIterable(stream))',
    );
  });

  // 【補足】ユーザーが書いた export 宣言はそのセル内だけのものとして扱い、次のセルへの引き継ぎ対象にしない。
  it('keeps user-exported declarations local to their cell', async () => {
    const prepared = await prepareNodeReplCell(
      [
        'export const exported = 1;',
        'export var exportedVar = 1;',
        'var exportedVar = 2;',
        'nodeRepl.write(exported + exportedVar);',
      ].join('\n'),
      { previousBindings: [], cellId: 'user-export' },
    );
    expect(prepared.bindingExports).toEqual([]);
    expect(prepared.source).not.toContain('["exported"] = exported;');
  });

  // 【補足】export 付き宣言が前セルの変数と同名なら、JavaScript と同じ文言の再宣言エラーにすること。
  it('rejects exported declarations that collide with a previous binding', async () => {
    for (const source of [
      'export var existing = 2;',
      'export function existing() {}',
      'export const existing = 2;',
    ]) {
      await expect(
        prepareNodeReplCell(source, {
          previousBindings: [{ name: 'existing', kind: 'var' }],
          cellId: 'export-collision',
        }),
      ).rejects.toThrow("Identifier 'existing' has already been declared");
    }
  });

  // 【補足】トップレベルの静的 import / re-export は REPL では使えないので、代わりに await import(...) を使うよう案内するエラーにする。
  it('rejects top-level static imports and directs callers to dynamic import', async () => {
    for (const source of [
      'import value from "fixture";',
      'export { value } from "fixture";',
      'export * from "fixture";',
    ]) {
      await expect(
        prepareNodeReplCell(source, {
          previousBindings: [],
          cellId: 'static-import',
        }),
      ).rejects.toThrow(
        'Top-level static import "fixture" is not supported in node_repl. Use await import("fixture") instead.',
      );
    }
  });

  // 【補足】構文エラーや先頭の #!（hashbang）は、意味を変えて実行するのではなく明示的にエラーにすること。
  it('rejects syntax errors and hashbangs instead of degrading semantics', async () => {
    await expect(
      prepareNodeReplCell('const = ;', {
        previousBindings: [],
        cellId: 'bad',
      }),
    ).rejects.toThrow(/parse/i);
    await expect(
      prepareNodeReplCell('#!/usr/bin/env node\n1;', {
        previousBindings: [],
        cellId: 'hashbang',
      }),
    ).rejects.toThrow(/hashbang/i);
  });

  // 【補足】ホストのメモリ・CPU を使い果たしうる入力を事前に拒否すること:
  // 1. 4MiB を超えるソース
  // 2. 宣言が多すぎてスナップショットの総量が二乗的に膨らむケース（450 個の let）
  // 3. 非常に長い識別子 × 多数の文で、変換後のソースが上限を超えるケース
  // 4. 前セルから引き継ぐ変数名の合計長が上限を超えるケース
  it('rejects source and snapshot shapes that could exhaust the host', async () => {
    await expect(
      prepareNodeReplCell('x'.repeat(4 * 1024 * 1024 + 1), {
        previousBindings: [],
        cellId: 'oversized',
      }),
    ).rejects.toThrow(/source sanity limit/);

    const declarations = Array.from(
      { length: 450 },
      (_, index) => `let value${index} = ${index};`,
    ).join('\n');
    await expect(
      prepareNodeReplCell(declarations, {
        previousBindings: [],
        cellId: 'quadratic',
      }),
    ).rejects.toThrow(/statement-boundary binding snapshots/);

    const longName = `binding${'x'.repeat(100_000)}`;
    const longIdentifierSnapshots = [
      `let ${longName} = 1;`,
      ...Array.from({ length: 180 }, () => '0;'),
    ].join('\n');
    await expect(
      prepareNodeReplCell(longIdentifierSnapshots, {
        previousBindings: [],
        cellId: 'long-identifier',
      }),
    ).rejects.toThrow(/transformed JavaScript cell exceeds/i);

    const accumulatedLongNames = Array.from(
      { length: 43 },
      (_, index) => `binding${index}_${'x'.repeat(100_000)}`,
    );
    await expect(
      prepareNodeReplCell('0;', {
        previousBindings: accumulatedLongNames.map((name) => ({
          name,
          kind: 'let' as const,
        })),
        cellId: 'accumulated-long-identifiers',
      }),
    ).rejects.toThrow(/cumulative binding-name sanity limit/i);
  });
});
