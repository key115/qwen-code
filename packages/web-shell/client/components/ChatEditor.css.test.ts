import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss, { type ChildNode, type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';
import { TOUCH_COMPOSER_QUERY } from '../hooks/useIsTouchComposer';

// 【補足】このファイルの役割: チャット入力欄（ChatEditor.tsx）のスタイルシート
// ChatEditor.module.css を postcss（CSS パーサー）で構文木に変換し、特定のセレクターに
// どの宣言が書かれているかを「ソースの形」として固定するテスト。
// ブラウザで実際の見た目を確かめる代わりに、壊れやすい CSS ルール
// （Plan チップの × マーク、タグの右余白、モデル選択シートのタッチ向けサイズ、
// モバイル拡大エディタの高さ、Git ブランチ表示の点）を機械的に監視する。
// 振る舞い側（DOM の属性など）は ChatEditor.test.tsx が検証する。

// jsdom does not compute the cascade, so pin the stylesheet's source shape
// instead. The Plan chip's close mark is stacked over the Plan icon and the
// two trade places through opacity alone, so one stray rule is enough to show
// the mark at rest, to hide both, or to leave a chip too narrow for its label
// as a bare × that names nothing.
//
// 日本語
// jsdom はカスケード（どの CSS ルールが最終的に適用されるかの計算）を行わないため、
// 代わりにスタイルシートのソース上の形を固定する。Plan チップの閉じる × マークは
// Plan アイコンの上に重ねてあり、両者は opacity（不透明度）だけで入れ替わる。
// そのため余計なルールが 1 つあるだけで、平常時に × が見えてしまう、両方とも消える、
// あるいはラベルを出せないほど狭いチップが「何を閉じるのか分からない × だけ」になる、
// といった不具合が起きる。
// 【補足】root は CSS 全体の構文木（AST）。以降のヘルパーはここから rule を走査する。
// import.meta.url は ESM で「このファイル自身の URL」を得る仕組み（CommonJS の __dirname 相当）。
const root = postcss.parse(
  readFileSync(
    fileURLToPath(new URL('./ChatEditor.module.css', import.meta.url)),
    'utf8',
  ),
);

// 【補足】比較用に正規化した 1 つの CSS ルールの表現。
// - at: そのルールを囲む @media 等の連鎖（例: '@media (hover: hover)'、無ければ ''）
// - selectors: カンマ区切りのセレクター一覧
// - decls: 'prop: value' 形式の宣言一覧（記述順）
interface Entry {
  at: string;
  selectors: string[];
  decls: string[];
}

// A formatter may wrap a long selector at a combinator.
// （フォーマッターが長いセレクターを結合子の位置で改行することがあるため、空白をまとめて 1 つにする）
const tidy = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Every enclosing at-rule, outermost first: a rule can be switched off from
    further out than its direct parent.
    （ルールを囲むすべての at-rule を外側から順に並べる。直接の親より外側の @media で
    ルールが無効化されることもあるため、親だけでなく全祖先を見る） */
function atRulesAround(rule: Rule): string {
  const chain: string[] = [];
  for (let node = rule.parent; node; node = node.parent) {
    if (node.type === 'atrule') {
      chain.unshift(`@${node.name} ${tidy(node.params)}`);
    }
  }
  return chain.join(' > ');
}

// 【補足】ルール内の宣言を 'prop: value' 文字列の配列にする（CSS コメントは除外、
// !important も文字列に含めるので、後から !important を足すとテストが失敗する）。
// ネストしたルールは '<nested rule>' のような目印に置き換え、存在自体を検出できるようにする。
// node.type による分岐は TypeScript の判別可能ユニオン（discriminated union）で、
// 'decl' の分岐内では node が宣言型に絞り込まれ prop/value にアクセスできる。
function declarations(rule: Rule): string[] {
  return (rule.nodes ?? [])
    .filter((node: ChildNode) => node.type !== 'comment')
    .map((node: ChildNode) =>
      node.type === 'decl'
        ? `${node.prop}: ${node.value}${node.important ? ' !important' : ''}`
        : // Nested rules would hide declarations from a flat reading.
          // （ネストしたルールがあると、平坦に読んだときに宣言が隠れてしまうため目印を残す）
          `<nested ${node.type}>`,
    );
}

// 【補足】スタイルシート全体を走査し、セレクターのどれか 1 つでも matches に合致する
// ルールを Entry として集める。ルールのセレクター一覧はすべて残すので、
// 「余計なセレクターがカンマで追加された」変更も検出できる。
function entries(matches: (selector: string) => boolean): Entry[] {
  const found: Entry[] = [];
  root.walkRules((rule) => {
    const selectors = rule.selectors.map(tidy);
    if (!selectors.some(matches)) return;
    found.push({
      at: atRulesAround(rule),
      selectors,
      decls: declarations(rule),
    });
  });
  return found;
}

// None of these rules depends on source order, so neither does the comparison.
// （これらのルールはどれも記述順に依存しないので、比較も順序に依存させない。
// JSON 文字列化した値で並べ替えて、期待値と実際の値を同じ順序に揃える）
const sorted = (list: Entry[]) =>
  [...list].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

// 【補足】セレクターが Plan チップの部品（.planChipClose = × マーク、.planChipIcon = アイコン枠）を
// 名指ししているかの判定。\b は単語境界で、.planChipIconXxx のような別クラスを除外する。
const namesChipPart = (selector: string) =>
  /\.planChip(Close|Icon)\b/.test(selector);
// 【補足】「アイコン枠内の × マーク以外の子要素」＝ Plan アイコン本体を指すセレクター。
const ICON = '.planChipIcon > :not(.planChipClose)';

// 【補足】Plan チップ（入力欄ツールバーの Plan モード表示）の × マークの CSS を固定するテスト群。
// 仕組み: × とアイコンを同じ位置に重ね、通常はアイコン（× は opacity: 0）、
// フォーカス時・ホバー時・タッチ端末でラベル付き表示のときは × を表示しアイコンを隠す。
describe('Plan chip close mark', () => {
  it('is styled by exactly these rules', () => {
    // The whole of every rule that names a part of the chip, so an override,
    // an extra selector in a list, a guard that excludes a disabled chip, a
    // reveal that leaves its media block, a dropped size reset or an
    // `!important` all fail here.
    //
    // 日本語
    // チップの部品を名指しするすべてのルールを、丸ごと比較する。そのため、上書きルールの追加、
    // セレクター一覧への余計な追加、無効化されたチップを除外するガード条件の追加、
    // 表示ルールが @media ブロックの外へ出てしまうこと、サイズのリセット漏れ、
    // `!important` の追加は、いずれもここで失敗する。
    expect(sorted(entries(namesChipPart))).toEqual(
      sorted([
        { at: '', selectors: ['.planChipIcon'], decls: ['position: relative'] },
        {
          at: '',
          selectors: ['.planChipIcon > .planChipClose'],
          decls: [
            'position: absolute',
            'inset: 0',
            'display: inline-flex',
            // `.toolBtnModeIcon > span` would otherwise pin the mark to 14px.
            // （これが無いと `.toolBtnModeIcon > span` のルールで × が 14px に固定されてしまう）
            'width: auto',
            'height: auto',
            'align-items: center',
            'justify-content: center',
            'opacity: 0',
          ],
        },
        {
          at: '',
          selectors: ['.planChipIcon > .planChipClose svg'],
          decls: ['width: 12px', 'height: 12px'],
        },
        // Not limited to a chip that is not busy: it is inert for the length
        // of the request its own click starts.
        // （「処理中でないチップ」に限定しない: チップは自分のクリックで始まったリクエストの間だけ
        // 操作不能になるだけなので、その間もフォーカス表示は維持する）
        {
          at: '',
          selectors: [`.planChip:focus-visible ${ICON}`],
          decls: ['opacity: 0'],
        },
        {
          at: '',
          selectors: ['.planChip:focus-visible .planChipClose'],
          decls: ['opacity: 1'],
        },
        // A touch browser keeps :hover on the last thing tapped.
        // （タッチ端末のブラウザは最後にタップした要素に :hover を残すので、
        // ホバー表示はマウス等のホバー可能な端末（hover: hover）に限定する）
        {
          at: '@media (hover: hover)',
          selectors: [`.planChip:hover ${ICON}`],
          decls: ['opacity: 0'],
        },
        {
          at: '@media (hover: hover)',
          selectors: ['.planChip:hover .planChipClose'],
          decls: ['opacity: 1'],
        },
        // Shown without hover only beside the label.
        // （ホバーできない端末では、ラベル付き表示のとき（data-labelled）だけ × を常時表示する）
        {
          at: '@media (hover: none)',
          selectors: [`.planChip[data-labelled] ${ICON}`],
          decls: ['opacity: 0'],
        },
        {
          at: '@media (hover: none)',
          selectors: ['.planChip[data-labelled] .planChipClose'],
          decls: ['opacity: 1'],
        },
        // Forced colours repaint a masked background away.
        // （Windows のハイコントラスト等の強制カラーモードではマスク付き背景が塗り消されるため、
        // forced-color-adjust: none でアイコンを ButtonText 色で描き直す）
        {
          at: '@media (forced-colors: active)',
          selectors: ['.planChipIcon > span:not(.planChipClose)'],
          decls: ['forced-color-adjust: none', 'background: ButtonText'],
        },
      ]),
    );
  });

  it('is not shown or hidden by a rule that reaches it without naming it', () => {
    // The mark is a span inside `.toolBtnModeIcon` inside `.planChip`, so a
    // rule written for either of those can reach it too. This cannot see a
    // rule that names neither.
    //
    // 日本語
    // × マークは `.planChip` の中の `.toolBtnModeIcon` の中にある span なので、
    // そのどちらか向けに書かれたルールも × に作用しうる。ただし、どちらも名指ししない
    // ルールはこのテストでは検出できない。
    // 【補足】部品を名指ししないのに .planChip / .toolBtnModeIcon を含むルールのうち、
    // opacity や visibility を設定するものが 1 つも無いことを確認する。
    const reachesIt = (selector: string) =>
      !namesChipPart(selector) &&
      /\.planChip\b|\.toolBtnModeIcon\b/.test(selector);
    const hiding = entries(reachesIt).filter((entry) =>
      entry.decls.some((decl) => /^(opacity|visibility):/.test(decl)),
    );
    expect(hiding).toEqual([]);
  });

  it('keys its busy cursor on aria-disabled, never on the native attribute', () => {
    // A focused button that becomes natively disabled loses focus to the body,
    // so the chip is only ever inert; a `:disabled` rule would never match.
    // The markup side of that decision is pinned in ChatEditor.test.tsx.
    // State selectors on the chip itself, not on something inside it.
    //
    // 日本語
    // フォーカス中のボタンがネイティブの disabled 属性で無効化されるとフォーカスが body へ
    // 移ってしまうため、チップは aria-disabled で「操作不能」にするだけにしている。
    // したがって `:disabled` のルールは決して一致しない。マークアップ側の判断は
    // ChatEditor.test.tsx で固定している。
    // ここで見るのはチップ自身の状態セレクター（内側の要素ではない）。
    // 【補足】正規表現は「.planChip の直後に [ か : が続き、空白（子孫結合子）を含まない」
    // セレクターを拾う。結果は aria-disabled='true' で cursor: default にする 1 件だけのはず。
    const onChip = entries((selector) =>
      /^\.planChip(\[|:)[^ ]*$/.test(selector),
    );
    expect(onChip).toEqual([
      {
        at: '',
        selectors: [".planChip[aria-disabled='true']"],
        decls: ['cursor: default'],
      },
    ]);
  });

  it('keeps its hover tint over the generic toolbar hover', () => {
    // It ties the generic toolbar hover on specificity and wins only by coming
    // later, so the shorter `.toolBtn.planChip:hover` would lose to it.
    //
    // 日本語
    // チップ専用のホバー色は、汎用ツールバーのホバールールと詳細度（specificity）が同点で、
    // 後に書かれていることでのみ勝つ。そのため短い `.toolBtn.planChip:hover` に変えると負けてしまう。
    // 【補足】手順: 1. 汎用ホバールールの行番号を取得 2. チップ用ルールの行番号を取得し、
    // セレクターが期待どおりの完全形であることも確認 3. チップ用が汎用より後ろの行にあることを確認。
    const line = (rule: Rule) => rule.source?.start?.line ?? 0;
    let generic = 0;
    let tint = 0;
    root.walkRules((rule) => {
      const selectors = rule.selectors.map(tidy);
      if (
        selectors.includes('.toolBtn:not(:disabled):not([data-disabled]):hover')
      ) {
        generic = line(rule);
      }
      if (selectors.some((entry) => entry.startsWith('.toolBtn.planChip'))) {
        tint = line(rule);
        expect(selectors).toEqual(['.toolBtn.planChip:not(:disabled):hover']);
      }
    });
    expect(generic).toBeGreaterThan(0);
    expect(tint).toBeGreaterThan(generic);
  });
});

describe('Composer tag right inset', () => {
  // The label and value keep the four-value shorthand with a 0 right
  // component, and the remove button closes the chip when the tag has one. A
  // chip whose tag is not removable has no such button, so it ends on
  // `.tagContent`, which is the box that has to carry the inset itself
  // (issue #11997). Moving the inset onto the text, or dropping this rule,
  // is what the pair of assertions below rules out.
  //
  // 日本語
  // ラベルと値の要素は、右成分を 0 にした 4 値の padding ショートハンドを保つ。タグが削除可能なら
  // 削除ボタンがチップの右端を閉じる。削除できないタグのチップにはそのボタンが無く、
  // `.tagContent` で終わるので、右余白はその箱自身が持たなければならない（issue #11997）。
  // 余白をテキスト側へ移すことや、このルールを消すことを、下の 2 つのテストで防ぐ。
  it('puts the inset on the content box that ends the chip', () => {
    expect(
      sorted(entries((selector) => selector === '.tagContent:last-child')),
    ).toEqual([
      {
        at: '',
        selectors: ['.tagContent:last-child'],
        decls: ['padding-right: 7px'],
      },
    ]);
  });

  // 【補足】.tagLabel / .tagValue の padding ショートハンドの右成分（2 番目の値）が 0 であること。
  // `.filter((decl): decl is string => ...)` は型ガード（type predicate）で、
  // 以降の配列型を (string | undefined)[] から string[] に絞り込む。
  it('leaves the text boxes without a right padding of their own', () => {
    const shorthand = entries((selector) =>
      /^\.tag(Label|Value)$/.test(selector),
    )
      .map((entry) => entry.decls.find((decl) => decl.startsWith('padding:')))
      .filter((decl): decl is string => decl !== undefined);
    expect(shorthand).toEqual([
      'padding: 3px 0 3px 7px',
      'padding: 3px 0 3px 0.5ch',
    ]);
  });
});

describe('Model sheet touch floor', () => {
  // The sheet also stands in for the popover in narrow desktop windows, so
  // every sizing rule it carries must stay behind the same pointer query the
  // search field is gated on in JS. Restating the query here would let the two
  // drift apart silently; hoisting a rule out of the block would size a
  // mouse-driven window for touch.
  //
  // 日本語
  // このシートは狭いデスクトップウィンドウではポップオーバーの代わりにも使われる。そのため
  // シートが持つサイズ指定ルールはすべて、JS 側で検索欄の表示を切り替えるのと同じポインター条件の
  // メディアクエリの内側に置く必要がある。ここでクエリ文字列を書き直すと両者が気付かぬうちに
  // ずれてしまう（だから TOUCH_COMPOSER_QUERY を import して使う）。ルールをブロックの外に出すと、
  // マウス操作のウィンドウがタッチ向けの大きさになってしまう。
  // 【補足】TOUCH_COMPOSER_QUERY は hooks/useIsTouchComposer.ts で定義された
  // '(hover: none) and (pointer: coarse)'。sizing はモデルシート内で min-height / min-width /
  // inset-block（タップしやすさのための最小サイズ等）を指定するルールの一覧。
  const sizing = entries(
    (selector) =>
      selector.includes('[data-web-shell-model-sheet]') &&
      !selector.endsWith('.dropdownItemLabel'),
  ).filter((entry) =>
    entry.decls.some((decl) =>
      /^(min-height|min-width|inset-block):/.test(decl),
    ),
  );

  // 【補足】対象ルールが 0 件だと下のテストが空配列同士の比較で素通りしてしまうので、まず存在を確認する。
  it('has sizing rules to gate', () => {
    expect(sizing.length).toBeGreaterThan(0);
  });

  it('keeps every sizing rule inside the shared touch query', () => {
    expect(sizing.map((entry) => entry.at)).toEqual(
      sizing.map(() => `@media ${TOUCH_COMPOSER_QUERY}`),
    );
  });

  // 【補足】タッチ向けサイズ指定が、行・完了ボタン・更新アイコン・思考モードのスイッチなど
  // 想定した各部品を漏れなくカバーしていることを、セレクター文字列の包含で確認する。
  it('covers the rows, the footer button, the refresh icon and the switch', () => {
    const selectors = sizing.flatMap((entry) => entry.selectors).join(' ');
    for (const marker of [
      '.dropdownItem:not(.sheetSectionRow)',
      '.reasoningThinkingRow',
      '.reasoningEffortRow',
      '[data-web-shell-model-sheet-done]',
      '.dropdownSearchRow > button',
      '[data-web-shell-thinking-toggle]::after',
    ]) {
      expect(selectors).toContain(marker);
    }
  });
});

describe('Mobile expanded editor keyboard clearance', () => {
  it('caps the dialog height to the visible viewport above the keyboard', () => {
    // The whole rule: a dropped inset term, a stray override or a moved
    // guard would let the expanded textarea fall back behind the iOS
    // software keyboard, which overlays without resizing the layout
    // viewport. Whitespace is normalized because the formatter may wrap
    // the long min()/calc() value.
    //
    // 日本語
    // ルールを丸ごと比較する。inset の項が抜ける、余計な上書きが入る、ガード条件が移動する、
    // のいずれかで、拡大したテキストエリアが iOS のソフトウェアキーボードの裏に隠れてしまう
    // （iOS のキーボードはレイアウトビューポートをリサイズせず上に重なるだけのため）。
    // フォーマッターが長い min()/calc() の値を改行することがあるので空白を正規化している。
    // 【補足】--web-shell-visual-viewport-inset-bottom はキーボードで隠れる高さを JS 側から
    // 設定する CSS 変数で、高さ = min(85dvh, 100dvh − キーボード分 − 16px) になる。
    const found = entries(
      (selector) => selector === '.mobileExpandedEditor',
    ).map((entry) => ({
      ...entry,
      decls: entry.decls.map((decl) =>
        decl.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')'),
      ),
    }));
    expect(found).toEqual([
      {
        at: '',
        selectors: ['.mobileExpandedEditor'],
        decls: [
          'display: flex',
          'width: calc(100% - 16px)',
          'max-width: 720px',
          'height: min(85dvh, calc(100dvh - var(--web-shell-visual-viewport-inset-bottom, 0px) - 16px))',
          'max-height: 100%',
          'flex-direction: column',
          'padding: 12px',
          'gap: 8px',
        ],
      },
    ]);
  });
});

// 【補足】Git ブランチ表示の小さな点（.gitBranchBadgeDot）は通常非表示（display: none）で、
// コンパクト表示・詳細折りたたみ時・コンパクトチップ内でのみ表示（display: block）される。
// 表示ルールの 3 セレクターが 1 つのルールにまとまっていることまで固定している。
describe('Compact git badge visibility', () => {
  it('hides .gitBranchBadgeDot by default and shows it in compact chips', () => {
    expect(entries((selector) => selector === '.gitBranchBadgeDot')).toEqual([
      {
        at: '',
        selectors: ['.gitBranchBadgeDot'],
        decls: expect.arrayContaining(['display: none']),
      },
    ]);

    expect(
      entries(
        (selector) =>
          selector === ".gitBranchBadgeDot[data-compact='true']" ||
          selector === ".gitBranchBadgeDot[data-details-collapsed='true']" ||
          selector === '.gitBranchChipCompact .gitBranchBadgeDot',
      ),
    ).toEqual([
      {
        at: '',
        selectors: [
          ".gitBranchBadgeDot[data-compact='true']",
          ".gitBranchBadgeDot[data-details-collapsed='true']",
          '.gitBranchChipCompact .gitBranchBadgeDot',
        ],
        decls: ['display: block'],
      },
    ]);
  });
});
