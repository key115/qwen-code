import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: サイドバーのスタイルシート WebShellSidebar.module.css の「中身（ソース）」を
// 直接読み込んで、レイアウト上の重要な約束事が崩れていないかを正規表現と PostCSS の構文解析で検証する。
// - jsdom（テスト用の擬似ブラウザ）は CSS のカスケード（どのルールが最終的に効くか）を計算しないため、
//   描画結果ではなく CSS の記述そのものを固定（pin）する方式をとっている。
// - 主な対象はセッション行の操作ボタン（ピン留め・名前変更・エクスポート・削除）のオーバーレイ、
//   タッチ端末向けの表示、モバイルのドロワー表示、「もっと見る」メニューのサイズなど。
// - CSS を変更してこのテストが落ちた場合は、下の各 it のコメントにある「なぜその記述が必要か」を確認すること。

// jsdom does not compute the CSS cascade, so pin the stylesheet's source
// shape instead. The session row action overlay is `position: absolute;
// inset: 0` over the meta slot: without `pointer-events: none` on the hidden
// container it swallows row taps (including on destructive Delete); without a
// touch-media reveal, touch devices cannot reach pin/rename/export/delete
// at all; and the meta slot's width reservation must follow the same
// conditions as the reveal, or focus reserves a gutter for controls it never
// shows. Strip comments so the guards match selectors only.
//
// 日本語
// jsdom は CSS のカスケードを計算しないため、代わりにスタイルシートのソースの形を固定する。
// セッション行の操作ボタン群（オーバーレイ）はメタ情報欄の上に `position: absolute; inset: 0` で重なっている。
// - 非表示時のコンテナに `pointer-events: none` が無いと、行へのタップ（破壊的な Delete を含む）を吸い取ってしまう。
// - タッチ端末向けの media クエリでの表示が無いと、タッチ端末からピン留め/名前変更/エクスポート/削除に一切届かない。
// - メタ欄の幅確保は表示条件と同じ条件に揃える必要がある。そうでないと、フォーカス時に実際には表示しない
//   ボタンのための余白（gutter）が確保されてしまう。
// セレクタだけに一致させるため、CSS コメント（/* ... */）は取り除いておく。
// 【補足】import.meta.url は ESM で「このファイル自身の URL」を表す値。そこからの相対パスで CSS を読む。
const sidebarCss = readFileSync(
  fileURLToPath(new URL('./WebShellSidebar.module.css', import.meta.url)),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '');

/**
 * The :has() rules live inside @supports blocks with nested @media, so the
 * stylesheet is parsed instead of sliced with regex. `media(query)` returns
 * the text of the top-level @media blocks matching the query (nested blocks
 * belong to capability-guarded rule groups, not to the row-action layout
 * contract this test pins); `withoutAll(query)` is the stylesheet with every
 * @media block matching the query removed, nested ones included.
 *
 * 日本語
 * :has() を使うルールは @supports ブロックの中にあり、さらに @media が入れ子になっているため、
 * 正規表現で切り出すのではなく CSS を構文解析（parse）する。
 * `media(query)` はクエリに一致するトップレベルの @media ブロックのテキストを返す
 * （入れ子のブロックはブラウザ機能の有無で守られたルール群に属し、このテストが固定する
 * 行操作ボタンのレイアウト契約の対象外）。`withoutAll(query)` は、クエリに一致する @media ブロックを
 * 入れ子も含めてすべて取り除いたスタイルシートを返す。
 * 【注意: 実装との差異】コメント中の `media(query)` / `withoutAll(query)` という関数名は実在しない。
 * 実際の対応関数は mediaBlocks()/mediaText()（前者）と withoutMedia()（後者）。
 * 【補足】parseOnce() は呼ぶたびに新しく PostCSS の構文木（AST）を作る。withoutMedia() が木を
 * 破壊的に変更（rule.remove()）するため、毎回作り直して他の関数に影響しないようにしている。
 */
function parseOnce() {
  return postcss.parse(sidebarCss);
}

// 【補足】query に一致し、かつ親がルート（=入れ子でない）の @media ブロックを文字列の配列で返す。
function mediaBlocks(query: RegExp): string[] {
  const blocks: string[] = [];
  parseOnce().walkAtRules('media', (rule) => {
    if (!query.test(rule.params)) return;
    if (rule.parent?.type !== 'root') return;
    blocks.push(rule.toString());
  });
  return blocks;
}

// 【補足】query に一致する @media ブロックを（入れ子も含め）すべて削除した CSS 全体を返す。
// 「ホバー可能な端末向け以外の場所」でマーカーを隠していないか、の検査などに使う。
function withoutMedia(query: RegExp): string {
  const root = parseOnce();
  root.walkAtRules('media', (rule) => {
    if (query.test(rule.params)) rule.remove();
  });
  return root.toString();
}

function mediaText(query: RegExp): string {
  return mediaBlocks(query).join('\n');
}

// 【補足】hoverMedia: マウスのようにホバーできる端末向け @media ブロックの中身。
// nonHoverCss: それらを除いた残り（タッチ端末などでも効くルール）。
const hoverMedia = mediaText(/hover: hover/);
const nonHoverCss = withoutMedia(/hover: hover/);
// Coarse-pointer touch media blocks (covers phones, tablets, and Apple Pencil
// hover iPads without tripping on headless fine-pointer Linux Chromium).
// 粗いポインター（pointer: coarse）＝タッチ端末向けの media ブロック。スマホ、タブレット、
// Apple Pencil でホバーできる iPad を含みつつ、細かいポインターを持つヘッドレス Linux Chromium
// （E2E テスト環境）には誤って適用されない。
const touchMedia = mediaText(/pointer: coarse/);

// 【補足】セッション行の操作ボタン（オーバーレイ）とマーカー類のスタイル契約の検証。
describe('WebShellSidebar session row actions stylesheet', () => {
  // 【補足】非表示時の .sessionActions は透明（opacity: 0）かつクリック不可（pointer-events: none）であること。
  // これが無いと見えないボタンが行へのクリック/タップを奪い、誤って削除などが押される恐れがある。
  it('keeps the hidden actions overlay inert until revealed', () => {
    expect(sidebarCss).toMatch(
      /\.sessionActions\s*\{[^}]*opacity:\s*0;[^}]*pointer-events:\s*none;[^}]*\}/,
    );
  });

  // 【補足】ホバー可能な端末の @media 内でのみ、実行中でない行のホバー時にボタンを表示・操作可能にする。
  it('reveals the overlay on hover only where hover exists', () => {
    expect(hoverMedia).toMatch(
      /\.sessionRow:hover:not\(\.runningSession\)\s*\.sessionActions,[^}]*\{[^}]*opacity:\s*1;[^}]*pointer-events:\s*auto;/,
    );
  });

  // 【補足】キーボード操作などでボタンにフォーカスがあるとき（:focus-within）も表示・操作可能にする。
  it('reveals the overlay whenever focus is inside it', () => {
    // :focus-visible alone misses pointer-modality focus on the buttons.
    // :focus-visible だけでは、ポインター操作でボタンにフォーカスが移った場合を拾えない。
    expect(sidebarCss).toMatch(
      /\.sessionActions:focus-within,[^{]*\{[^}]*opacity:\s*1;[^}]*pointer-events:\s*auto;/,
    );
  });

  // 【補足】タッチ端末ではホバーが無いため、ボタンを重ねず通常配置（position: static）で常時表示し、
  // タップ可能にする。またマーカー（git・読み込み中・要対応・スケジュール由来アイコン）を隠さないことも確認する。
  it('keeps the actions visible and tappable on touch devices', () => {
    expect(touchMedia).toMatch(
      /\.sessionActions\s*\{[^}]*position:\s*static;[^}]*opacity:\s*1;/,
    );
    expect(touchMedia).toMatch(
      /\.sessionActionButton\s*\{[^}]*pointer-events:\s*auto;/,
    );
    // On touch the buttons share the slot with the trailing markers instead
    // of overlaying them, so the block must not hide any marker —
    // .sessionAttention is the only per-row carrier of "input needed" and
    // .sessionSourceIcon is the scheduled-task marker — nor reserve a gutter
    // for an overlay.
    // タッチ端末ではボタンが後続のマーカーと欄を共有し、上に重ならない。そのためこのブロックで
    // どのマーカーも隠してはならない（.sessionAttention は「入力が必要」を示す行ごとの唯一の表示で、
    // .sessionSourceIcon はスケジュールタスク由来の印）。また、オーバーレイ用の余白も確保しない。
    expect(touchMedia).not.toMatch(/opacity:\s*0;/);
    expect(touchMedia).not.toMatch(/min-width:\s*var\(--session-actions-width/);
    for (const marker of [
      'sessionGitIcon',
      'sessionLoading',
      'sessionAttention',
      'sessionSourceIcon',
    ]) {
      expect(nonHoverCss).not.toMatch(
        new RegExp(`[^{}]*\\.${marker}[^{}]*\\{[^{}]*opacity:\\s*0;`),
      );
    }
  });

  // 【補足】メタ欄の幅確保（min-width）は、オーバーレイが実際に出る条件（ボタン内フォーカス、
  // またはホバー可能端末でのホバー）でのみ行う。行全体のフォーカスで幅を取ると無駄な余白になる。
  it('reserves meta slot width only where the overlay can appear', () => {
    expect(sidebarCss).not.toMatch(
      /\.sessionRow:focus-within\s*\.sessionMetaSlot/,
    );
    expect(sidebarCss).toMatch(
      /\.sessionMetaSlot:has\(\.sessionActions:focus-within\),[^{]*\{[^}]*min-width:\s*var\(--session-actions-width/,
    );
    expect(hoverMedia).toMatch(
      /\.sessionRow:hover\s*\.sessionMetaSlot\s*\{[^}]*min-width:\s*var\(--session-actions-width/,
    );
  });

  it('holds the overlay width at rest on rows that show a PR badge', () => {
    // The badge sits right before the slot; growing the slot on hover slid it
    // left and put Pin under the pointer. Narrow touch rows anchor only the
    // action slot so intrinsic badge widths cannot move it outside the row.
    // PR バッジはメタ欄の直前に並ぶ。ホバー時にメタ欄が広がるとバッジが左へずれ、ポインターの下に
    // Pin ボタンが来てしまっていた（誤クリックの原因）。そのため静止時から幅を確保しておく。
    // 狭いタッチ表示の行では操作欄だけを固定位置に置き、バッジ固有の幅で行の外にはみ出さないようにする。
    expect(hoverMedia).toMatch(
      /\.sessionMetaSlotReserved\s*\{[^}]*min-width:\s*var\(--session-actions-width/,
    );
    expect(nonHoverCss).not.toMatch(/^[ \t]*\.sessionMetaSlotReserved\s*\{/m);
    expect(touchMedia).toMatch(
      /\.sessionMetaSlotReserved:has\(\.sessionActions\)\s*\{[^}]*display:\s*contents;/,
    );
    expect(touchMedia).toMatch(
      /\.sidebar\.mobileOpen\[data-narrow\]\s+\.sessionRow\s+\.sessionMetaSlotReserved\s+\.sessionActions\s*\{[^}]*position:\s*absolute;[^}]*inset:\s*2px 0 2px auto;[^}]*width:\s*var\(--session-actions-width, 26px\)/,
    );
  });

  // 【補足】狭いモバイルドロワー（mobileOpen + data-narrow）で、要対応・続行・読み込み中のマーカーがある行は
  // 補助情報を折り返し（flex-wrap）させ、操作ボタンと重ならないようにする。
  // String.raw はバックスラッシュをエスケープせずに書けるテンプレートリテラル。正規表現の部品を組み立てている。
  it('wraps auxiliary metadata rather than overlapping narrow-row actions', () => {
    const wrappedNarrowRow = String.raw`\.sidebar\.mobileOpen\[data-narrow\]\s+\.sessionRow:not\(\.archivedRow\):has\(\s*\.sessionMetaSlotReserved \.sessionAttention,\s*\.sessionMetaSlotReserved \.sessionContinuation,\s*\.sessionMetaSlotReserved \.sessionLoading\s*\)`;
    expect(touchMedia).toMatch(
      new RegExp(
        `${wrappedNarrowRow}\\s*\\{[^}]*row-gap:\\s*6px;[^}]*flex-wrap:\\s*wrap;`,
      ),
    );
    expect(touchMedia).toMatch(
      new RegExp(
        `${wrappedNarrowRow}\\s*\\.sessionMetaSlotReserved\\s*\\.sessionActions\\s*\\{\\s*inset:\\s*2px 0 auto auto;[^}]*max-height:\\s*calc\\(100% - 4px\\);`,
      ),
    );
    expect(touchMedia).toMatch(
      /\.sidebar\.mobileOpen\[data-narrow\][^}]*\.sessionMetaSlot:not\(\.sessionMetaSlotReserved\)\s+\.sessionActions\s*\{[^}]*align-self:\s*stretch;/s,
    );
    expect(touchMedia).toMatch(
      new RegExp(
        `${wrappedNarrowRow}\\s*\\.sessionStatusSlot,\\s*${wrappedNarrowRow}\\s*\\.sessionTreeToggle\\s*\\{\\s*top:\\s*12px;`,
      ),
    );
    expect(touchMedia).toMatch(
      /\.sidebar\.mobileOpen\[data-narrow\]\s+\.sessionSourceIcon\s*\{\s*height:\s*20px;/,
    );
  });

  it('hides the busy marker when a background-only row reveals its actions', () => {
    // A background-only row is not .runningSession, so hovering anywhere on
    // the row reveals the overlay — not just hovering the meta slot. Without
    // this the amber busy marker sits under the revealed action buttons.
    // バックグラウンド処理だけが動いている行は .runningSession ではないため、メタ欄に限らず行のどこを
    // ホバーしてもオーバーレイが表示される。このルールが無いと、琥珀色（amber）の処理中マーカーが
    // 表示されたボタンの下に重なって残ってしまう。
    expect(hoverMedia).toMatch(
      /\.sessionRow:hover:not\(\.runningSession\)\s*\.sessionLoading,[^{]*\{[^}]*opacity:\s*0;/,
    );
  });

  it('keeps the background busy marker on the warning token', () => {
    // The amber is what makes a background-only row read as busy rather than
    // merely spinning, and the component test can only see the class name.
    // Swapping the token for the muted one would keep every suite green, so
    // pin the declaration itself. Prettier wraps the color-mix across lines,
    // so the body must not be assumed to sit on one line.
    // 琥珀色こそが「バックグラウンドのみの行が単に回っているのではなく処理中」と読める要素であり、
    // コンポーネントのテストはクラス名しか見られない。トークンを控えめな色（muted）に差し替えても
    // 他のテストはすべて通ってしまうため、宣言そのものを固定する。Prettier が color-mix を複数行に
    // 折り返すので、本体が 1 行に収まっている前提を置いてはいけない。
    expect(sidebarCss).toMatch(
      /\.sessionLoadingBackground\s*\{[^}]*border-top-color:\s*var\(--warning-color/,
    );
    expect(sidebarCss).toMatch(
      /\.sessionLoadingBackground\s*\{[^}]*border-color:\s*color-mix\([^)]*var\(--warning-color/,
    );
  });

  // 【補足】状態ドットの色を検証する。トップレベルのルールを走査し、
  // 1. 基本の .sessionStatusDot は青（--agent-blue-500）
  // 2. 実行中の .sessionStatusDotRunning は成功色（--success-color）
  // 3. 実行中ルールが基本ルールより後に書かれている（CSS は後勝ちなので、順序が逆だと青で上書きされる）
  // ことを確認する。order は出現順を数えるためのカウンタ。
  it('keeps the running and active-work status dot on the success token', () => {
    let baseColor: string | undefined;
    let runningColor: string | undefined;
    let baseOrder = -1;
    let runningOrder = -1;
    let order = 0;

    parseOnce().walkRules((rule) => {
      if (rule.parent?.type !== 'root') return;
      if (rule.selector === '.sessionStatusDot') {
        rule.walkDecls('color', (decl) => {
          baseColor = decl.value;
          baseOrder = order++;
        });
      } else if (rule.selector === '.sessionStatusDotRunning') {
        rule.walkDecls('color', (decl) => {
          runningColor = decl.value;
          runningOrder = order++;
        });
      }
    });

    expect(baseColor).toMatch(/^var\(\s*--agent-blue-500(?:\s*,|\s*\))/);
    expect(runningColor).toMatch(/^var\(\s*--success-color(?:\s*,|\s*\))/);
    expect(runningOrder).toBeGreaterThan(baseOrder);
  });

  // 【補足】オーバーレイ内にフォーカスがあるときは、行末のマーカー類を隠すルールが各マーカーに存在すること。
  it('hides the trailing markers whenever the overlay is revealed', () => {
    for (const marker of [
      'sessionGitIcon',
      'sessionLoading',
      'sessionAttention',
      'sessionSourceIcon',
    ]) {
      expect(sidebarCss).toMatch(
        new RegExp(
          `\\.sessionMetaSlot:has\\(\\.sessionActions:focus-within\\) \\.${marker},`,
        ),
      );
    }
  });

  // 【補足】タッチ端末とモバイルドロワーで、タップしやすい大きさ（36〜40px）の当たり判定を確保すること、
  // および「hover: none」を条件に使っていない（細かいポインターなのにホバー不可な環境で誤適用しない）ことを確認する。
  // 長押し時の -webkit-touch-callout: none は iOS の長押しメニューを抑止する指定。
  it('covers coarse-pointer touch devices and mobile drawers with enlarged touch targets without tripping on fine-pointer hover:none', () => {
    expect(touchMedia).toMatch(/@media\s+\(pointer:\s*coarse\)/);
    expect(mediaText(/hover:\s*none\)\s*,/)).toBe('');
    expect(touchMedia).toMatch(
      /\.sidebar:not\(\[data-narrow\]\)\s+\.sessionRow:not\(\.archivedRow\)\s*\{[^}]*min-height:\s*40px;[^}]*-webkit-touch-callout:\s*none;/,
    );
    expect(touchMedia).toMatch(
      /\.sidebar:not\(\[data-narrow\]\)\s+\.sessionRow:not\(\.archivedRow\)\s+\.sessionActionButton\s*\{[^}]*width:\s*36px;[^}]*height:\s*36px;/,
    );
    expect(touchMedia).toMatch(
      /\.workspaceHeaderActions\[data-workspace-actions\]\s*\{[^}]*position:\s*static;[^}]*visibility:\s*visible;/,
    );
    expect(touchMedia).toMatch(
      /\.sessionGroupHeaderActions\s*\{[^}]*opacity:\s*1;/,
    );
    expect(sidebarCss).toMatch(
      /\.sidebar\.mobileOpen\s+\.sessionRow:not\(\.archivedRow\)\s+\.sessionActions\s*\{[^}]*position:\s*static;[^}]*opacity:\s*1;/,
    );
    // Sheet copy-Session-ID button sizes by flex-basis (>= 36px), not width alone.
    // シート表示のセッション ID コピーボタンは、width だけでなく flex-basis（36px 以上）でサイズを決める。
    expect(sidebarCss).toMatch(
      /\.sessionDetailsCopyButtonSheet\s*\{[^}]*width:\s*40px;[^}]*height:\s*40px;[^}]*flex:\s*0 0 40px;/,
    );
    // Focus-within marker-hide rules are scoped to fine hover pointers, and
    // in-flow mobile drawer rows keep trailing status/attention markers visible.
    // フォーカス時にマーカーを隠すルールは細かいポインターでホバーできる端末に限定し、
    // 通常配置のモバイルドロワーの行では、行末の状態/要対応マーカーを表示したままにする。
    expect(sidebarCss).not.toMatch(/@media\s+\(hover:\s*hover\)\s*\{/);
    expect(sidebarCss).toMatch(
      /\.sidebar\.mobileOpen\s+\.sessionRow:not\(\.archivedRow\)\s+\.sessionMetaSlot[\s\S]*?\.sessionAttention[\s\S]*?opacity:\s*1;/,
    );
    // Long-press scale feedback honors prefers-reduced-motion.
    // 長押し時の拡大縮小アニメーションは、OS の「視差効果を減らす（prefers-reduced-motion）」設定を尊重する。
    expect(sidebarCss).toMatch(
      /@media\s+\(prefers-reduced-motion:\s*reduce\)\s*\{\s*\.sessionRow\[data-pressing='true'\]\s*\{[^}]*transform:\s*none;[^}]*transition:\s*none;/,
    );
  });
});

// 【補足】フッターの「もっと見る（more）」メニューのスタイル検証。
describe('WebShellSidebar more-menu stylesheet', () => {
  // 【補足】メニュー幅を英語前提の固定 240px にせず、最長ラベルに合わせて広げる（max-content）。
  // 日本語・中国語など翻訳後のラベル長が異なる場合に文字が切れないようにするため。
  it('sizes the popup to its longest label instead of a fixed English width', () => {
    expect(sidebarCss).toMatch(
      /\.moreMenu\s*\{[^}]*width:\s*max-content;[^}]*min-width:\s*240px;[^}]*max-width:\s*min\(22rem,\s*calc\(100vw - 24px\)\);/,
    );
    expect(sidebarCss).not.toMatch(/\.moreMenu\s*\{[^}]*[^-\w]width:\s*240px;/);
  });

  // 【補足】メニュー各行の高さを 36px に揃え、ラベルは左寄せ・折り返しなし・はみ出しは省略記号（…）にする。
  it('keeps more-menu rows a uniform height with left-aligned, unwrapped labels', () => {
    expect(sidebarCss).toMatch(
      /\.moreMenu \.footerButton,\s*\.moreMenu \.collapseButton,[\s\S]*?height:\s*36px;[\s\S]*?text-align:\s*start;/,
    );
    expect(sidebarCss).toMatch(
      /\.moreMenu \.footerButtonLabel,\s*\.moreMenu \.collapseButton > span\s*\{[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;[^}]*text-align:\s*start;/,
    );
  });
});
