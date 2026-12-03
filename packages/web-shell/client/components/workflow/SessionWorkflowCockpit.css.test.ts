import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// jsdom does not compute the CSS cascade, so pin the stylesheet's source
// shape instead. A `.cockpit button` descendant reset (specificity 0,1,1)
// silently outranks the single-class (0,1,0) styles it envelops — this file's
// .backButton and the embedded PlanExecutionView's nested rows — and the
// matching :focus-visible form (0,2,1) stacks a second outline over
// PlanExecutionView's deliberate node focus rules. preflight.css already
// normalizes every button at zero specificity, so the reset must not return.
// Strip comments so the guards match selectors only, not prose about them.
//
// 日本語
// jsdom（テストで使う疑似ブラウザ）は CSS のカスケード計算をしないため、代わりにスタイルシートの
// ソースの形をテストで固定する。`.cockpit button` という子孫セレクタのリセット（詳細度 0,1,1）は、
// その内側にある単一クラス（0,1,0）のスタイル — このファイルの .backButton や、埋め込まれた
// PlanExecutionView の入れ子の行 — を気付かないうちに上書きしてしまう。また対応する :focus-visible
// 版（0,2,1）は、PlanExecutionView が意図して定義したノードのフォーカス表示の上に 2 本目の枠線を重ねる。
// preflight.css がすでに詳細度ゼロで全ボタンを正規化しているので、このリセットを復活させてはいけない。
// コメントは除去し、ガードがコメント中の説明文ではなくセレクタだけにマッチするようにする。
//
// 【補足】readFileSync で CSS Modules ファイル（SessionWorkflowCockpit.module.css）を文字列として読み、
// 正規表現で「書いてはいけないセレクタ」「書かれているべきセレクタ」を検査する。
// import.meta.url は ESM で「このファイル自身の URL」を表し、相対パス解決に使う（CommonJS の __dirname 相当）。
const cockpitCss = readFileSync(
  fileURLToPath(
    new URL('./SessionWorkflowCockpit.module.css', import.meta.url),
  ),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '');

describe('SessionWorkflowCockpit stylesheet', () => {
  // 【補足】上記の理由で禁止している `.cockpit button` の子孫リセット、および空状態用 .emptyCockpit 配下の
  // button へ font を一括指定するルールが存在しないこと。
  it('never targets `.cockpit button` descendants', () => {
    expect(cockpitCss).not.toMatch(/\.cockpit\s+button/);
    expect(cockpitCss).not.toMatch(/\.emptyCockpit\s+button\s*\{[^}]*font:/);
  });

  // 【補足】フォーカスリングはコックピット自身のボタン（戻るボタン・空状態のボタン）に限定して指定されていること。
  it("scopes the focus ring to the cockpit's own buttons", () => {
    expect(cockpitCss).toMatch(/\.backButton:focus-visible/);
    expect(cockpitCss).toMatch(/\.emptyCockpit\s+button:focus-visible/);
  });

  // 【補足】.canvas が flex コンテナで、直下の section（埋め込まれた DAG 表示）が min-height:0 と flex 指定を持つこと。
  // これがないと DAG（有向非巡回グラフ）表示領域が親の高さを受け取れず、スクロールや高さ計算が崩れる。
  it('passes the page height to the embedded DAG viewport', () => {
    expect(cockpitCss).toMatch(/\.canvas\s*\{[^}]*display:\s*flex/);
    expect(cockpitCss).toMatch(
      /\.canvas\s*>\s*section\s*\{[^}]*min-height:\s*0[^}]*flex:/,
    );
  });
});
