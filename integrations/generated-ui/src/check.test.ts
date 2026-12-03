/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: src/check.ts の単体テスト。
// check.ts は generated_ui_show ツール（src/mcp.ts）が結果を返す前に行う「サーバー側の事前チェック」で、
//   - readMarkup(): DOM を使わずに HTML から要素 ID・入力コントロール・初期値を読み取り、規則違反を見つける
//   - checkDocument(): 実際の表示と同じ QuickJS ランタイムで生成 JavaScript の初期化を 1 回試し、
//     エラーや「存在しない要素への更新」をモデル向けメッセージとして返す（問題なしなら undefined）
// を提供する。ここではブラウザの挙動を正しく近似できているか、エラーメッセージがモデルにとって
// 直しやすい形（行・列番号付きなど）になっているかを検証する。
// モックは使わず、本物の QuickJS（WASM）を実際に動かして確かめている。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkDocument, readMarkup } from './check.js';
import type { ShowInput } from './contracts.js';

// 【補足】テスト用に ShowInput（generated_ui_show の入力 5 フィールド）を組み立てるヘルパー。
// 検証したいのは html と javascript だけなので、title/summary/css は固定値で埋める。
function view(html: string, javascript: string): ShowInput {
  return { title: 'View', summary: 'Summary', html, css: '', javascript };
}

// 【補足】readMarkup(): HTML の簡易解析が、ブラウザが実際に作る初期状態と一致するかを検証する。
describe('readMarkup', () => {
  // 【補足】各コントロールの初期値がブラウザと同じ規則で求まるかを確認する。具体的には:
  //   - value 属性付き number → そのまま "13"
  //   - value の無い range → min/max の中間値 "20"（(10+30)/2）
  //   - value の無い checkbox → "on"、checked 属性があれば checked: true
  //   - シングルクォート属性と文字参照（&amp;）のデコード
  //   - select は selected 付き option、無ければ先頭 option の値
  //   - textarea は中身のテキスト（&lt; をデコード）
  // これがずれると、checkDocument() の初期化実行がブラウザと違う入力値で走り、誤判定につながる。
  it('reads initial control values the way the browser starts them', () => {
    const markup = readMarkup(
      '<input id="seats" type="number" value="13">' +
        '<input id="share" type="range" min="10" max="30">' +
        '<input id="annual" type="checkbox" checked>' +
        "<input id='name' value='A &amp; B'>" +
        '<select id="plan"><option value="basic">Basic</option>' +
        '<option value="team" selected>Team</option></select>' +
        '<select id="unit"><option>USD</option><option>CNY</option></select>' +
        '<textarea id="note">a &lt; b</textarea><p id="out"></p>',
    );
    expect(markup.problem).toBeUndefined();
    expect(markup.inputs).toEqual({
      seats: { value: '13', checked: false },
      share: { value: '20', checked: false },
      annual: { value: 'on', checked: true },
      name: { value: 'A & B', checked: false },
      plan: { value: 'team', checked: false },
      unit: { value: 'USD', checked: false },
      note: { value: 'a < b', checked: false },
    });
    // 【補足】ids には入力でない要素（<p id="out">）の ID も含まれること。
    // ui.text("out", …) のような更新先の存在確認に使われるため。
    expect([...markup.ids]).toContain('out');
  });

  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  // ブラウザ側の描画面が拒否するマークアップ（ID 重複、数字始まり ID、ID 無しの入力、
  // 未サポートの input type、multiple 付き select）を、表示前に problem として報告できることを確認する。
  it.each([
    ['<p id="a"></p><p id="a"></p>', /used more than once/],
    ['<p id="1a"></p>', /must start with an ASCII letter/],
    ['<input type="number">', /needs a unique id/],
    ['<input id="d" type="date">', /unsupported type "date"/],
    ['<select id="s" multiple></select>', /cannot use multiple/],
  ])('reports markup the view would reject: %s', (html, problem) => {
    expect(readMarkup(html).problem).toMatch(problem);
  });
});

// 【補足】checkDocument(): 生成スクリプトの初期化を実際に実行して問題を報告する部分の検証。
// 戻り値は「問題の説明文（モデルに返す）」か、問題なしなら undefined。
describe('checkDocument', () => {
  // 【補足】README とスキル（SKILL.md）に載っている ```json の例がすべてチェックを通ることを確認する。
  // ドキュメントの例をモデルが真似したときに弾かれる、という矛盾を防ぐための回帰テスト。
  // new URL(path, import.meta.url) は「このテストファイルからの相対パス」を解決する ESM の定石
  // （CommonJS の __dirname の代わり）。
  it.each(['../README.md', '../skills/generated-ui/SKILL.md'])(
    'accepts every documented example in %s',
    async (path) => {
      const text = readFileSync(new URL(path, import.meta.url), 'utf8');
      for (const [, json] of text.matchAll(/```json\n([\s\S]*?)\n```/g)) {
        await expect(checkDocument(JSON.parse(json))).resolves.toBeUndefined();
      }
    },
  );

  // 【補足】正常系: ui.on でハンドラーを登録し、初期計算 update() が成功するビューは undefined（問題なし）になる。
  it('accepts a view whose initial calculation succeeds', async () => {
    await expect(
      checkDocument(
        view(
          '<input id="workers" type="number" value="4"><output id="capacity"></output>',
          'function update(){ui.text("capacity", String(Number(ui.input("workers").value)*25));}' +
            'ui.on("workers","input",update); update();',
        ),
      ),
    ).resolves.toBeUndefined();
  });

  // 【補足】構文エラー（2 行目の余分な ")"）が「行・列番号付き」で報告されることを確認する。
  // モデルが該当箇所を特定して自己修正できるよう、位置情報は重要。
  it('names a syntax error with its location', async () => {
    await expect(
      checkDocument(
        view(
          '<input id="seats" type="number" value="5"><p id="out"></p>',
          'function render(){\nui.value("seats", String(5)));\n}\nrender();',
        ),
      ),
    ).resolves.toMatch(
      /^Script error: SyntaxError: .+ \(line 2, column \d+\)\.$/,
    );
  });

  // 【補足】初期計算中に投げられた実行時エラー（未定義の関数 total）が、メッセージと位置付きで報告される。
  it('names an error thrown by the initial calculation', async () => {
    await expect(
      checkDocument(view('<p id="out"></p>', 'ui.text("out", total());')),
    ).resolves.toBe(
      "Script error: ReferenceError: 'total' is not defined (line 1, column 16).",
    );
  });

  // 【補足】ui.copy / ui.download は「クリック処理中だけ」許される操作。
  // 初期化中に直接呼んで捕捉されなければエラーとして報告し、
  // click ハンドラー内に登録しただけ（初期化では実行されない）なら問題なしとなることを確認する。
  it('names a copy or download that initialization does not catch', async () => {
    await expect(
      checkDocument(view('<p id="out"></p>', 'ui.copy("total");')),
    ).resolves.toMatch(
      /^Script error: ui\.copy can only be called while handling a click\./,
    );
    await expect(
      checkDocument(
        view(
          '<button id="go">Go</button>',
          'ui.on("go", "click", () => ui.download("a", "text/csv", "a,b"));',
        ),
      ),
    ).resolves.toBeUndefined();
  });

  // 【補足】初期化実行時に、HTML の初期値（value="2"）が ui.input() から見えることを確認する。
  // 初期値が渡っていないと、正しいビューでも誤ってエラー扱いになってしまう。
  it('uses initial input values when it runs the calculation', async () => {
    await expect(
      checkDocument(
        view(
          '<input id="rate" type="number" value="2"><p id="out"></p>',
          'if (ui.input("rate").value !== "2") throw new Error("defaults missing");' +
            'ui.text("out", "ok");',
        ),
      ),
    ).resolves.toBeUndefined();
  });

  // 【補足】初期計算が存在しない要素 "#result" を更新したり、入力でない要素に ui.value() したりすると、
  // 表示時に効かない更新になるので、問題として報告されることを確認する。
  it('reports initial updates that target missing elements', async () => {
    await expect(
      checkDocument(view('<p id="out"></p>', 'ui.text("result", "x");')),
    ).resolves.toBe(
      'The initial calculation updates "#result", but no element has that id.',
    );
    await expect(
      checkDocument(view('<p id="out"></p>', 'ui.value("out", "x");')),
    ).resolves.toMatch(/not an input/);
  });

  // 【補足】同じ初期化の中で ui.html() が差し込んだ要素（id="n" の input）を、
  // 後続の ui.value() が対象にできることを確認する（check.ts の checkPatches() が ID を追跡する）。
  it('follows elements inserted by earlier initial updates', async () => {
    await expect(
      checkDocument(
        view(
          '<div id="slot"></div>',
          'ui.html("slot", "<input id=\\"n\\" type=\\"number\\">");' +
            'ui.value("n", "3");',
        ),
      ),
    ).resolves.toBeUndefined();
  });

  // 【補足】無限ループする初期化が、QuickJS の実行時間制限により「time limit」として報告されることを確認する。
  // 制限がないとサーバー（Node プロセス）がハングしてしまう。
  it('reports a calculation that never finishes', async () => {
    await expect(
      checkDocument(view('<p id="out"></p>', 'while (true) {}')),
    ).resolves.toMatch(/time limit/);
  });

  // 【補足】マークアップに問題があれば、スクリプト（nope() は未定義でエラーになるはず）を実行する前に
  // マークアップの問題を先に返すことを確認する。報告の優先順位の検証。
  it('reports markup problems before running the script', async () => {
    await expect(
      checkDocument(view('<input id="d" type="date">', 'nope();')),
    ).resolves.toMatch(/unsupported type "date"/);
  });
});
