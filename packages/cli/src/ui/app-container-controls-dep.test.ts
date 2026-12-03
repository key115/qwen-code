/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Source-level regression guard for the one-line fix in #5798/#5799 that the
 * behavioural tests cannot reach.
 *
 * The fix is: `liveAgentPanelLayoutKey` is listed in the dependency array of
 * the `useLayoutEffect` that measures `controlsHeight` from `mainControlsRef`.
 * Removing it silently re-introduces the non-VP overflow flicker (the footer
 * stops being re-measured when the LiveAgentPanel grows).
 *
 * Why this is a source assertion rather than a render test: the behaviour only
 * manifests on an in-place UPDATE of AppContainer, and ink-testing-library's
 * `rerender` remounts AppContainer (re-running every mount effect regardless of
 * its deps), while an external `setState` does not flush ink's reconciler. So a
 * real AppContainer always re-measures on (re)mount in tests and the missing
 * dependency is invisible to a render-based assertion — exactly why dropping it
 * leaves the mechanism tests (which use a stand-in component) green. This guard
 * pins the dependency directly, so a deps-array cleanup or an `exhaustive-deps`
 *
 * 日本語
 * #5798/#5799 の 1 行修正は、振る舞いベースのテストでは検出できないため、
 * ソースコードの文字列を直接検査して回帰（regression）を防ぐガード。
 *
 * 修正内容: `mainControlsRef` から `controlsHeight` を測る `useLayoutEffect` の
 * 依存配列（dependency array）に `liveAgentPanelLayoutKey` を入れること。
 * これを外すと、非 VP（仮想ビューポートでない）表示でのはみ出しによるちらつきが
 * 黙って再発する（LiveAgentPanel が大きくなってもフッターが再測定されなくなる）。
 *
 * レンダリングテストではなくソース検査にしている理由: 問題は AppContainer が
 * その場で UPDATE（再レンダー）されるときにだけ起きる。しかし ink-testing-library の
 * `rerender` は AppContainer を再マウントしてしまい（依存配列に関係なく全マウント時
 * effect が再実行される）、外部からの `setState` では ink のリコンシラー（reconciler）が
 * フラッシュされない。そのためテスト上の本物の AppContainer は(再)マウントのたびに
 * 必ず再測定し、依存の欠落はレンダーベースの検証からは見えない。実際、依存を外しても
 * 代役コンポーネントを使う仕組みテストは緑のままになる。このガードは依存そのものを
 * 固定するので、依存配列の整理や `exhaustive-deps`（ESLint の React Hooks ルール）の
 * 自動修正で修正が静かに消されることを防ぐ。
 *
 * 同じ理屈は #9507 の Provider 連携にも当てはまる: コンポーザーのレイアウトキーは
 * AgentViewContext の state / actions を作る useMemo の依存配列に残っていなければならない。
 * 残っていないと setAgentComposerLayoutKey の更新が、上で守っている AppContainer の
 * 測定 effect に届かない。useMemo の依存は TypeScript の型チェックでは検出できないため、
 * ここでソースレベルで固定している。
 *
 * 【補足】Java で例えると「コンパイラもユニットテストも検出できない設定漏れを、
 * ソースファイルを文字列として読み込んで正規表現/部分一致で検査する」アーキテクチャテスト
 * （ArchUnit のようなもの）に近い。AppContainer.tsx などを整形・リファクタして
 * 下の indexOf/正規表現の目印が見つからなくなった場合も、このテストは失敗する。
 * autofix cannot quietly delete the fix.
 *
 * The same reasoning extends to the #9507 provider link: the composer layout
 * key must survive in the dependency arrays of the AgentViewContext state and
 * actions memos, or setAgentComposerLayoutKey updates never reach the
 * AppContainer measure effect guarded above. useMemo deps are invisible to
 * TypeScript, so they are pinned here at the source level as well.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// 【補足】検査対象のソースをテスト読み込み時に文字列として取得する。
// import.meta.dirname は ESM で「このテストファイルがあるディレクトリ」を表す
// （CommonJS の __dirname に相当）。AppContainer.tsx は同じ ui/ ディレクトリにある。
const source = readFileSync(
  join(import.meta.dirname, 'AppContainer.tsx'),
  'utf8',
);

const composerSource = readFileSync(
  join(import.meta.dirname, 'components', 'agent-view', 'AgentComposer.tsx'),
  'utf8',
);

const agentViewContextSource = readFileSync(
  join(import.meta.dirname, 'contexts', 'AgentViewContext.tsx'),
  'utf8',
);

// 【補足】手順: (1) measureElement(mainControlsRef.current) の呼び出し位置を探す
// (2) その後ろで最初に現れる `}, [`（effect 本体の終わり＋依存配列の開始）を探す
// (3) その後の `]);` までを切り出して返す。見つからなければ expect で即失敗させる。
/** Extract the dependency array of the controls-height measurement effect. （controls 高さを測る effect の依存配列部分を抜き出す） */
function controlsHeightEffectDeps(): string {
  const measureAt = source.indexOf('measureElement(mainControlsRef.current)');
  expect(measureAt).toBeGreaterThan(-1);
  const depsOpen = source.indexOf('}, [', measureAt);
  expect(depsOpen).toBeGreaterThan(-1);
  const depsClose = source.indexOf(']);', depsOpen);
  expect(depsClose).toBeGreaterThan(depsOpen);
  return source.slice(depsOpen, depsClose);
}

/**
 * Extract the dependency array of a useMemo in AgentViewContext.tsx. The
 * slice runs from the deps-array opening bracket to its closing bracket, so
 * it covers only the deps list, not the memoized object literal above it.
 * That is deliberate: the guarded mutation keeps the value in the literal
 * while dropping it from the deps, which must fail the assertion below even
 * though the literal still mentions the identifier.
 *
 * 日本語
 * AgentViewContext.tsx 内の useMemo の依存配列を抜き出す。切り出す範囲は
 * 依存配列の開き括弧から閉じ括弧までなので、その上にあるメモ化対象のオブジェクト
 * リテラルは含まない。これは意図的: 守りたい「壊し方」は、リテラルには値を残したまま
 * 依存配列からだけ外すというもので、リテラルに識別子が残っていても下の検証は
 * 失敗しなければならないため。
 *
 * 【補足】`'\n    ['` / `'\n    ],'` のようにインデント（4 スペース）込みで探しているので、
 * prettier の整形結果に依存している点に注意。
 */
function agentViewMemoDeps(memoAnchor: string): string {
  const memoAt = agentViewContextSource.indexOf(memoAnchor);
  expect(memoAt).toBeGreaterThan(-1);
  const depsOpen = agentViewContextSource.indexOf('\n    [', memoAt);
  expect(depsOpen).toBeGreaterThan(-1);
  const depsClose = agentViewContextSource.indexOf('\n    ],', depsOpen);
  expect(depsClose).toBeGreaterThan(depsOpen);
  return agentViewContextSource.slice(depsOpen, depsClose);
}

// 【補足】AppContainer.tsx（メイン UI のルートコンポーネント）側の配線を検査するグループ。
// controlsHeight は入力欄やフッターなど下部コントロールの高さで、履歴表示領域の
// 高さ計算に使われる。これが古いまま（stale）だと画面がはみ出したりちらついたりする。
describe('AppContainer controls-height measurement wiring', () => {
  it('measures controls height from mainControlsRef', () => {
    // Sanity: the effect we are guarding still exists and is shaped as expected.
    // 健全性チェック: 守る対象の effect がまだ存在し、想定どおりの形をしていること。
    expect(source).toContain('measureElement(mainControlsRef.current)');
    expect(source).toContain('setControlsHeight(');
  });

  it('lists liveAgentPanelLayoutKey in the measurement effect dependencies', () => {
    const deps = controlsHeightEffectDeps();
    // Confirm we located the right deps array before the key assertion.
    // キーの検証の前に、正しい依存配列を見つけたことを確認する。
    expect(deps).toContain('terminalHeight');
    expect(deps).toContain('stickyTodosLayoutKey');
    // The fix: dropping this entry re-introduces the non-VP overflow flicker.
    // 修正本体: この要素を外すと非 VP のはみ出しちらつきが再発する。
    expect(deps).toContain('liveAgentPanelLayoutKey');
  });

  it('computes liveAgentPanelLayoutKey from the live agent roster', () => {
    // The key must be derived from the roster + focus, not a constant. Match
    // whitespace-tolerantly so prettier reformatting can't break the guard.
    // キーは定数ではなく、ロスター（実行中エージェント一覧）とフォーカス状態から
    // 算出されなければならない。prettier の再整形で壊れないよう、空白を許容して照合する。
    // 【補足】\s* で空白・改行を許容し、末尾の `,?` で末尾カンマの有無も許容している。
    expect(source).toMatch(
      /liveAgentPanelLayoutKey\s*=\s*getLiveAgentPanelLayoutKey\(\s*bgTaskEntries\s*,\s*bgLivePanelFocused\s*,?\s*\)/,
    );
  });

  it('lists the agent composer layout key in the measurement effect deps', () => {
    const deps = controlsHeightEffectDeps();
    // The #9507 fix: the agent tab footer grows with its own status row /
    // queued messages / input text, none of which the other deps track;
    // dropping this entry leaves controlsHeight stale-high on the agent tab
    // and the viewport pushes the composer and tab bar off the terminal.
    // #9507 の修正: エージェントタブのフッターは、自身のステータス行 / キュー済みメッセージ /
    // 入力テキストに応じて高くなるが、他の依存はそれらを追跡していない。この要素を外すと
    // エージェントタブで controlsHeight が高いまま古くなり、ビューポートがコンポーザーと
    // タブバーをターミナルの外へ押し出してしまう。
    expect(deps).toContain('agentViewState.agentComposerLayoutKey');
  });

  it('derives the composer layout key from the footer height-shifting state', () => {
    // The key must cover every row-count factor the agent footer renders:
    // loading row (streamingState), terminal status row, queued messages and
    // input text. Whitespace-tolerant so prettier can't break the guard.
    // キーはエージェントフッターが描画する行数の要因をすべて含まなければならない:
    // ローディング行（streamingState）、終了ステータス行、キュー済みメッセージ、入力テキスト。
    // prettier で壊れないよう空白を許容している。
    expect(composerSource).toMatch(
      /getAgentComposerLayoutKey\(\{\s*streamingState\s*,\s*statusLabel:\s*statusLabel\?\.text\s*\?\?\s*''\s*,\s*queuedMessageCount:\s*messageQueue\.length\s*,\s*inputText:\s*buffer\.text\s*,?\s*\}\)/,
    );
  });

  it('syncs the composer layout key to context for the measure effect', () => {
    // 【補足】AgentComposer.tsx がローカルで計算したキーを useEffect で
    // AgentViewContext に書き戻していることを確認する。これが無いと AppContainer 側の
    // 測定 effect は変化を知る手段がない。
    expect(composerSource).toMatch(
      /useEffect\(\(\)\s*=>\s*\{\s*setAgentComposerLayoutKey\(composerLayoutKey\);\s*\},\s*\[composerLayoutKey,\s*setAgentComposerLayoutKey\]\)/,
    );
  });
});

// 【補足】AgentViewContext.tsx（エージェントビューの状態を配る React Context）側で、
// レイアウトキーが useMemo の依存配列に入っているかを検査するグループ。
// useMemo は依存が変わらない限り前回のオブジェクトを使い回すため、依存漏れがあると
// Context の利用側に古い値が渡り続ける。
describe('AgentViewContext propagation of the composer layout key (#9507)', () => {
  it('lists agentComposerLayoutKey in the state memo dependencies', () => {
    const deps = agentViewMemoDeps('const state: AgentViewState = useMemo(');
    // Sanity: this is the state memo's deps array (the literal above it
    // mirrors the same identifiers, so anchor on entries plus position).
    // 健全性チェック: これが state メモの依存配列であること（上のリテラルも同じ識別子を
    // 並べているので、要素の有無と位置の両方を目印にしている）。
    expect(deps).toContain('activeView');
    expect(deps).toContain('agentMessageQueues');
    // The #9507 provider link: the object literal still lists the key when
    // this dep is dropped, so nothing looks wrong — but the memoized context
    // value goes stale, setAgentComposerLayoutKey updates stop reaching the
    // AppContainer controls-height measure effect, and the composer/tab bar
    // overflow fixed in round 2 returns. TypeScript cannot see memo deps, so
    // this source guard is the only protection.
    // #9507 の Provider 連携: この依存を外してもオブジェクトリテラルにはキーが残るので
    // 一見問題なく見える。しかしメモ化された Context 値が古くなり、
    // setAgentComposerLayoutKey の更新が AppContainer の controls 高さ測定 effect に
    // 届かなくなって、round 2 で直したコンポーザー/タブバーのはみ出しが再発する。
    // TypeScript はメモの依存を検査できないので、このソースガードが唯一の防御になる。
    expect(deps).toContain('agentComposerLayoutKey');
  });

  it('lists setAgentComposerLayoutKey in the actions memo dependencies', () => {
    const deps = agentViewMemoDeps(
      'const actions: AgentViewActions = useMemo(',
    );
    expect(deps).toContain('setAgentShellFocused');
    // Dropping this entry hands consumers a stale actions object whose
    // setAgentComposerLayoutKey identity predates the provider re-render.
    // この要素を外すと、利用側は古い actions オブジェクトを受け取り、その中の
    // setAgentComposerLayoutKey は Provider 再レンダー前の古い関数参照のままになる。
    expect(deps).toContain('setAgentComposerLayoutKey');
  });
});
