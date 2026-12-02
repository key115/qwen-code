/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スラッシュコマンドの「表示用メタデータ」を作る小さな関数群。
// - 出どころバッジ（[Skill] / [MCP] / [Extension: Rust] など）、/help のグループ分け、
//   対応モード表記（[all] / [headless] など）、エイリアス付き表示名、サブコマンド名一覧。
// - 主な利用元: ui/components/Help.tsx（/help 画面）、ui/hooks/useSlashCompletion.ts（補完ポップアップ）、
//   ui/opentui/help-content.ts、ui/components/skills/SkillsManagerDialog.tsx、
//   services/command-factory.ts・SkillCommandLoader.ts（extensionOwnerLabel でラベル生成）。
import type { SlashCommand } from '../ui/commands/types.js';
import { t } from '../i18n/index.js';
import { truncateToWidth } from '../ui/utils/textUtils.js';
import { getEffectiveSupportedModes } from './commandUtils.js';

// 【補足】/help 画面でのコマンドのグループ。key は識別子、title は見出し、order は表示順（小さいほど上）。
export type CommandSourceGroup = {
  key: 'built-in' | 'bundled-skill' | 'custom' | 'plugin' | 'mcp' | 'other';
  title: string;
  order: number;
};

/**
 * The two fields that identify which extension owns something: the canonical
 * name (the id) and the localized display name.
 *
 * A `SkillConfig` spells these `extensionName` / `extensionDisplayName` and an
 * `Extension` spells them `name` / `displayName`, so callers adapt rather than
 * rename — this stays the only place that knows which of the two wins.
 *
 * 日本語
 * 何かを所有している拡張機能を特定する 2 つのフィールド: 正規名（ID）とローカライズされた表示名。
 *
 * `SkillConfig` ではこれらを `extensionName` / `extensionDisplayName`、`Extension` では
 * `name` / `displayName` と綴る。そのため呼び出し側は名前を変えずにこの形へ合わせる（アダプトする）。
 * こうして、2 つのうちどちらが優先されるかを知っているのはここだけになる。
 */
export type ExtensionOwner = {
  name?: string;
  displayName?: string;
};

/**
 * Names the extension that owns a command or skill, for display: `Extension:
 * Rust`.
 *
 * Every surface that attributes something to an extension prints this and
 * nothing else, so "the same owner on every surface" is structural rather than
 * a property each surface has to reproduce correctly. The display name wins
 * because it is what the extension author chose to be seen as; the id is the
 * fallback for an extension that declared none.
 *
 * Never recovered by parsing a name: `:` is legal inside a skill name, so a
 * prefix split can attribute a skill to the wrong owner. Use the stored
 * fields.
 *
 * Lives in `services/` because both a service (this file, for command badges)
 * and a ui util (skill level labels) need it, and ui importing services is
 * this codebase's direction.
 *
 * 日本語
 * コマンドやスキルを所有する拡張機能の名前を、表示用に返す: `Extension: Rust`。
 *
 * 何かを拡張機能に帰属させて表示する箇所は、すべてこの関数の出力だけを表示する。これにより
 * 「どの表示箇所でも所有者が同じ」ことが、各箇所が正しく再現すべき性質ではなく構造上の保証になる。
 * 表示名を優先するのは、それが拡張機能の作者が見せたいと選んだ名前だから。ID は表示名を宣言して
 * いない拡張機能のためのフォールバック。
 *
 * 名前を解析して所有者を復元してはならない: スキル名の中に `:` を含めることは合法なので、接頭辞で
 * 分割すると誤った所有者に帰属させる可能性がある。保存済みのフィールドを使うこと。
 *
 * `services/` に置いているのは、サービス（このファイル: コマンドのバッジ用）と ui のユーティリティ
 * （スキルレベルのラベル）の両方が必要とし、ui が services を import するのがこのコードベースの依存方向だから。
 */
export function extensionOwnerLabel(owner: ExtensionOwner): string {
  // `||`, not `??`: an extension whose manifest declares `"displayName": ""`
  // reaches here with an empty string (`resolveLocalizableString` passes a
  // plain string through untouched and nothing validates the field), which
  // would print a label with no owner in it.
  //
  // 日本語
  // `??` ではなく `||` を使う: マニフェストで `"displayName": ""` と宣言した拡張機能は、空文字列のまま
  // ここに届く（`resolveLocalizableString` はただの文字列を手を加えずに通し、このフィールドを検証する
  // 処理も無い）。`??` だと空文字列が採用され、所有者名の無いラベルが表示されてしまう。
  // 【補足】`??` は null/undefined のときだけ右辺を使い、`||` は空文字列・0 など falsy 全般で右辺を使う。
  return `${t('Extension:')} ${owner.displayName || owner.name || 'unknown'}`;
}

/**
 * Caps the owner text a surface prints, so an unbounded display name cannot
 * widen the layout it sits in.
 *
 * The completion popup sizes its label column to the longest
 * `label + argumentHint + sourceBadge` row and caps that column at half the
 * content width (`SuggestionsDisplay.tsx`), while the badge renders in a
 * `flexShrink: 0` box — so a long display name squeezes the description column
 * instead of truncating. The help overlay's meta column has the same shape.
 * 35 leaves the display name the 24 columns every fixed text column here
 * already uses (`NAME_COLUMN` in the skills dialog) on top of the
 * `Extension: ` prefix, and keeps the bracketed badge inside the popup's
 * half-width cap at 80 columns. Measured in terminal columns, not UTF-16
 * units: the layouts consuming the badge count cells, and wide characters
 * (CJK display names) take two.
 *
 * 日本語
 * 表示箇所が出力する所有者テキストの幅に上限を設け、長すぎる表示名がレイアウトを広げないようにする。
 *
 * 補完ポップアップはラベル列の幅を最長の `label + argumentHint + sourceBadge` 行に合わせ、その列を
 * コンテンツ幅の半分で頭打ちにする（`SuggestionsDisplay.tsx`）。一方バッジは `flexShrink: 0` のボックスで
 * 描画されるので、長い表示名は切り詰められずに説明列を押しつぶしてしまう。ヘルプ画面のメタ列も同じ構造。
 * 35 にすると、`Extension: ` 接頭辞に加えて、ここで既にあらゆる固定テキスト列が使っている 24 列
 * （スキルダイアログの `NAME_COLUMN`）を表示名に残せ、かつ 80 列の端末でも角括弧付きバッジが
 * ポップアップの半幅の上限に収まる。UTF-16 の単位ではなく端末の列数で測る: バッジを使うレイアウトは
 * セル数を数えており、全角文字（CJK の表示名）は 2 列を占めるため。
 */
export const MAX_EXTENSION_OWNER_LABEL_WIDTH = 35;

// 【補足】補完ポップアップや /help に出す出どころバッジ文字列を返す（不要なら null）。
// 組み込みコマンドはバッジなし。`Pick<T, K>` は型 T から指定プロパティだけを取り出したユーティリティ型
// （テストや呼び出し側が SlashCommand 全体を用意しなくて済む）。
export function getCommandSourceBadge(
  command: Pick<SlashCommand, 'source' | 'sourceLabel' | 'sourceDetail'>,
): string | null {
  switch (command.source) {
    case 'bundled-skill':
      return '[Skill]';
    case 'skill-dir-command':
      if (command.sourceDetail === 'user') {
        return '[User]';
      }
      if (command.sourceDetail === 'project') {
        return '[Project]';
      }
      return '[Custom]';
    case 'plugin-command':
      if (command.sourceDetail !== 'extension') {
        return '[Plugin]';
      }
      // The loader already named the owner; a generic `[Extension]` would
      // throw away the one piece of provenance the reader needs when several
      // extensions are installed. `sourceLabel` is display text and may be
      // localized — that is correct here, this is a display surface.
      //
      // 日本語
      // ローダーが既に所有者名を付けている。汎用の `[Extension]` にすると、複数の拡張機能がインストール
      // されているときに読み手が必要とする唯一の出どころ情報を捨ててしまう。`sourceLabel` は表示用テキストで
      // ローカライズされている可能性があるが、ここは表示箇所なのでそれで正しい。
      return command.sourceLabel
        ? `[${truncateToWidth(command.sourceLabel, MAX_EXTENSION_OWNER_LABEL_WIDTH)}]`
        : '[Extension]';
    case 'mcp-prompt':
      return '[MCP]';
    case 'workflow-command':
      // Only an extension workflow names an owner; project and user workflows
      // keep their unbadged rows.
      // 所有者名を示すのは拡張機能のワークフローだけ。プロジェクトとユーザーのワークフローはバッジなしの行のまま。
      return command.sourceDetail === 'extension' && command.sourceLabel
        ? `[${truncateToWidth(command.sourceLabel, MAX_EXTENSION_OWNER_LABEL_WIDTH)}]`
        : null;
    case 'builtin-command':
    default:
      return null;
  }
}

// 【補足】/help（ui/components/Help.tsx）でコマンドを見出し付きのグループに分けるための情報を返す。
export function getCommandSourceGroup(
  command: Pick<SlashCommand, 'source'>,
): CommandSourceGroup {
  switch (command.source) {
    case 'builtin-command':
      return { key: 'built-in', title: 'Built-in Commands', order: 0 };
    case 'bundled-skill':
      return { key: 'bundled-skill', title: 'Bundled Skills', order: 1 };
    case 'skill-dir-command':
      return { key: 'custom', title: 'Custom Commands', order: 2 };
    case 'plugin-command':
      return { key: 'plugin', title: 'Plugin Commands', order: 3 };
    case 'mcp-prompt':
      return { key: 'mcp', title: 'MCP Commands', order: 4 };
    default:
      return { key: 'other', title: 'Other Commands', order: 5 };
  }
}

// 【補足】コマンドが使える実行モードを短い表記にする。
// 全モード → [all]、非対話＋ACP のみ → [headless]、対話のみ → [interactive]、それ以外は [i] [ni] [acp] を並べる。
export function formatSupportedModes(command: SlashCommand): string {
  const modes = getEffectiveSupportedModes(command);
  const hasInteractive = modes.includes('interactive');
  const hasNonInteractive = modes.includes('non_interactive');
  const hasAcp = modes.includes('acp');

  if (hasInteractive && hasNonInteractive && hasAcp) {
    return '[all]';
  }

  if (!hasInteractive && hasNonInteractive && hasAcp) {
    return '[headless]';
  }

  if (hasInteractive && !hasNonInteractive && !hasAcp) {
    return '[interactive]';
  }

  return modes
    .map((mode) => {
      switch (mode) {
        case 'interactive':
          return '[i]';
        case 'non_interactive':
          return '[ni]';
        case 'acp':
          return '[acp]';
        default:
          return `[${mode}]`;
      }
    })
    .join(' ');
}

// 【補足】表示用のコマンド名を作る。例: prefix='/' → "/quit (exit, q)"。
// matchedAlias 指定時は「どのエイリアスで一致したか」を "(alias: x)" で示し、includeAliases=false なら名前のみ。
export function getCommandDisplayName(
  command: Pick<SlashCommand, 'name' | 'altNames'>,
  options: {
    prefix?: string;
    matchedAlias?: string;
    includeAliases?: boolean;
  } = {},
): string {
  const prefix = options.prefix ?? '';
  const baseLabel = `${prefix}${command.name}`;

  if (options.matchedAlias) {
    return `${baseLabel} (alias: ${options.matchedAlias})`;
  }

  if (options.includeAliases === false) {
    return baseLabel;
  }

  const altNames = command.altNames?.filter(Boolean);
  if (!altNames || altNames.length === 0) {
    return baseLabel;
  }

  return `${baseLabel} (${altNames.join(', ')})`;
}

// 【補足】非表示でないサブコマンドの名前一覧を返す（サブコマンドが無ければ空配列）。
export function getCommandSubcommandNames(command: SlashCommand): string[] {
  return (
    command.subCommands
      ?.filter((subCommand) => !subCommand.hidden)
      .map((subCommand) => subCommand.name) ?? []
  );
}
