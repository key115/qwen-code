import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// jsdom does not compute the CSS cascade, so pin the stylesheet's source
// shape instead. A `.inspector button` descendant reset (specificity 0,1,1)
// silently outranks the single-class (0,1,0) styles it envelops — this file's
// .expandButton typography — and preflight.css already normalizes every
// button at zero specificity, so the reset must not return. Likewise a bare
// `.summaryHeading span` rule reaches the .summaryCount pill (a direct child
// of .summaryHeading) and overrides its declared tone and size; the label
// rule must stay scoped to the heading's inner div. Strip comments so the
// guards match selectors only, not prose about them.
//
// 日本語
// jsdom はカスケード計算をしないので、代わりにスタイルシートのソースの形を固定する。
// `.inspector button` という子孫リセット（詳細度 0,1,1）は、その内側の単一クラス（0,1,0）のスタイル
// — このファイルの .expandButton の文字スタイル — を気付かないうちに上書きしてしまう。preflight.css が
// すでに詳細度ゼロで全ボタンを正規化しているので、このリセットを復活させてはいけない。同様に、
// 素の `.summaryHeading span` ルールは .summaryCount のピル（.summaryHeading の直接の子）にまで届き、
// その色調とサイズを上書きしてしまうため、ラベル用ルールは見出し内の div に限定しておく必要がある。
// コメントは除去し、ガードがコメント中の説明文ではなくセレクタだけにマッチするようにする。
//
// 【補足】SessionWorkflowInspector.module.css をテキストとして読み込み、正規表現でセレクタを検査する。
// 見た目の崩れは単体テストでもビジュアルテストでも検出しにくいため、原因となるセレクタの形を直接固定している。
const inspectorCss = readFileSync(
  fileURLToPath(
    new URL('./SessionWorkflowInspector.module.css', import.meta.url),
  ),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '');

describe('SessionWorkflowInspector stylesheet', () => {
  // 【補足】`.inspector button { font: ... }` や `color: inherit` のような子孫ボタン一括リセットが無いこと。
  it('never resets `.inspector button` descendants', () => {
    expect(inspectorCss).not.toMatch(
      /\.inspector\s+button\s*\{[^}]*(font:|color:\s*inherit)/,
    );
  });

  // 【補足】ラベル用の span ルールが `.summaryHeading > div span` に限定され、件数ピルに及ばないこと。
  it('scopes the summary label rule away from the count pill', () => {
    expect(inspectorCss).not.toMatch(/\.summaryHeading\s+span/);
    expect(inspectorCss).toMatch(/\.summaryHeading\s*>\s*div\s+span/);
  });

  // `.activityList > button` (0,1,1) declares the four-column activity grid
  // for every direct-child button. A control styled with a bare class (0,1,0)
  // loses to it and has its label auto-placed into the 52px first column,
  // wrapping to three or four lines with three empty columns beside it —
  // invisible to jsdom, to the visuals suite and to a green unit run, so it
  // is pinned here at the source.
  //
  // 日本語
  // `.activityList > button`（詳細度 0,1,1）は、直接の子であるすべてのボタンに 4 列のアクティビティ用
  // グリッドを宣言している。素のクラス（0,1,0）でスタイルしたコントロールはこれに負け、ラベルが
  // 幅 52px の 1 列目に自動配置されて 3〜4 行に折り返し、横に空の 3 列が並んでしまう。これは jsdom にも
  // ビジュアルテストにも通常の単体テストにも見えないため、ここでソースとして固定する。
  // 【補足】「すべて表示」ボタン（.showAllActivity）は `.activityList > button.showAllActivity` と書いて
  // 詳細度で勝ち、さらに display:block / grid-template-columns:none でグリッドを打ち消す必要がある。
  it('lets the show-all control out-specify the activity grid', () => {
    expect(inspectorCss).toMatch(
      /\.activityList\s*>\s*button\.showAllActivity\s*\{/,
    );
    expect(inspectorCss).not.toMatch(/(^|\n)\.showAllActivity\s*\{/);
    const rule = inspectorCss.match(
      /\.activityList\s*>\s*button\.showAllActivity\s*\{[^}]*\}/,
    )?.[0];
    // It must actually undo the inherited grid, not merely win the cascade.
    // カスケードで勝つだけでなく、継承したグリッド指定を実際に打ち消していなければならない。
    expect(rule).toMatch(/display:\s*block/);
    expect(rule).toMatch(/grid-template-columns:\s*none/);
  });

  // Same collision, already fixed for the wrapping metrics row: keep both
  // pinned so neither regresses to a bare class.
  //
  // 日本語
  // 折り返すメトリクス行（.metrics）では同じ衝突をすでに修正済み。どちらも素のクラスに戻らないよう両方固定する。
  it('lets the metrics row out-specify its single-line row styles', () => {
    expect(inspectorCss).toMatch(/\.linkedAgents\s+button\s+small\.metrics/);
    expect(inspectorCss).toMatch(/\.deliverables\s+button\s+small\.metrics/);
  });

  // The dependency chip's parent <li> is the flex item of .dependencyList;
  // its default min-width: auto floored it at the title's full nowrap
  // width, so the chip grew out of its column and the title's ellipsis
  // never engaged. jsdom computes no layout, so the shrink floor is pinned
  // at the source.
  //
  // 日本語
  // 依存チップの親 <li> は .dependencyList の flex アイテムである。flex アイテムの既定値 min-width: auto に
  // より、幅の下限がタイトルの折り返しなし全幅になってしまい、チップが列からはみ出してタイトルの
  // 省略記号（ellipsis）が効かなかった。jsdom はレイアウトを計算しないので、縮小の下限をソースで固定する。
  it('lets the dependency list item shrink so the chip ellipsis engages', () => {
    const rule = inspectorCss.match(
      /\.dependencyList\s*>\s*li\s*\{[^}]*\}/,
    )?.[0];
    expect(rule).toBeTruthy();
    expect(rule).toMatch(/min-width:\s*0/);
    expect(rule).toMatch(/max-width:\s*100%/);
  });
});
