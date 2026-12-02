/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The trees a `ui.render` hook draws, judged by Claude Code 2.1.332's rules.
// The worker checks each hook's answer and the host the tree the chain settles
// on, so a tree Qwen Code accepts is one Claude Code accepts.
//
// 日本語
// `ui.render` フックが描画する木（ツリー）を、Claude Code 2.1.332 のルールで判定する。
// ワーカーは各フックの応答を、ホストはチェーンが最終的に落ち着いた木を検査する。
// これにより、Qwen Code が受け入れる木は Claude Code も受け入れる木になる。
//
// 【補足】このファイルの役割: Mod が UI に描く要素ツリー（React 風の { type, props, children } 構造）の
// 型・許可プロパティ表・検証（validateRenderTree）・調整（adjustRenderTree）を定義する。
// 主な利用箇所:
//   - packages/core/src/mods/runtime.ts の ModRuntime.render()（最終ツリーの検証と調整）
//   - packages/core/src/mods/mod-worker.ts（ENGINE_NODE、MOD_ROW_SITES）
//   - packages/cli/src/services/mod-session.ts（描画サイトごとの入力作成・描画）
// 現状 Qwen Code が実際に描くのは Box / Text / Progress の 3 要素のみ（DRAWN）。

// 【補足】描画サイト（Mod が描画に介入できる UI 上の場所）。AbovePrompt = 入力欄の上の帯（band）、
// AssistantMessage = アシスタント返答の行、Thinking = モデルの思考ブロックの行。
export const MOD_RENDER_SITES = [
  'AbovePrompt',
  'AssistantMessage',
  'Thinking',
] as const;
export type ModRenderSite = (typeof MOD_RENDER_SITES)[number];

/**
 * The transcript rows: a hook rewrites the props the engine draws the row
 * with, never the row's tree.
 *
 * 日本語
 * 会話履歴（transcript）の行にあたるサイト。フックはエンジンがその行を描くときの props を
 * 書き換えるだけで、行のツリー自体は書き換えない。
 */
export const MOD_ROW_SITES: ReadonlySet<string> = new Set<ModRenderSite>([
  'AssistantMessage',
  'Thinking',
]);

/** The surfaces a host draws Mod renders on. （ホストが Mod の描画を表示する面: ターミナルかデスクトップか） */
export type ModRenderSurface = 'terminal' | 'desktop';

/** The terminal's element table, as Claude Code declares it. （Claude Code が宣言しているターミナルの要素一覧） */
export const TERMINAL_ELEMENTS = [
  'Box',
  'Text',
  'Button',
  'Input',
  'Select',
  'Link',
  'Code',
  'Markdown',
  'Progress',
  'Client',
  'Raster',
  'Image',
] as const;
/** The desktop's element table, as Claude Code declares it. （Claude Code が宣言しているデスクトップの要素一覧） */
export const DESKTOP_ELEMENTS = [
  'Box',
  'Text',
  'Button',
  'Input',
  'Select',
  'Svg',
  'Link',
  'Code',
  'Markdown',
  'Progress',
  'Client',
  'Shader',
] as const;
// 【補足】Qwen Code が実際に描画できる要素。それ以外の要素は validateRenderTree() で拒否される。
const DRAWN = new Set(['Box', 'Text', 'Progress']);

/** The events `$.ui.invalidate` names. （`$.ui.invalidate` で指定できるイベント名） */
// 【補足】Qwen Code のホストが実際に再描画するのは 'ui.render' だけ（runtime.ts の invalidate 処理）。
export const INVALIDATABLE_EVENTS = [
  'ui.render',
  'prompt.section',
  'prompt.context',
  'prompt.attachment',
  'tool.describe',
  'command.describe',
  'config.describe',
  'tool.list',
  'tool.offer',
  'ui.offer',
] as const;

// 【補足】描画ツリーの型。ノードは要素オブジェクトか文字列（テキスト）。要素は次のいずれか:
//   Box（レイアウト用の箱）/ Text（文字装飾）: props・hover（マウスオーバー時の props）・children を持つ
//   Progress: 進捗バー（props のみ）
//   engine: 「エンジン（Qwen Code 本体）が本来描くもの」を差し込む位置。ref は何番目の本体描画か。
// 型の再帰（ModRenderElement が ModRenderNode[] を含む）で木構造を表している。
export type ModRenderProps = Record<string, string | number | boolean>;
export type ModRenderNode = ModRenderElement | string;
export type ModRenderElement =
  | {
      type: 'Box' | 'Text';
      props?: ModRenderProps;
      hover?: ModRenderProps;
      children?: ModRenderNode[];
    }
  | { type: 'Progress'; props: ModRenderProps }
  | { type: 'engine'; ref: number };

/** What `next(e)` resolves to: the engine's own drawing, nothing at the band. （`next(e)` が解決する値。エンジン自身の描画を表し、帯（AbovePrompt）では何も描かないことを意味する） */
// 【補足】Object.freeze で不変にしているので、共有しても誤って書き換えられない。
export const ENGINE_NODE: ModRenderElement = Object.freeze({
  type: 'engine',
  ref: 0,
});

// 【補足】AbovePrompt（入力欄上の帯）に渡す props。アンケート表示中か、処理中か、使える最大行数、
// 本文の桁数、スクロール位置、表示中のエージェント（view は書き換え禁止の固定 prop）。
export interface ModAbovePromptProps {
  hasSurvey: boolean;
  isWorking: boolean;
  maxRows: number;
  bodyColumns: number;
  scroll: { offset: number; bodyRows: number };
  view: { agentId?: string };
}

/**
 * One block of an assistant reply in the transcript, raised once the block
 * is complete. A hook rewrites `text` to change what the row shows; the
 * stored message and what the model reads stay as they were.
 *
 * 日本語
 * 会話履歴中のアシスタント返答の 1 ブロック。ブロックが完成した時点でイベントが発生する。
 * フックが `text` を書き換えると行の表示内容が変わるが、保存されるメッセージやモデルが読む内容は元のまま。
 */
export interface ModAssistantMessageProps {
  text: string;
  isFirstOfReply: boolean;
}

/**
 * One block of the model's thinking, raised once the block is complete and
 * shown expanded. Qwen Code's own site. A hook rewrites `text` to change what
 * the expanded block shows; the collapsed line and the stored thought stay as
 * they were.
 *
 * 日本語
 * モデルの思考（thinking）の 1 ブロック。ブロックが完成し、展開表示されたときにイベントが発生する。
 * Qwen Code 独自のサイト（Claude Code には無い）。フックが `text` を書き換えると展開表示の内容が変わるが、
 * 折りたたみ時の 1 行表示や保存される思考内容は元のまま。
 */
export interface ModThinkingProps {
  text: string;
}

// 【補足】ui.render イベントの入力に共通する項目。requestId は描画要求の識別子、viewport は表示領域の大きさ。
interface ModRenderInputBase {
  surface: ModRenderSurface;
  requestId: string;
  viewport?: { columns: number; rows: number; isFullscreen?: boolean };
}

/** The band above the prompt. （入力欄の上の帯） */
export interface ModBandInput extends ModRenderInputBase {
  component: 'AbovePrompt';
  props: ModAbovePromptProps;
}

/** A row of the transcript that shows an assistant reply's text. （アシスタント返答のテキストを表示する会話履歴の行） */
export interface ModAssistantMessageInput extends ModRenderInputBase {
  component: 'AssistantMessage';
  props: ModAssistantMessageProps;
}

/** A row of the transcript that shows a block of the model's thinking. （モデルの思考ブロックを表示する会話履歴の行） */
export interface ModThinkingInput extends ModRenderInputBase {
  component: 'Thinking';
  props: ModThinkingProps;
}

// 【補足】component を判別子とするユニオン型。`if (input.component === 'Thinking')` のように絞り込むと、
// TypeScript が props の型を自動的に確定してくれる（型の絞り込み / narrowing）。
export type ModRenderInput =
  | ModBandInput
  | ModAssistantMessageInput
  | ModThinkingInput;

/**
 * The props each site pins: a hook that passes another value down fails.
 * The others may be rewritten, each keeping its kind.
 *
 * 日本語
 * 各サイトで固定（pin）される props。フックが別の値を下位へ渡すと失敗する。
 * それ以外の props は書き換えてよいが、それぞれ元と同じ種類（型）を保つ必要がある。
 */
export const MOD_RENDER_PINNED_PROPS: Record<ModRenderSite, readonly string[]> =
  {
    AbovePrompt: ['view'],
    AssistantMessage: ['isFirstOfReply'],
    Thinking: [],
  };

/** Whether a text a hook wrote into a row breaks the rules a tree's text keeps. （フックが行に書き込んだテキストが、ツリー内テキストのルールに違反していないか） */
// 【補足】違反があれば理由の文字列、無ければ undefined を返す。長さ上限（MOD_RENDER_TEXT_CAP）と、
// 制御文字（ANSI エスケープシーケンスによる端末操作を防ぐ）・対になっていないサロゲート文字を検査する。
export function invalidRenderText(text: string): string | undefined {
  if (text.length > MOD_RENDER_TEXT_CAP)
    return `holds more than ${MOD_RENDER_TEXT_CAP} characters`;
  if (CONTROL.test(text) || LONE_SURROGATE.test(text))
    return 'holds a control character (an escape sequence)';
  return undefined;
}

export const BORDER_STYLES = [
  'single',
  'double',
  'round',
  'bold',
  'singleDouble',
  'doubleSingle',
  'classic',
  'arrow',
  'dashed',
  'quote',
];
const MAX_DEPTH = 32;
const MAX_NODES = 20_000;
export const MOD_RENDER_TEXT_CAP = 100_000;

// 【補足】Rule: prop の値を検査する関数。問題があればエラー文（"must be ..." の述部）を返し、問題無ければ undefined。
// 以下は Rule の部品: oneOf（列挙値）、size（0〜10000 セルか "50%" 形式）、factor（数値）、
// space（数値か xs〜xl）、offset（整数）、color（テーマキーか色指定の文字列）、flag（真偽値）、label（文字列）。
// `const oneOf = (...values) => (value) => ...` は関数を返す関数（カリー化）で、ルールを宣言的に組み立てている。
type Rule = (value: unknown) => string | undefined;
const oneOf =
  (...values: string[]): Rule =>
  (value) =>
    values.includes(value as string)
      ? undefined
      : `must be one of ${values.join(', ')}`;
const finite = (value: unknown, limit: number) =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  Math.abs(value) <= limit;
const size: Rule = (value) =>
  (finite(value, 10_000) && (value as number) >= 0) ||
  (typeof value === 'string' && /^\d{1,3}%$/.test(value))
    ? undefined
    : 'must be 0 to 10000 cells or a percentage';
const factor: Rule = (value) =>
  finite(value, 10_000) ? undefined : 'must be a number up to 10000';
const space: Rule = (value) =>
  finite(value, 10_000) ||
  ['xs', 'sm', 'md', 'lg', 'xl'].includes(value as string)
    ? undefined
    : 'must be a number of cells or xs, sm, md, lg or xl';
const offset: Rule = (value) =>
  Number.isInteger(value) && Math.abs(value as number) <= 10_000
    ? undefined
    : 'must be a whole number of cells up to 10000';
const color: Rule = (value) =>
  typeof value === 'string' && /^[#a-zA-Z0-9_().,% -]{1,40}$/.test(value)
    ? undefined
    : 'must be a theme key or a color';
const flag: Rule = (value) =>
  typeof value === 'boolean' ? undefined : 'must be true or false';
const label: Rule = (value) =>
  typeof value === 'string' ? undefined : 'must be a string';
// Kept for the adjustments below, which never refuse a tree over them.
// 下の調整処理（adjustRenderTree）のために残しておく prop 用。これらを理由にツリーを拒否することはない。
// 【補足】Box の key と borderStyle がこれにあたり、不正値は拒否せず adjustRenderTree() で取り除く。
const loose: Rule = () => undefined;

const SPACING = [
  'gap',
  'columnGap',
  'rowGap',
  'margin',
  'marginX',
  'marginY',
  'marginTop',
  'marginBottom',
  'marginLeft',
  'marginRight',
  'padding',
  'paddingX',
  'paddingY',
  'paddingTop',
  'paddingBottom',
  'paddingLeft',
  'paddingRight',
];
// 【補足】BOX_PROPS / TEXT_PROPS / PROGRESS_PROPS / HOVER_PROPS: 要素ごとに許可される prop 名とその検査ルール。
// ここに無い prop 名は checkProps() で拒否される（許可リスト方式）。値の形は Ink（React 製ターミナル UI）や
// CSS Flexbox の props に近い。
const OFFSETS = ['top', 'left', 'right', 'bottom'];
const BOX_PROPS: Record<string, Rule> = {
  key: loose,
  flexDirection: oneOf('row', 'column', 'row-reverse', 'column-reverse'),
  flexGrow: factor,
  flexShrink: factor,
  flexWrap: oneOf('nowrap', 'wrap', 'wrap-reverse'),
  alignItems: oneOf('flex-start', 'center', 'flex-end', 'stretch'),
  alignSelf: oneOf('flex-start', 'center', 'flex-end', 'auto'),
  justifyContent: oneOf(
    'flex-start',
    'center',
    'flex-end',
    'space-between',
    'space-around',
    'space-evenly',
  ),
  width: size,
  height: size,
  minWidth: size,
  minHeight: size,
  ...Object.fromEntries(SPACING.map((name) => [name, space])),
  borderStyle: loose,
  borderColor: color,
  borderDimColor: flag,
  backgroundColor: color,
  overflow: oneOf('visible', 'hidden'),
  overflowX: oneOf('visible', 'scroll'),
  mono: flag,
  display: oneOf('flex', 'none'),
  position: oneOf('relative', 'absolute'),
  ...Object.fromEntries(OFFSETS.map((name) => [name, offset])),
};
const TEXT_PROPS: Record<string, Rule> = {
  color,
  backgroundColor: color,
  dimColor: flag,
  size: oneOf('caption', 'footnote', 'body', 'heading', 'title'),
  weight: oneOf('regular', 'medium', 'semibold', 'bold'),
  mono: flag,
  tabular: flag,
  bold: flag,
  italic: flag,
  underline: flag,
  strikethrough: flag,
  inverse: flag,
  dir: oneOf('ltr', 'rtl'),
  wrap: oneOf(
    'wrap',
    'end',
    'middle',
    'truncate',
    'truncate-start',
    'truncate-middle',
    'truncate-end',
    'clip',
  ),
  maxLines: (value) =>
    Number.isSafeInteger(value) && (value as number) >= 1
      ? undefined
      : 'must be a whole number from 1',
};
const shown: Rule = (value) =>
  typeof value === 'string' ? invalidRenderText(value) : 'must be a string';
const PROGRESS_PROPS: Record<string, Rule> = {
  label: (value) =>
    typeof value === 'string' && !value.trim()
      ? 'must not be blank'
      : shown(value),
  value: (value) =>
    typeof value === 'number' ? undefined : 'must be a number',
  max: (value) => (typeof value === 'number' ? undefined : 'must be a number'),
  valueText: shown,
  color,
};
const HOVER_PROPS: Record<'Box' | 'Text', Record<string, Rule>> = {
  Box: {
    scope: label,
    borderStyle: loose,
    borderColor: color,
    borderDimColor: flag,
    backgroundColor: color,
    display: oneOf('flex'),
    ...Object.fromEntries(OFFSETS.map((name) => [name, offset])),
  },
  Text: {
    scope: label,
    color,
    backgroundColor: color,
    dimColor: flag,
    bold: flag,
    italic: flag,
    underline: flag,
    strikethrough: flag,
    inverse: flag,
  },
};
// A Box that sets one of these may not hold the engine's own node.
// これらのいずれかを設定した Box は、エンジン自身のノード（engine）を子孫に持てない。
// 【補足】本体の描画を非表示にしたり、大きさや位置を変えて隠したりすることを防ぐためと思われる【推測】。
const ENGINE_BLOCKERS = [
  'display',
  'mono',
  'overflow',
  'position',
  'width',
  'height',
  'minWidth',
  'minHeight',
  ...OFFSETS,
];
// 【補足】CONTROL: 改行（\n）・タブ（\t）・CR（\r）以外の C0/C1 制御文字と DEL。ESC（\u001b）を含むので
// ANSI エスケープシーケンスの埋め込みを防げる。LONE_SURROGATE: 対になっていない UTF-16 サロゲート。
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const LONE_SURROGATE =
  /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

// 【補足】record: 「配列でも null でもないオブジェクト」かを判定する型ガード（戻り値型 `value is ...` により、
// true のとき呼び出し側で value の型が絞り込まれる）。kind: エラー文用に値の種類を言葉にする。
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const kind = (value: unknown) =>
  value === null ? 'null' : Array.isArray(value) ? 'an array' : typeof value;

// 【補足】props オブジェクトの各 prop を rules で検査し、最初の違反で例外を投げる。
// 値はプリミティブ（string/number/boolean）のみ許す。
function checkProps(
  type: 'Box' | 'Text' | 'Progress',
  props: unknown,
  rules: Record<string, Rule>,
  label: string,
): void {
  if (!record(props)) throw new Error(`${type} ${label} is ${kind(props)}`);
  for (const [name, value] of Object.entries(props)) {
    const rule = rules[name];
    if (!rule) throw new Error(`${type} prop "${name}" is not allowed`);
    if (!['string', 'number', 'boolean'].includes(typeof value))
      throw new Error(`${type} prop "${name}" is ${kind(value)}`);
    const problem = rule(value);
    if (problem) throw new Error(`${type} prop "${name}" ${problem}`);
  }
}

/** Throws the reason Claude Code gives when it refuses the tree. （Claude Code がツリーを拒否するときと同じ理由で例外を投げる） */
// 【補足】ツリーを深さ優先で走査して検査する。主なルール:
//   - ルートは要素オブジェクト。ノード総数 20,000 以下、深さ 32 以下。
//   - テキスト子ノードに制御文字・孤立サロゲートを含まない。
//   - engine ノードは type と ref（0 以上の整数）のみ。inline（Text の中）や
//     ENGINE_BLOCKERS を設定した Box の配下には置けない。
//   - 要素は DRAWN（Box/Text/Progress）のみ。ターミナル要素でも未対応のものは「まだ描けない」と報告。
//   - Progress は props のみで label 必須。Box/Text は type/props/hover/children のみ。
//   - Text の中に Box や Progress は置けない（inline 要素の中にブロック要素は不可）。
// visit の引数 inline は「Text の中か」、blocker は「祖先の Box が設定した ENGINE_BLOCKERS の prop 名」。
export function validateRenderTree(tree: unknown): void {
  if (!record(tree)) throw new Error('the root must be an element');
  let nodes = 0;
  const visit = (
    node: unknown,
    depth: number,
    inline: boolean,
    blocker: string | undefined,
  ): void => {
    if (++nodes > MAX_NODES) throw new Error(`more than ${MAX_NODES} nodes`);
    if (depth > MAX_DEPTH) throw new Error(`deeper than ${MAX_DEPTH}`);
    if (typeof node === 'string') {
      if (CONTROL.test(node) || LONE_SURROGATE.test(node))
        throw new Error(
          'a text child holds a control character (an escape sequence)',
        );
      return;
    }
    if (!record(node)) throw new Error(`a child is ${kind(node)}`);
    const type = node['type'];
    if (type === 'engine') {
      if (
        Object.keys(node).some((key) => key !== 'type' && key !== 'ref') ||
        !Number.isSafeInteger(node['ref']) ||
        (node['ref'] as number) < 0
      )
        throw new Error('an engine node holds more than its ref');
      if (inline) throw new Error('engine node inside an inline element');
      if (blocker)
        throw new Error(`engine node under a Box with prop "${blocker}"`);
      return;
    }
    if (typeof type !== 'string') throw new Error('an element has no type');
    if (!DRAWN.has(type)) {
      if ((TERMINAL_ELEMENTS as readonly string[]).includes(type))
        throw new Error(`${type} is not drawn by Qwen Code yet`);
      throw new Error(`${type} is not an element of the terminal`);
    }
    if (type === 'Progress') {
      if (Object.keys(node).some((key) => key !== 'type' && key !== 'props'))
        throw new Error('Progress holds fields other than props');
      if (inline) throw new Error('Progress inside an inline element');
      const props = node['props'];
      checkProps('Progress', props, PROGRESS_PROPS, 'props');
      if (!('label' in (props as ModRenderProps)))
        throw new Error('Progress prop "label" is missing');
      return;
    }
    const tag = type as 'Box' | 'Text';
    if (
      Object.keys(node).some(
        (key) => !['type', 'props', 'hover', 'children'].includes(key),
      )
    )
      throw new Error(`${tag} holds fields other than props and children`);
    if (tag === 'Box' && inline)
      throw new Error('Box inside an inline element');
    const props = node['props'];
    if (props !== undefined)
      checkProps(tag, props, tag === 'Box' ? BOX_PROPS : TEXT_PROPS, 'props');
    if (node['hover'] !== undefined)
      checkProps(tag, node['hover'], HOVER_PROPS[tag], 'hover');
    const children = node['children'];
    if (children === undefined) return;
    if (!Array.isArray(children))
      throw new Error(`${tag} children is ${kind(children)}`);
    const blocks =
      tag === 'Box' && record(props)
        ? ENGINE_BLOCKERS.find((name) => props[name] !== undefined)
        : undefined;
    for (const child of children)
      visit(child, depth + 1, tag === 'Text', blocks ?? blocker);
  };
  visit(tree, 1, false, undefined);
}

/** An adjustment note; `key` names its kind, said once per load and site. （調整の注記。`key` は種類を表し、ロードとサイトごとに 1 回だけ報告される） */
export interface ModRenderNote {
  key: 'borderStyle' | 'text cut';
  text: string;
}

/**
 * The changes Claude Code makes to a tree it accepts: a Box key it cannot
 * address by, a border the terminal lacks, and text past the cap. Each note
 * names what changed, in Claude Code's words after `<owner>: `; the first of
 * each kind in the tree stands for it.
 *
 * 日本語
 * Claude Code が受け入れたツリーに加える変更を再現する: 識別に使えない Box の key、
 * ターミナルに無い枠線スタイル、上限を超えたテキスト。各注記は何が変わったかを、
 * `<owner>: ` に続く Claude Code の言い回しで述べる。ツリー内の各種類の最初の 1 件がその種類を代表する。
 * 【補足】具体的には:
 *   - Box の key が不正（文字列でない、空、10,000 文字超、制御文字を含む）なら黙って削除（注記なし）。
 *   - borderStyle が BORDER_STYLES に無ければ削除して枠線なしで描く（注記あり）。hover 側も同様。
 *   - テキスト（文字列子ノードと Progress の label/valueText）の合計が MOD_RENDER_TEXT_CAP を超えたら、
 *     超えた位置で切り「… N more characters, not drawn」を付け、以降のテキストは空にする（注記あり）。
 * 呼び出し元: packages/core/src/mods/runtime.ts の ModRuntime.render()（行サイト以外のとき）。
 */
export function adjustRenderTree(
  tree: ModRenderElement,
  site: ModRenderSite,
): { tree: ModRenderElement; notes: ModRenderNote[] } {
  const notes = new Map<ModRenderNote['key'], string>();
  let budget = MOD_RENDER_TEXT_CAP;
  let total = 0;
  let drawn = 0;
  let cut = false;
  const text = (value: string): string => {
    total += value.length;
    if (cut) return '';
    if (value.length <= budget) {
      budget -= value.length;
      drawn += value.length;
      return value;
    }
    cut = true;
    // A cut between the halves of a surrogate pair keeps neither.
    // サロゲートペアの途中で切れる場合は、どちらの半分も残さない（上位サロゲートで終わるなら 1 文字手前で切る）。
    const last = value.charCodeAt(budget - 1);
    const kept = value.slice(
      0,
      last >= 0xd800 && last <= 0xdbff ? budget - 1 : budget,
    );
    drawn += kept.length;
    return `${kept}\n… ${value.length - kept.length} more characters, not drawn`;
  };
  const border = (props: ModRenderProps): ModRenderProps => {
    const style = props['borderStyle'];
    if (style === undefined || BORDER_STYLES.includes(style as string))
      return props;
    const { borderStyle: _style, ...rest } = props;
    if (!notes.has('borderStyle'))
      notes.set(
        'borderStyle',
        typeof style === 'string'
          ? `ui.render (${site}): Box borderStyle "${style}" is not a border style (the styles are ${BORDER_STYLES.join(', ')}); the Box is drawn with no border`
          : `ui.render (${site}): Box borderStyle is ${kind(style)}, not a style name (the styles are ${BORDER_STYLES.join(', ')}); the Box is drawn with no border`,
      );
    return rest;
  };
  const walk = (node: ModRenderNode): ModRenderNode => {
    if (typeof node === 'string') return text(node);
    if (node.type === 'engine') return node;
    if (node.type === 'Progress') {
      const props = { ...node.props };
      for (const key of ['label', 'valueText']) {
        const value = props[key];
        if (typeof value === 'string') props[key] = text(value);
      }
      return { ...node, props };
    }
    let props = node.props;
    let hover = node.hover;
    if (node.type === 'Box' && props) {
      const key = props['key'];
      if (
        key !== undefined &&
        (typeof key !== 'string' ||
          key.length < 1 ||
          key.length > 10_000 ||
          CONTROL.test(key))
      ) {
        const { key: _key, ...rest } = props;
        props = rest;
      }
      props = border(props);
    }
    if (node.type === 'Box' && hover) hover = border(hover);
    return {
      type: node.type,
      ...(props && Object.keys(props).length ? { props } : {}),
      ...(hover && Object.keys(hover).length ? { hover } : {}),
      ...(node.children ? { children: node.children.map(walk) } : {}),
    };
  };
  const adjusted = walk(tree) as ModRenderElement;
  if (cut)
    notes.set(
      'text cut',
      `ui.render (${site}): ${total} characters of text are drawn up to the first ${drawn}`,
    );
  return {
    tree: adjusted,
    notes: [...notes].map(([key, text]) => ({ key, text })),
  };
}
