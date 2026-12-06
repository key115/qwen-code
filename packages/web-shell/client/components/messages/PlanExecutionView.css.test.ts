import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// jsdom does not compute the CSS cascade, so pin the stylesheet's source
// shape instead. The DAG reserves bottom padding for its layer-spanning
// return lanes, and that reservation has to use the same pitch that places
// the lanes: TS owns `EDGE_LANE_HEIGHT` and the canvas placed lanes at
// `lane * EDGE_LANE_HEIGHT`, while the stylesheet re-stated the pitch as a
// literal `9px`. Raising the constant alone left the reservation short, the
// clamp pinned the outer lanes together, and layer-spanning edges overlapped
// again — the exact defect the lanes exist to fix — with no test signal,
// because the lane test mocks `offsetHeight` directly. Strip comments so the
// guards match declarations only, not prose about them.
//
// 日本語
// jsdom は CSS のカスケード（どのルールが最終的に効くか）を計算しないので、代わりに
// スタイルシートのソースの形そのものを固定（pin）する。DAG（依存グラフ）は、複数レイヤーを
// またいで戻る線（return lane）のために下側の余白を確保しているが、その余白はレーンを配置するのと
// 同じ間隔（pitch）で計算しなければならない。TS 側が `EDGE_LANE_HEIGHT` を持ち、キャンバスは
// `lane * EDGE_LANE_HEIGHT` の位置にレーンを置いていたのに、スタイルシートは間隔を
// リテラル `9px` として書き直していた。そのため定数だけを増やすと余白が足りなくなり、
// 位置の上限制限（clamp）で外側のレーン同士がくっつき、レイヤーをまたぐ辺が再び重なった。
// これはレーンが本来解決するはずの不具合そのものだが、レーンのテストは `offsetHeight` を
// 直接モックしているためテストでは検出できなかった。コメントを取り除き、
// ガードがコメント文ではなく宣言だけにマッチするようにする。
//
// 【補足】このファイルの役割: PlanExecutionView.module.css と PlanExecutionView.tsx を
// テキストとして読み込み、正規表現で「CSS ルールの書き方」を検証する静的テスト。
// jsdom（Node 上の疑似 DOM）は CSS のレイアウト・カスケードを計算しないため、
// 見た目の不具合（ポートの切れ、選択時の色、省略記号、スマホ幅でのスクロールなど）は
// 通常のコンポーネントテストでは捕まえられない。その代わりに、過去に起きた退行の原因と
// なったソースの形を禁止/要求する。挙動のテストは PlanExecutionView.derivation.test.tsx 等にある。
// `new URL('./x', import.meta.url)` は ESM で「このファイルからの相対パス」を得る定型句
// （CommonJS の __dirname 相当）。
const planCss = readFileSync(
  fileURLToPath(new URL('./PlanExecutionView.module.css', import.meta.url)),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '');
const planSource = readFileSync(
  fileURLToPath(new URL('./PlanExecutionView.tsx', import.meta.url)),
  'utf8',
);

describe('PlanExecutionView stylesheet', () => {
  // 【補足】レーン間隔は TS の EDGE_LANE_HEIGHT（PlanExecutionView.tsx）を唯一の情報源とし、
  // TS がインラインスタイルで CSS 変数 `--plan-edge-lane-height` として渡したものを
  // `.dagCanvas` の余白計算で var() 参照していることを確認する。
  it('takes the edge-lane pitch from TS instead of restating it', () => {
    const canvas = planCss.match(/\.dagCanvas\s*\{[^}]*\}/)?.[0];
    expect(canvas).toBeTruthy();
    expect(canvas).toMatch(/var\(--plan-edge-lane-height/);
    // The literal that used to stand in for the constant must not return
    // anywhere in the reservation.
    // 以前定数の代わりに書かれていたリテラル（9px）が、余白計算のどこにも復活してはならない。
    expect(canvas).not.toMatch(/--plan-edge-lanes\)\s*\*\s*9px/);
    // No second copy of the constant as a var() fallback either: the pitch
    // has one source, and the default only covers the zero-lane case.
    // var() のフォールバック値として定数の 2 つ目のコピーを置くのも禁止。間隔の情報源は 1 つだけで、
    // 既定値はレーンが 0 本の場合だけをカバーする。
    expect(canvas).not.toMatch(/--plan-edge-lane-height,\s*9px/);
    // TS has to actually publish it, or the fallback silently takes over.
    // TS 側が実際に変数を出力していなければ、黙ってフォールバックが使われてしまう。
    expect(planSource).toMatch(
      /'--plan-edge-lane-height':\s*`\$\{EDGE_LANE_HEIGHT\}px`/,
    );
  });

  // The output port is positioned at `right: -4px`, deliberately outside the
  // node's box, so the node must not clip its overflow — and the status rule
  // must therefore be a border, which border-radius clips natively, rather
  // than a pseudo-element that would need `overflow: hidden` to be rounded.
  // Neither half of that is visible to jsdom or to a green unit run.
  //
  // 日本語
  // 出力ポートは `right: -4px` で意図的にノードの枠の外に配置されているため、ノードは
  // はみ出し部分を切り取って（clip して）はならない。したがってステータスを示す線は、
  // `overflow: hidden` がないと角丸にできない疑似要素（::before）ではなく、border-radius で
  // 自然に角が丸まる border でなければならない。どちらの条件も jsdom や単体テストの成功では見えない。
  it('keeps the node unclipped so its outgoing port survives', () => {
    const node = planCss.match(/(^|\n)\.node\s*\{[^}]*\}/)?.[0];
    expect(node).toBeTruthy();
    expect(node).not.toMatch(/overflow:\s*hidden/);
    expect(node).toMatch(/border-left:\s*3px solid var\(--node-rule\)/);
    expect(planCss).not.toMatch(/\.node::before\s*\{/);
    expect(planCss).toMatch(
      /\.dagCanvas\s+\.node\[data-plan-output='true'\]::after\s*\{[^}]*right:\s*-4px/,
    );
    // Clipping on ANY rule whose subject is `.node` — a status variant,
    // attention, selection, a `:has()` state, the media-scoped copies — cuts
    // the port just as surely as clipping on the base rule, and jsdom never
    // sees it. Walk every rule block and clear every `.node` subject of
    // overflow clipping; rules that merely descend from `.node` (such as
    // `.node[...] .nodeGlyph`) keep their own overflow business, as do the
    // chip and title rules that clip legitimately.
    //
    // 日本語
    // 主体（subject）が `.node` であるルールなら、どれで clip しても（ステータス別、注意表示、選択、
    // `:has()` による状態、メディアクエリ内のコピーなど）基本ルールで clip するのと同様にポートが
    // 切れてしまい、jsdom はそれに気づかない。そこで全ルールブロックを走査し、`.node` が主体の
    // セレクタすべてに overflow の clip がないことを確かめる。`.node` の子孫を対象にするだけのルール
    // （`.node[...] .nodeGlyph` など）や、正当に clip しているチップ・タイトルのルールは対象外。
    //
    // 【補足】手順:
    //  1. @media などのアットルールの前置き部分を削除し、中のルールを平坦化する。
    //  2. `セレクタ一覧 { 本文 }` を順に取り出し、本文に overflow: hidden/clip があるものだけ見る。
    //  3. セレクタをカンマで分け、結合子（空白・>・+・~）で区切った最後の要素＝主体を取り出す。
    //  4. 主体が `.node`（`.nodeGlyph` のような別クラス名は除く）なら違反として記録する。
    const clipped: string[] = [];
    // At-rules wrap rules without adding a selector subject of their own, so
    // unwrap their preludes and scan the inner rules like top-level ones
    // (the leftover closing braces are lone text no block regex matches).
    // アットルールはルールを包むだけで独自のセレクタ主体を持たないので、前置き部分を外して中のルールを
    // トップレベルと同じように走査する（残った閉じ括弧は単独の文字で、どのブロック用正規表現にもマッチしない）。
    const unwrapped = planCss.replace(/@[a-z-]+[^{]*\{/gi, '');
    for (const [, selectorList, body] of unwrapped.matchAll(
      /([^{}]+)\{([^}]*)\}/g,
    )) {
      if (!/overflow:\s*(hidden|clip)/.test(body)) continue;
      for (const selector of selectorList.split(',')) {
        const subject =
          selector
            .trim()
            .split(/\s*[>+~\s]\s*/)
            .pop() ?? '';
        if (/\.node(?![A-Za-z0-9-])/.test(subject)) {
          clipped.push(selector.trim());
        }
      }
    }
    expect(clipped).toEqual([]);
  });

  // The selected rule's `border-color` shorthand expands to
  // border-left-color and outranks the base rule's
  // `border-left: 3px solid var(--node-rule)` longhand (0,2,0 beats 0,1,0)
  // while the 3px width survives — so a selected blocked/ready node, whose
  // rule is deliberately transparent, grew a 3px muted left bar and
  // selection read as a status change. jsdom computes no cascade, so the
  // re-pin is asserted at the source.
  //
  // 日本語
  // 選択時ルールの `border-color` 一括指定（shorthand）は border-left-color にも展開され、詳細度
  // （0,2,0 は 0,1,0 に勝つ）により基本ルールの `border-left: 3px solid var(--node-rule)` の色を
  // 上書きする一方で 3px の幅は残る。その結果、ステータス線を意図的に透明にしている
  // blocked/ready のノードを選択すると、3px のくすんだ左線が現れ、選択がステータス変化のように
  // 見えてしまった。jsdom はカスケードを計算しないため、色の再指定はソース上で検証する。
  it('keeps selection off the status rule', () => {
    const selected = planCss.match(
      /(^|\n)\.node\[data-selected='true'\]\s*\{[^}]*\}/,
    )?.[0];
    expect(selected).toBeTruthy();
    expect(selected).toMatch(/border-left-color:\s*var\(--node-rule\)/);
  });

  // `text-overflow` applies to a block container's own inline content, so
  // declaring it on the inline-flex chip did nothing: the title sat in an
  // anonymous flex item and was clipped with no ellipsis. jsdom computes no
  // layout, so this is pinned at the source instead.
  //
  // 日本語
  // `text-overflow` はブロックコンテナ自身のインライン内容にしか効かないため、inline-flex の
  // チップに宣言しても何も起きなかった。タイトルは匿名の flex アイテムに入り、省略記号（…）なしで
  // 切り取られていた。jsdom はレイアウトを計算しないので、代わりにソース上で固定する。
  it('puts dependency truncation on the title, not the flex box', () => {
    for (const name of ['dependencyChip', 'dependencyLink']) {
      const rule = planCss.match(
        new RegExp(`(^|\\n)\\.${name}\\s*\\{[^}]*\\}`),
      )?.[0];
      expect(rule).toBeTruthy();
      expect(rule).toMatch(/display:\s*inline-flex/);
      expect(rule).not.toMatch(/text-overflow/);
    }
    const title = planCss.match(
      /\.dependencyChip\s+\.dependencyTitle,\s*\n\s*\.dependencyLink\s+\.dependencyTitle\s*\{[^}]*\}/,
    )?.[0];
    expect(title).toMatch(/text-overflow:\s*ellipsis/);
    // `text-overflow` only takes effect on a box whose own `overflow` is
    // hidden; overflow is not inherited, and the chip's own clipping does
    // not reach the title span, so the declaration must live on this rule.
    // `text-overflow` は自身の `overflow` が hidden のボックスでしか効かない。overflow は継承されず、
    // チップ自身の clip もタイトルの span には届かないので、宣言はこのルールに置く必要がある。
    expect(title).toMatch(/overflow:\s*hidden/);
    // 【補足】flex アイテムは既定で min-width: auto のため内容より縮まず、省略が起きない。0 にして縮めるようにする。
    expect(title).toMatch(/min-width:\s*0/);
    // The `> span` rules mute every direct-child span, the title included;
    // without its own colour the title would render muted while the chip's
    // `color: var(--foreground)` applies to no rendered text.
    // `> span` のルールは直下の span をすべて（タイトルも含めて）くすんだ色にする。タイトルに独自の色が
    // なければくすんで表示され、チップの `color: var(--foreground)` はどの表示テキストにも効かなくなる。
    expect(title).toMatch(/color:\s*var\(--foreground\)/);
  });

  it('declares the attention tone after every status tone', () => {
    // All these selectors carry the same specificity, so the cascade lets
    // the later rule win. Attention co-occurs with every status (a linked
    // agent task can fail under any of them), so the attention rule must
    // stay declared after every status tone, or a node that needs attention
    // would wear its status ring instead of the attention tone its comment
    // promises — whichever status block a later edit regroups.
    //
    // 日本語
    // これらのセレクタはすべて同じ詳細度なので、カスケードでは後に書かれたルールが勝つ。
    // 注意表示（attention）はどのステータスとも同時に起こりうる（紐づくエージェントタスクは
    // どのステータス下でも失敗しうる）ため、attention ルールは全ステータスの色指定より後に
    // 宣言されていなければならない。さもないと注意が必要なノードが、コメントで約束している
    // 注意色ではなくステータスの枠色で表示される。後の編集でステータスのブロックをどう並べ替えても同じ。
    const attentionAt = planCss.indexOf(".node[data-attention='true']");
    expect(attentionAt).toBeGreaterThan(-1);
    for (const status of [
      'completed',
      'running',
      'in_progress',
      'paused',
      'blocked',
      'ready',
    ]) {
      const statusAt = planCss.indexOf(`.node[data-status='${status}']`);
      expect(statusAt).toBeGreaterThan(-1);
      expect(attentionAt).toBeGreaterThan(statusAt);
    }
  });

  it('narrows the DAG lane at two viewport steps', () => {
    // Three 240px lanes plus two 64px gutters exceed a phone viewport, so the
    // canvas scrolled in both axes at once and the horizontal scroll hid the
    // layer the vertical scroll was looking for.
    // 240px のレーン 3 本と 64px の溝（gutter）2 本の合計はスマホの画面幅を超えるため、キャンバスが
    // 縦横両方向に同時にスクロールし、横スクロールが縦スクロールで探しているレイヤーを隠してしまっていた。
    expect(planCss).toMatch(
      /\.dagCanvas\s+\.layer\s*\{[^}]*flex:\s*0\s+0\s+var\(--plan-layer-width/,
    );
    // Pinned as the source shape, not as an outcome: jsdom computes no
    // cascade and no layout, so this cannot assert that a plan of a given
    // depth stops scrolling — only that both steps exist and narrow.
    // 結果ではなくソースの形として固定している。jsdom はカスケードもレイアウトも計算しないので、
    // ある深さのプランがスクロールしなくなることは検証できず、2 段階のブレークポイントが存在して
    // 幅を狭めていることだけを確認する。
    const narrow = planCss.match(
      /@media\s*\(max-width:\s*720px\)\s*\{[\s\S]*?\n\}/,
    )?.[0];
    // The width pin names the block's owner selector too: a declaration
    // moved onto a selector `.layer` never reads from must fail the guard
    // even though the value still appears inside the media block.
    // 幅の検証では、宣言を持つセレクタ（.dagCanvas）まで指定する。`.layer` が参照しないセレクタへ
    // 宣言が移された場合、値がメディアブロック内に残っていてもガードを失敗させるため。
    expect(narrow).toMatch(/\.dagCanvas\s*\{[^}]*--plan-layer-width:\s*168px/);
    // The fit also rests on the paired gutter narrowing: dropping it falls
    // back to the base 64px gap, putting a three-layer plan past the
    // viewport this step exists to fit.
    // 画面に収まるかは、対になる溝幅の縮小にも依存する。それを消すと基本の 64px の間隔に戻り、
    // 3 レイヤーのプランがこの段階で収めたい画面幅をはみ出してしまう。
    expect(narrow).toMatch(/gap:\s*32px/);
    const narrower = planCss.match(
      /@media\s*\(max-width:\s*480px\)\s*\{[\s\S]*?\n\}/,
    )?.[0];
    expect(narrower).toMatch(
      /\.dagCanvas\s*\{[^}]*--plan-layer-width:\s*116px/,
    );
    // Same pairing at the phone step: 3×116px lanes only fit because the
    // gap narrows to 18px and the canvas padding to 6px a side
    // (3×116 + 2×18 + 2×6 = 396px). Dropping any of the three restores
    // the two-axis scroll the step was added to remove.
    // スマホ幅の段階でも同様の組み合わせが必要。116px のレーン 3 本が収まるのは、間隔が 18px、
    // キャンバスの左右パディングが 6px ずつに縮むからである（3×116 + 2×18 + 2×6 = 396px）。
    // 3 つのどれか 1 つでも消すと、この段階で解消したかった縦横同時スクロールが復活する。
    expect(narrower).toMatch(/gap:\s*18px/);
    expect(narrower).toMatch(/padding-right:\s*6px/);
    expect(narrower).toMatch(/padding-left:\s*6px/);
  });

  it('keeps the sr-only dependency summary off screen', () => {
    // The interactive graph states its dependencies to assistive tech only,
    // because the visible chip row is deliberately off there and the drawn
    // edges are aria-hidden. That only holds while the summary shares the
    // status word's screen-reader clipping: dropping it from this selector
    // list turns the summary into a visible row — the very thing the diff
    // removed — with no test signal, since jsdom computes no cascade and the
    // component test can only see the class name.
    //
    // 日本語
    // 操作可能なグラフは依存関係を支援技術（スクリーンリーダー等）にだけ伝える。表示上の
    // チップ行は意図的にそこでは非表示で、描かれた辺は aria-hidden だからである。これが成り立つのは
    // 依存関係の要約がステータス文言と同じスクリーンリーダー専用の clip を共有している間だけで、
    // このセレクタ一覧から外すと要約が目に見える行になってしまう（まさに変更で取り除いたもの）。
    // jsdom はカスケードを計算せず、コンポーネントテストからはクラス名しか見えないため、テストでは気づけない。
    // 【補足】sr-only は「画面には見えないが読み上げられる」定番の CSS パターン
    // （position: absolute + 1px 四方 + clip で視覚的に隠す）。display: none だと読み上げられなくなる。
    const srOnly = planCss.match(
      /(^|\n)\.nodeStatusText,\s*\n\s*\.nodeDependencyText\s*\{[^}]*\}/,
    )?.[0];
    expect(srOnly).toBeTruthy();
    expect(srOnly).toMatch(/position:\s*absolute/);
    expect(srOnly).toMatch(/clip-path:\s*inset\(50%\)/);
    expect(srOnly).toMatch(/width:\s*1px/);
    expect(srOnly).toMatch(/height:\s*1px/);
    expect(srOnly).toMatch(/overflow:\s*hidden/);
  });
});
