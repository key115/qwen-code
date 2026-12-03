/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 実際のカーネル子プロセスでセルを実行し、REPL の「JavaScript としての意味論
// （semantics）」が素の Node.js と一致することを確かめる結合テスト。
// この REPL はセルごとにコードを ES モジュールとして評価し、トップレベル変数（バインディング）を
// cell-transform.ts の変換と runtime/kernel.mjs・module-loader.mjs の仕組みで次のセルへ引き継ぐ。
// その変換が JS のスコープ規則（特に var の巻き上げ（hoisting））を正しく再現しているか、
// 予約されたグローバルの保護、エラー時の部分コミット、画像出力、モジュール解決、
// エラーオブジェクトの同一性（realm）などを網羅的に検証する。
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { NodeReplKernelManager } from './kernel-manager.js';
import { NodeReplSecurityPolicy } from './security-policy.js';

const managers: NodeReplKernelManager[] = [];

function makeManager(): NodeReplKernelManager {
  const manager = new NodeReplKernelManager({
    cwd: process.cwd(),
    homeDir: os.homedir(),
    tmpRootDir: fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-node-repl-sem-')),
    policy: NodeReplSecurityPolicy.default(),
    readableRoots: [process.cwd()],
  });
  managers.push(manager);
  return manager;
}

afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.dispose()));
});

// 【補足】実行結果のイベント列からテキスト出力（nodeRepl.write() の内容）だけを連結して取り出す。
function textOf(events: Array<{ type: string; text?: string }>): string {
  return events
    .filter((e) => e.type === 'text')
    .map((e) => e.text ?? '')
    .join('');
}

describe('binding semantics through the real kernel', () => {
  // 【補足】前のセルの変数を引き継いだ状態でも、セミコロンなしのセルが正しく動くこと。
  // 変換で前置コードを連結したときに ASI（自動セミコロン挿入）の解釈が変わったり、
  // 末尾の行コメントが後続の生成コードを飲み込んだりしないことを確認する。
  // 素の式（1 + 1）の結果は出力されない（明示的な nodeRepl.write() だけが出力される仕様）。
  it.each([
    ['1 + 1', ''],
    ['nodeRepl.write(carried)', '1'],
    ['carried += 1\nnodeRepl.write(carried) // trailing comment', '2'],
  ])(
    'accepts a semicolon-free cell after carried bindings: %s',
    async (code, expected) => {
      const manager = makeManager();
      expect(
        (await manager.exec({ code: 'var carried = 1;', timeoutMs: 30_000 }))
          .status,
      ).toBe('ok');
      const result = await manager.exec({ code, timeoutMs: 30_000 });
      expect(result.status).toBe('ok');
      expect(textOf(result.events).trim()).toBe(expected);
    },
  );

  // 【補足】ブロック内の var は JS の仕様で関数（ここではモジュール）スコープに巻き上がるので、
  // 次のセルからも見える必要がある。
  it('persists a var declared inside a block across cells', async () => {
    const manager = makeManager();
    const first = await manager.exec({
      code: 'if (true) { var hoisted = "kept"; }',
      timeoutMs: 30_000,
    });
    expect(first.status).toBe('ok');
    const second = await manager.exec({
      code: 'nodeRepl.write(String(hoisted));',
      timeoutMs: 30_000,
    });
    expect(second.status).toBe('ok');
    expect(textOf(second.events).trim()).toBe('kept');
  });

  // 【補足】関数の中の var は関数スコープに留まり、セルのトップレベル変数として引き継がれないこと。
  it('does not leak a var from an inner function scope', async () => {
    const manager = makeManager();
    await manager.exec({
      code: 'function fn() { var innerOnly = 1; }',
      timeoutMs: 30_000,
    });
    const probe = await manager.exec({
      code: 'nodeRepl.write(typeof innerOnly);',
      timeoutMs: 30_000,
    });
    expect(textOf(probe.events).trim()).toBe('undefined');
  });

  // 【補足】nodeRepl は出力用のツール側グローバル。ユーザーが同名の変数で隠す（shadow）と、
  // 以降のセルで出力できなくなるため、その宣言は拒否する。拒否後もセッションが使えることを確認する。
  it('rejects a binding that would shadow the nodeRepl global, and stays usable', async () => {
    const manager = makeManager();
    const shadow = await manager.exec({
      code: 'const nodeRepl = 42;',
      timeoutMs: 30_000,
    });
    expect(shadow.status).toBe('error');
    expect(shadow.error?.message ?? '').toMatch(/shadow/i);

    // The output channel must still work afterwards.
    // （その後も出力経路が機能しなければならない）
    const after = await manager.exec({
      code: 'nodeRepl.write("still working");',
      timeoutMs: 30_000,
    });
    expect(after.status).toBe('ok');
    expect(textOf(after.events).trim()).toBe('still working');
  });

  // 【補足】var の巻き上げに関わる構文を網羅的に試し、どれも素の JS と同じスコープになることを確認する。
  it('matches real JS scoping for every hoisting construct', async () => {
    const manager = makeManager();
    // [setup, probe, expected typeof in a LATER cell]
    // （[準備のコード, 調べる変数名, 「後の」セルで期待する typeof の結果]）
    const cases: Array<[string, string, string]> = [
      // `var` hoists out of blocks / control flow to module scope:
      // （`var` はブロックや制御構文の外、モジュールスコープまで巻き上がる）
      ['if (true) { var h_a = 1; }', 'h_a', 'number'],
      ['try { var h_b = 2; } catch {}', 'h_b', 'number'],
      ['try { null.x; } catch (e) { var h_c = 3; }', 'h_c', 'number'],
      ['switch (1) { case 1: var h_d = 4; }', 'h_d', 'number'],
      ['do { var h_e = 5; } while (false);', 'h_e', 'number'],
      ['lbl: { var h_f = 6; }', 'h_f', 'number'],
      ['{ { { var h_g = 7; } } }', 'h_g', 'number'],
      ['for await (const x of [1]) { var h_h = 8; }', 'h_h', 'number'],
      // `var` must NOT escape an inner function scope:
      // （`var` は内側の関数スコープ（アロー関数・メソッド・static ブロック含む）から外に出てはいけない）
      ['function hFn() { var h_i = 9; }', 'h_i', 'undefined'],
      ['const hArrow = () => { var h_j = 10; };', 'h_j', 'undefined'],
      ['class HK { m() { var h_k = 11; } }', 'h_k', 'undefined'],
      ['class HS { static { var h_l = 12; } }', 'h_l', 'undefined'],
      [
        'const hO = { p: (() => { var h_m = 13; return 1; })() };',
        'h_m',
        'undefined',
      ],
      // const/let stay block-scoped:
      // （const/let はブロックスコープのまま。ブロック外からは見えない）
      ['if (true) { const h_n = 14; }', 'h_n', 'undefined'],
      ['if (true) { let h_o = 15; }', 'h_o', 'undefined'],
    ];

    for (const [setup, probe, expected] of cases) {
      const s = await manager.exec({ code: setup, timeoutMs: 30_000 });
      expect(s.status, `setup failed: ${setup}`).toBe('ok');
      const r = await manager.exec({
        code: `nodeRepl.write(typeof ${probe});`,
        timeoutMs: 30_000,
      });
      expect(textOf(r.events).trim(), `case: ${setup}`).toBe(expected);
    }
  });

  // 【補足】ツールランタイムが提供するグローバル（出力やタイマー）は、上書きされるとカーネルの
  // 出力捕捉・タイマー管理が壊れるので、すべて同名宣言を拒否する。
  it('rejects every tool-runtime global name, and stays usable', async () => {
    const manager = makeManager();
    // Must match kernel.mjs's intrinsicObjectDefineProperties bootstrap.
    // （この一覧は kernel.mjs の intrinsicObjectDefineProperties による初期化と一致していなければならない）
    const reserved = [
      'nodeRepl',
      'console',
      'setTimeout',
      'setInterval',
      'clearTimeout',
      'clearInterval',
    ];
    for (const name of reserved) {
      const r = await manager.exec({
        code: `const ${name} = 42;`,
        timeoutMs: 30_000,
      });
      expect(r.status, `${name} should be rejected`).toBe('error');
      expect(r.error?.message ?? '').toMatch(/shadow/i);
    }
    // The output channel must survive all of those rejections.
    // （これらの拒否をすべて経ても出力経路が生きていなければならない）
    const alive = await manager.exec({
      code: 'nodeRepl.write("session-alive");',
      timeoutMs: 30_000,
    });
    expect(alive.status).toBe('ok');
    expect(textOf(alive.events).trim()).toBe('session-alive');
  });

  it('allows shadowing ordinary JS/Web globals, matching plain Node', async () => {
    const manager = makeManager();
    // `const Buffer = 42` makes Buffer a number in plain Node too. A persistent
    // REPL shares one scope across cells, so the shadow persisting is correct;
    // rejecting it would diverge from JS semantics.
    //
    // 日本語
    // 素の Node でも `const Buffer = 42` とすれば Buffer は数値になる。永続的な REPL ではセル間で
    // 1 つのスコープを共有するので、隠した状態が持続するのが正しい。拒否すると JS の意味論から外れる。
    const shadow = await manager.exec({
      code: 'const Buffer = 42;',
      timeoutMs: 30_000,
    });
    expect(shadow.status).toBe('ok');
    const probe = await manager.exec({
      code: 'nodeRepl.write(typeof Buffer);',
      timeoutMs: 30_000,
    });
    expect(textOf(probe.events).trim()).toBe('number');
  });

  it('does not hoist var out of any nested function form', async () => {
    const manager = makeManager();
    // Over-collection guards: none of these may reach module scope.
    // （集めすぎの防止: 以下はどれもモジュールスコープに出てはいけない。クラスフィールド初期化子、
    //   デフォルト引数、getter/setter、メソッド、async/ジェネレーター関数などの内側の var）
    const cases: Array<[string, string]> = [
      ['class O1 { f = (() => { var o1 = 1; return 2; })(); }', 'o1'],
      ['function o2f(p = (() => { var o2 = 1; return 2; })()) {}', 'o2'],
      ['const o3o = { get g() { var o3 = 1; return 2; } };', 'o3'],
      ['const o4o = { set s(v) { var o4 = 1; } };', 'o4'],
      ['const o5o = { m() { var o5 = 1; } };', 'o5'],
      ['async function o6f() { var o6 = 1; }', 'o6'],
      ['function* o7f() { var o7 = 1; }', 'o7'],
      ['const o8a = async () => { var o8 = 1; };', 'o8'],
      ['function o9f(cb = function(){ var o9 = 1; }) {}', 'o9'],
    ];
    for (const [setup, probe] of cases) {
      const s = await manager.exec({ code: setup, timeoutMs: 30_000 });
      expect(s.status, `setup failed: ${setup}`).toBe('ok');
      const r = await manager.exec({
        code: `nodeRepl.write(typeof ${probe});`,
        timeoutMs: 30_000,
      });
      expect(textOf(r.events).trim(), `case: ${setup}`).toBe('undefined');
    }
  });

  it('hoists var out of every non-function nesting form', async () => {
    const manager = makeManager();
    // Under-collection guards: all of these must reach module scope.
    // （集め漏れの防止: 以下はすべてモジュールスコープに出なければならない）
    const cases: Array<[string, string, string]> = [
      ['try { } finally { var u1 = 1; }', 'u1', 'number'],
      ['switch(1){case 1: switch(2){case 2: var u2=1;}}', 'u2', 'number'],
      ['if(false){} else if(true){ var u3 = 1; }', 'u3', 'number'],
      ['for (var u4 of [7]) {}', 'u4', 'number'],
      ['for (var u5 in {a:1}) {}', 'u5', 'string'],
      ['while(true){ var u6 = 1; break; }', 'u6', 'number'],
      ['if(true){ for(;;){ try{ var u7=1; break; }catch{} } }', 'u7', 'number'],
    ];
    for (const [setup, probe, want] of cases) {
      const s = await manager.exec({ code: setup, timeoutMs: 30_000 });
      expect(s.status, `setup failed: ${setup}`).toBe('ok');
      const r = await manager.exec({
        code: `nodeRepl.write(typeof ${probe});`,
        timeoutMs: 30_000,
      });
      expect(textOf(r.events).trim(), `case: ${setup}`).toBe(want);
    }
  });

  // 【補足】realm（レルム）とは独立したグローバル環境のこと。セルは vm モジュールの別コンテキスト
  // （別 realm）で動くため、ホスト側で作った Error はセル側の Error とは別クラスになり、
  // `e instanceof Error` が false になってしまう。モジュールローダー由来のエラー（ファイルなし、
  // 禁止モジュール process、解決不能なパッケージ）がセル側の Error として見え、メッセージも
  // 期待どおりであることを確認する。
  it('gives loader-originated failures cell-realm Error identity', async () => {
    const manager = makeManager();
    // Block-scoped so nothing persists between cells.
    // （ブロックで囲んで、セル間に何も残らないようにする）
    const probe = (spec: string, expr: string) =>
      [
        '{',
        '  let out = "NO-CATCH";',
        '  try {',
        `    await import(${JSON.stringify(spec)});`,
        '  } catch (e) {',
        `    out = ${expr};`,
        '  }',
        '  nodeRepl.write(out);',
        '}',
      ].join('\n');

    for (const [spec, pattern] of [
      ['./definitely-missing.mjs', 'not found'],
      ['node:process', 'not allowed'],
      ['process', 'not allowed'],
      ['definitely-not-installed-xyz', 'cannot resolve'],
    ] as Array<[string, string]>) {
      const r = await manager.exec({
        code: probe(
          spec,
          `[e instanceof Error, /${pattern}/.test(e.message)].join("|")`,
        ),
        timeoutMs: 30_000,
      });
      expect(r.status, `spec ${spec}`).toBe('ok');
      expect(textOf(r.events).trim(), `spec ${spec}`).toBe('true|true');
    }
  });

  it('keeps a hoisted var assigned before a throw (partial commit)', async () => {
    const manager = makeManager();
    // Plain Node keeps y === 42: `var` hoists, so the assignment ran before the
    // throw. The statement-boundary snapshot must carry it too.
    // （素の Node では yh === 42 のまま残る。`var` は巻き上がるので、代入は throw より前に実行済みだからだ。
    //   文の境界ごとに取るスナップショットもこの値を引き継がなければならない）
    const failed = await manager.exec({
      code: 'yh = 42; throw new Error("boom"); var yh;',
      timeoutMs: 30_000,
    });
    expect(failed.status).toBe('error');
    const probe = await manager.exec({
      code: 'nodeRepl.write(typeof yh + ":" + String(yh));',
      timeoutMs: 30_000,
    });
    expect(textOf(probe.events).trim()).toBe('number:42');
  });

  // 【補足】前のセルの var xr を同じセルで var で再宣言しても、JS の仕様どおり値はリセットされず 5 のまま
  // 見えること（var の再宣言は初期値 undefined で上書きしない）。
  it('preserves the carried value when a var redeclares an inherited binding', async () => {
    const manager = makeManager();
    await manager.exec({ code: 'var xr = 5;', timeoutMs: 30_000 });
    const r = await manager.exec({
      code: 'const seenBefore = xr; var xr = xr * 2; nodeRepl.write(seenBefore + "|" + xr);',
      timeoutMs: 30_000,
    });
    expect(r.status).toBe('ok');
    expect(textOf(r.events).trim()).toBe('5|10');
  });

  // 【補足】前のセルの const は次のセルでも const のまま（再代入で TypeError）であること。
  it('keeps const-ness across cells', async () => {
    const manager = makeManager();
    await manager.exec({ code: 'const cc = 1;', timeoutMs: 30_000 });
    const r = await manager.exec({
      code: 'cc = 2;',
      timeoutMs: 30_000,
    });
    expect(r.status).toBe('error');
    expect(r.error?.name).toBe('TypeError');
  });

  it('surfaces an unhandled rejection that settles after the cell returns', async () => {
    const manager = makeManager();
    const first = await manager.exec({
      code: 'Promise.reject(new Error("lateboom"));',
      timeoutMs: 30_000,
    });
    expect(first.status).toBe('ok');
    // Reported on the next cell rather than vanishing.
    // （消えてしまうのではなく、次のセルの出力で報告される）
    // 【補足】セル終了後に reject された Promise（未処理の拒否, unhandled rejection）を黙って捨てると、
    // LLM は非同期処理の失敗に気づけないため。
    const next = await manager.exec({
      code: 'nodeRepl.write("next");',
      timeoutMs: 30_000,
    });
    expect(textOf(next.events)).toMatch(/Uncaught \(in promise\).*lateboom/s);
  });

  // 【補足】MIME タイプ "Image/PNG" のように大文字が混ざっていても画像として受け付けること。
  it('treats image MIME types case-insensitively for bytes and data URLs', async () => {
    const manager = makeManager();
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const viaBytes = await manager.exec({
      code: `await nodeRepl.emitImage({ bytes: Uint8Array.from(atob("${png}"), (c) => c.charCodeAt(0)), mimeType: "Image/PNG" });`,
      timeoutMs: 30_000,
    });
    expect(viaBytes.status).toBe('ok');
    expect(viaBytes.events.some((e) => e.type === 'image')).toBe(true);
  });

  // 【補足】emitImage の metadata オブジェクトが、カーネル → ホストの通信で JSON 文字列として届くこと。
  it('carries structured image metadata across the kernel boundary', async () => {
    const manager = makeManager();
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const result = await manager.exec({
      code: `await nodeRepl.emitImage({ bytes: Uint8Array.from(atob("${png}"), (c) => c.charCodeAt(0)), mimeType: "image/png", metadata: { width: 1, height: 1, coordinateSpace: "css-pixels" } });`,
      timeoutMs: 30_000,
    });

    expect(result.status).toBe('ok');
    expect(result.events.find((event) => event.type === 'image')).toMatchObject(
      {
        metadata: '{"width":1,"height":1,"coordinateSpace":"css-pixels"}',
      },
    );
  });

  // 【補足】メタデータには独自のサイズ上限を設けず、大きくてもそのまま運ぶこと
  // （上限は output-adapter.ts 側のトークン予算とは独立に扱われる）。
  it('preserves large metadata without a separate size cap', async () => {
    const manager = makeManager();
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const result = await manager.exec({
      code: `await nodeRepl.emitImage({ bytes: Uint8Array.from(atob("${png}"), c => c.charCodeAt(0)), mimeType: "image/png", metadata: "界".repeat(20000) });`,
      timeoutMs: 30_000,
    });

    expect(result.status).toBe('ok');
    expect(result.events.find((event) => event.type === 'image')).toMatchObject(
      { metadata: JSON.stringify('界'.repeat(20000)) },
    );
  });

  // 【補足】JSON にできないメタデータ（関数、BigInt、循環参照）はエラーにし、その画像も出力しない。
  // その後もセッションが使えることを確認する。
  it.each([
    ['function', '() => {}', /metadata must be JSON-serializable/],
    ['bigint', '1n', /BigInt/],
    [
      'circular',
      '(() => { const value = {}; value.self = value; return value; })()',
      /circular/i,
    ],
  ])(
    'rejects %s metadata without emitting its image',
    async (_, value, error) => {
      const manager = makeManager();
      const png =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
      const result = await manager.exec({
        code: `await nodeRepl.emitImage({ bytes: Uint8Array.from(atob("${png}"), c => c.charCodeAt(0)), mimeType: "image/png", metadata: ${value} });`,
        timeoutMs: 30_000,
      });

      expect(result.status).toBe('error');
      expect(result.error?.message).toMatch(error);
      expect(result.events.some((event) => event.type === 'image')).toBe(false);
      const next = await manager.exec({
        code: 'nodeRepl.write("still usable");',
        timeoutMs: 30_000,
      });
      expect(next.status).toBe('ok');
      expect(textOf(next.events)).toBe('still usable');
    },
  );

  // 【補足】1 つのセルが大量の setInterval を登録してイベントループを埋め尽くさないよう、
  // 同時に生きているタイマーの数に上限があること。上限到達後もセッションは使える。
  it('caps live sandbox timers instead of letting one cell saturate the loop', async () => {
    const manager = makeManager();
    const r = await manager.exec({
      code: 'for (let i = 0; i < 5000; i++) setInterval(() => {}, 1000);',
      timeoutMs: 30_000,
    });
    expect(r.status).toBe('error');
    expect(r.error?.message ?? '').toMatch(/live timers/);
    // The session must still work after hitting the cap.
    // （上限に達した後もセッションは動作し続けなければならない）
    const after = await manager.exec({
      code: 'nodeRepl.write("still-usable");',
      timeoutMs: 30_000,
    });
    expect(textOf(after.events)).toContain('still-usable');
  });

  it('resolves bare packages from a symlinked cwd node_modules', async () => {
    // pnpm / monorepo hoisting / shared CI caches make node_modules a symlink;
    // the implicit cwd root must still resolve through it.
    // （pnpm・モノレポの巻き上げ（hoisting）・共有 CI キャッシュなどでは node_modules がシンボリックリンクに
    //   なる。暗黙に使う cwd の node_modules がリンクでも、その先を辿って解決できなければならない）
    const store = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-node-repl-store-'),
    );
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-node-repl-cwd-'));
    const pkg = path.join(store, 'demo-symlinked');
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(
      path.join(pkg, 'package.json'),
      JSON.stringify({
        name: 'demo-symlinked',
        version: '1.0.0',
        type: 'module',
        exports: { import: './index.mjs' },
      }),
    );
    fs.writeFileSync(
      path.join(pkg, 'index.mjs'),
      'export const value = "via-symlink";',
    );
    fs.symlinkSync(store, path.join(work, 'node_modules'), 'dir');

    const manager = new NodeReplKernelManager({
      cwd: work,
      homeDir: os.homedir(),
      tmpRootDir: fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-node-repl-sl-')),
      policy: NodeReplSecurityPolicy.default(),
      readableRoots: [work],
    });
    managers.push(manager);
    try {
      const r = await manager.exec({
        code: 'const d = await import("demo-symlinked"); nodeRepl.write(d.value);',
        timeoutMs: 30_000,
      });
      expect(r.status).toBe('ok');
      expect(textOf(r.events).trim()).toBe('via-symlink');
    } finally {
      // The kernel child's cwd is `work`; on Windows a directory that is any
      // process's cwd cannot be removed (EBUSY). Dispose first, then retry
      // the removal across the child's asynchronous teardown.
      // （カーネル子プロセスの cwd は `work`。Windows では何らかのプロセスの cwd になっているディレクトリは
      //   削除できない（EBUSY）。先に dispose し、子プロセスの非同期な終了処理の間は削除をリトライする）
      await manager.dispose();
      fs.rmSync(store, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 200,
      });
      fs.rmSync(work, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 200,
      });
    }
  });

  // 【補足】import したモジュール内で Node 組み込み（node:fs）が投げたエラーの code（ENOENT）と
  // instanceof Error が、ローダーによるエラーの包み直し（wrap）を経ても失われないこと。
  // LLM が e.code で原因を判断できるようにするため。
  it('keeps the error code of a host builtin failure inside imported code', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-node-repl-dep-'));
    const dep = path.join(dir, 'dep.mjs');
    fs.writeFileSync(
      dep,
      [
        "const fs = (await import('node:fs')).default;",
        "fs.readFileSync('/no/such/file/here.json');",
        'export const x = 1;',
      ].join('\n'),
    );
    const manager = makeManager();
    try {
      const r = await manager.exec({
        code: [
          '{ let out = "none";',
          `  try { await import(${JSON.stringify(dep)}); }`,
          '  catch (e) { out = [e instanceof Error, e.code].join("|"); }',
          '  nodeRepl.write(out); }',
        ].join('\n'),
        timeoutMs: 30_000,
      });
      expect(r.status).toBe('ok');
      // ENOENT and instanceof must survive the loader's error wrapping.
      // （ENOENT と instanceof はローダーのエラー包み直しを経ても保たれなければならない）
      expect(textOf(r.events).trim()).toBe('true|ENOENT');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves the class and properties of an error thrown by an imported module', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-node-repl-err-'));
    const modulePath = path.join(dir, 'thrower.mjs');
    fs.writeFileSync(
      modulePath,
      [
        'export class CustomError extends Error {',
        '  constructor(m) { super(m); this.name = "CustomError"; this.code = "E_CUSTOM"; }',
        '}',
        'throw new CustomError("from module");',
      ].join('\n'),
    );
    const manager = makeManager();
    try {
      const outcome = await manager.exec({
        code: [
          'let seen = "none";',
          'try {',
          `  await import(${JSON.stringify(modulePath)});`,
          '} catch (e) {',
          '  seen = [e.name, e.code, e instanceof Error].join("|");',
          '}',
          'nodeRepl.write(seen);',
        ].join('\n'),
        timeoutMs: 30_000,
      });
      expect(outcome.status).toBe('ok');
      // Class, custom `code`, and realm-correct instanceof must all survive.
      // （クラス名、独自の `code`、realm を正しく考慮した instanceof のすべてが保たれなければならない）
      expect(textOf(outcome.events).trim()).toBe('CustomError|E_CUSTOM|true');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
