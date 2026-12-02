/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Help overlay for the OpenTUI renderer (PR1 slice 1): renders the same
 * content as the original ink `Help` dialog — tab bar (general / commands /
 * custom-commands), shortcut grid, grouped command listing with the original
 * 18-line scroll window, docs footer. Tab/Shift+Tab/Esc/↑/↓ key handling
 * lives in the backend (the composer owns focus); this component is pure
 * presentation fed by `help-content.ts`.
 *
 * Reconciler-safe: `<text>` children are only strings or `<span>` segments
 * (TextNodeRenderable rejects nested `<text>` renderables). The tab body is
 * height-capped via `computeHelpBodyRows`, so the docs footer and the key
 * hints remain visible on an 80x24 terminal.
 *
 * 日本語
 * OpenTUI レンダラー用のヘルプオーバーレイ（PR1 スライス 1）: 元の ink の `Help` ダイアログと
 * 同じ内容を描画する。タブバー（general / commands / custom-commands）、ショートカットの格子、
 * 元と同じ 18 行のスクロール窓を持つグループ化されたコマンド一覧、ドキュメントへのフッター。
 * Tab/Shift+Tab/Esc/↑/↓ のキー処理はバックエンド側にあり（フォーカスは入力欄が持つ）、
 * このコンポーネントは `help-content.ts` から供給されるデータを表示するだけの純粋な表示部品である。
 *
 * リコンサイラー（reconciler）安全: `<text>` の子は文字列か `<span>` 断片だけにする
 * （TextNodeRenderable は入れ子の `<text>` を受け付けない）。タブ本文は `computeHelpBodyRows` で
 * 高さの上限が決まるので、80x24 の端末でもドキュメントのフッターとキー操作ヒントが見えたままになる。
 */

// 【補足】このファイルの役割: /help ダイアログの見た目（JSX）だけを担う。呼び出し元は
// opentui-dialog-mount.tsx（HelpOverlay を描画し、tab / scroll / bodyRows / width を渡す）。
// <box> / <text> / <span> は @opentui/react が提供する端末 UI 用の要素で、ブラウザの DOM 要素ではない。
// fg / bg は文字色・背景色、attributes={1} は太字を表す。

import { C } from './theme.js';
import type { SlashCommand } from '../commands/types.js';
import { t } from '../../i18n/index.js';
import {
  HELP_DOCS_URL,
  HELP_KEY_COL_WIDTH,
  HELP_TABS,
  buildHelpCommandsLines,
  buildHelpCustomCommandLines,
  computeHelpWidthLayout,
  getHelpShortcuts,
  helpCommandWindowRows,
  helpScrollMax,
  truncateHelpText,
  type HelpLine,
  type HelpTab,
  type HelpWidthLayout,
} from './help-content.js';

// 【補足】HelpLine ユニオンから signature 行の型だけを取り出した型。
type SignatureLine = Extract<HelpLine, { type: 'signature' }>;

// 【補足】ショートカット 1 行: 固定幅のキー列 + 切り詰めた説明文。
function ShortcutRow(props: {
  shortcutKey: string;
  desc: string;
  descWidth: number;
}) {
  return (
    <box flexDirection="row">
      <box width={HELP_KEY_COL_WIDTH} flexShrink={0}>
        <text fg={C.accent}>{props.shortcutKey}</text>
      </box>
      <text fg={C.text}>{truncateHelpText(props.desc, props.descWidth)}</text>
    </box>
  );
}

function GeneralHelp(props: { layout: HelpWidthLayout }) {
  const { layout } = props;
  const shortcuts = getHelpShortcuts();
  const left = shortcuts.slice(0, Math.ceil(shortcuts.length / 2));
  const right = shortcuts.slice(Math.ceil(shortcuts.length / 2));
  // Fixed-width columns (ink parity): flex-grow columns without truncation
  // overlapped each other below ~100 terminal columns and wrapped rows out
  // of the capped body window at 80.
  // 固定幅の列（ink と同等）: 切り詰め無しの伸縮列だと、端末幅が約 100 桁未満で列同士が
  // 重なり、80 桁では行が折り返して上限付きの本文領域からはみ出していた。
  // 【補足】ショートカット一覧を前半/後半に分け、左右 2 列に並べる。
  const column = (rows: typeof left, width: number, descWidth: number) => (
    <box flexDirection="column" width={width} flexShrink={0}>
      {rows.map((s) => (
        <ShortcutRow
          key={s.key}
          shortcutKey={s.key}
          desc={s.description}
          descWidth={descWidth}
        />
      ))}
    </box>
  );
  return (
    <box flexDirection="column">
      <box marginBottom={1} width={layout.bodyWidth}>
        <text fg={C.text}>
          {t(
            'Qwen Code understands your codebase, makes edits with your permission, and executes commands right from your terminal.',
          )}
        </text>
      </box>
      <text fg={C.text} attributes={1}>
        {t('Shortcuts')}
      </text>
      <box flexDirection="row" gap={2}>
        {column(left, layout.colWidth, layout.descWidth)}
        {column(right, layout.colWidth, layout.descWidth)}
      </box>
    </box>
  );
}

// 【補足】HelpLine の type ごとに見た目を変えて 1 行を描画する。if で type を判定すると
// TS が line の型を絞り込む（line.count は group のときだけ参照できる）。
function CommandListLine(props: { line: HelpLine }) {
  const { line } = props;
  if (line.type === 'blank') {
    return <text> </text>;
  }
  if (line.type === 'group') {
    return (
      <text fg={C.text} attributes={1}>
        {line.text} <span fg={C.dim}>{`(${line.count})`}</span>
      </text>
    );
  }
  if (line.type === 'signature') {
    return (
      <box flexDirection="row">
        <text fg={C.accent}> {line.text}</text>
        {line.meta ? <text fg={C.dim}> {line.meta}</text> : null}
      </box>
    );
  }
  return (
    <box paddingLeft={4}>
      <text fg={line.type === 'description' ? C.text : C.dim}>{line.text}</text>
    </box>
  );
}

/** Scrollable command listing, windowed to whatever the body budget leaves. （スクロール可能なコマンド一覧。本文の予算で残った行数分だけを表示窓として見せる） */
// 【補足】処理の流れ:
//   1. タブに応じて行データを作る（空なら「コマンドなし」メッセージ）。
//   2. 表示窓の行数と最大スクロール位置を計算し、scroll を 0〜maxScroll に収める。
//   3. 見えている範囲の先頭/末尾のコマンドが全体の何番目かを数え、「↑/↓ でスクロール (3-10/42)」
//      のようなヒントに使う（スクロールが必要なときだけ表示）。
function CommandsHelp(props: {
  commands: readonly SlashCommand[];
  customOnly: boolean;
  scroll: number;
  width: number;
  bodyRows: number;
}) {
  const { commands, customOnly, scroll, width, bodyRows } = props;
  const lines = customOnly
    ? buildHelpCustomCommandLines(commands, width)
    : buildHelpCommandsLines(commands, width);
  if (lines.length === 0) {
    return (
      <text fg={C.dim}>
        {customOnly
          ? t('No custom commands are currently available.')
          : t('No commands are currently available.')}
      </text>
    );
  }
  const windowRows = helpCommandWindowRows(bodyRows);
  const maxScroll = helpScrollMax(lines, windowRows);
  const offset = Math.max(0, Math.min(scroll, maxScroll));
  const visible = lines.slice(offset, offset + windowRows);
  const signatures = lines.filter(
    (l): l is SignatureLine => l.type === 'signature',
  );
  const visibleSignatures = visible.filter(
    (l): l is SignatureLine => l.type === 'signature',
  );
  const firstCmd =
    visibleSignatures.length > 0
      ? signatures.indexOf(visibleSignatures[0]) + 1
      : 0;
  const lastCmd =
    visibleSignatures.length > 0
      ? signatures.indexOf(visibleSignatures[visibleSignatures.length - 1]) + 1
      : 0;
  return (
    <box flexDirection="column">
      <box marginBottom={1}>
        <text fg={C.text}>
          {customOnly
            ? t('Browse custom, skill, plugin, and MCP commands:')
            : t('Browse built-in commands:')}
        </text>
      </box>
      <box flexDirection="column" height={windowRows}>
        {visible.map((line, index) => (
          <CommandListLine key={`${line.type}:${index}`} line={line} />
        ))}
      </box>
      {maxScroll > 0 && (
        <box marginTop={1}>
          <text fg={C.dim}>
            {t('Use ↑/↓ to scroll')}{' '}
            {`(${firstCmd === lastCmd ? `${firstCmd}` : `${firstCmd}-${lastCmd}`}/${signatures.length})`}
          </text>
        </box>
      )}
    </box>
  );
}

// 【補足】ヘルプオーバーレイ本体。tab と scroll はバックエンド側のキー処理が管理する状態で、
// このコンポーネントは受け取った値をそのまま描画するだけ（自身は状態を持たない）。
export function HelpOverlay(props: {
  commands: readonly SlashCommand[];
  tab: HelpTab;
  scroll: number;
  /**
   * Row budget for the tab body (computeHelpBodyRows). The body is capped to
   * this height so the footer/hints below it always fit on screen.
   *
   * 日本語
   * タブ本文の行数の予算（computeHelpBodyRows の結果）。本文の高さをこれで上限づけるので、
   * その下のフッターとヒントは常に画面に収まる。
   */
  bodyRows: number;
  /**
   * Width of the popup area the shell gives this dialog: the terminal minus
   * the wrapper's two-column margins, capped at 100 (ink's `mainAreaWidth`).
   * Drives the border-box width and the two fixed-width shortcut columns so
   * narrow terminals truncate with an ellipsis instead of overlapping.
   *
   * 日本語
   * シェルがこのダイアログに割り当てるポップアップ領域の幅: 端末幅からラッパーの左右 2 桁ずつの
   * 余白を引き、100 を上限としたもの（ink の `mainAreaWidth`）。枠を含む幅と、2 つの固定幅
   * ショートカット列の幅を決めるので、狭い端末では列が重ならずに省略記号で切り詰められる。
   */
  width: number;
}) {
  const { commands, tab, scroll, bodyRows } = props;
  const layout = computeHelpWidthLayout(props.width);
  // 【補足】構成: 枠線付きの箱 → ヘッダー（"Qwen Code" + タブ。選択中のタブは背景色付き）→
  // 高さ上限付きのタブ本文 → ドキュメント URL のフッター → キー操作ヒント。
  // タブの id（'screen-reader-selected-tab' 等）は名前からしてスクリーンリーダー向けに
  // 選択状態を示すためのもの【推測】。
  return (
    <box flexShrink={1} flexGrow={1}>
      <box
        flexDirection="column"
        borderStyle="single"
        borderColor={C.accent}
        width={layout.safeWidth}
      >
        <box
          flexDirection="column"
          paddingLeft={2}
          paddingRight={2}
          paddingY={1}
        >
          <box flexDirection="row">
            <text fg={C.accent} attributes={1}>
              Qwen Code
            </text>
            <text fg={C.dim}> </text>
            {HELP_TABS.map(({ tab: tabId, label }) => {
              const active = tabId === tab;
              return (
                <box key={tabId} marginLeft={1}>
                  <text
                    id={
                      active
                        ? 'screen-reader-selected-tab'
                        : 'screen-reader-unselected-tab'
                    }
                    fg={active ? '#000000' : C.text}
                    bg={active ? C.accent : undefined}
                  >
                    {` ${t(label)} `}
                  </text>
                </box>
              );
            })}
          </box>
          <box
            marginTop={1}
            flexDirection="column"
            maxHeight={bodyRows}
            overflow="hidden"
          >
            {tab === 'general' && <GeneralHelp layout={layout} />}
            {tab === 'commands' && (
              <CommandsHelp
                commands={commands}
                customOnly={false}
                scroll={scroll}
                width={layout.safeWidth}
                bodyRows={bodyRows}
              />
            )}
            {tab === 'custom-commands' && (
              <CommandsHelp
                commands={commands}
                customOnly={true}
                scroll={scroll}
                width={layout.safeWidth}
                bodyRows={bodyRows}
              />
            )}
          </box>
          <box marginTop={1}>
            <text fg={C.dim}>
              {t('For more help:')} <span fg={C.accent}>{HELP_DOCS_URL}</span>
            </text>
          </box>
          <box marginTop={1}>
            <text fg={C.dim}>
              {t('Tab/Shift+Tab to switch tabs  ·  Esc to cancel')}
            </text>
          </box>
        </box>
      </box>
    </box>
  );
}
