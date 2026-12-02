/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  fetchGitDiff,
  type GitDiffResult,
  type PerFileStats,
} from '@qwen-code/qwen-code-core';
import {
  CommandKind,
  type CommandContext,
  type MessageActionReturn,
  type OpenDialogActionReturn,
  type SlashCommand,
} from './types.js';
import { t } from '../../i18n/index.js';
import { type DiffRenderModel, type DiffRenderRow } from '../types.js';
import { sanitizeFilenameForDisplay } from '../utils/textUtils.js';

// 【補足】このファイルの役割: スラッシュコマンド `/diff` の定義と、その表示用データ変換・テキスト描画。
// - 対話モード: 'diff' ダイアログ（ターンごとの差分表示）を開くだけ。
// - 非対話 / ACP: コアの fetchGitDiff() で「作業ツリー vs HEAD」の変更統計を取得し、プレーンテキストで返す。
// buildDiffRenderModel()/computeDiffColumnWidths()/renderDiffModelText() は公開関数で、
// computeDiffColumnWidths() は Ink（React ベースの端末 UI）コンポーネント
// packages/cli/src/ui/components/messages/DiffStatsDisplay.tsx からも使われ、列揃えを共有する。

// 【補足】`/diff` の action 本体。戻り値の型 `MessageActionReturn | OpenDialogActionReturn | void` は
// ユニオン型で、「メッセージ」「ダイアログを開く」「何もしない」のいずれかを返し得ることを表す。
async function diffAction(
  context: CommandContext,
): Promise<MessageActionReturn | OpenDialogActionReturn | void> {
  const { config } = context.services;
  if (!config) {
    return {
      type: 'message',
      messageType: 'error',
      content: t('Configuration not available.'),
    };
  }

  // 【補足】シェル実行サンドボックス（ツール実行用のサンドボックスポリシー）が有効な場合、CLI 本体から
  // 直接 git を実行して差分を取るとサンドボックスを迂回することになるため【推測】、拒否して Shell ツール経由を促す。
  if (config.getShellExecutionSandbox?.()) {
    return {
      type: 'message',
      messageType: 'error',
      content:
        'Diff preview unavailable in tool sandbox. Run git diff through the Shell tool.',
    };
  }

  // Interactive mode: open the per-turn diff dialog. Non-interactive / ACP
  // paths keep the plain-text "working tree vs HEAD" summary so pipes, logs,
  // and remote transports that don't speak Ink still get legible output.
  //
  // 日本語
  // 対話モード: ターンごとの差分ダイアログを開く。非対話 / ACP の経路では、プレーンテキストの
  // 「作業ツリー vs HEAD」の要約を維持する。パイプ、ログ、Ink を解釈しないリモート通信路でも
  // 読める出力を得られるようにするため。
  if (context.executionMode === 'interactive') {
    return { type: 'dialog', dialog: 'diff' };
  }

  const cwd = config.getWorkingDir() || config.getProjectRoot();
  if (!cwd) {
    return {
      type: 'message',
      messageType: 'error',
      content: t('Could not determine current working directory.'),
    };
  }

  // 【補足】fetchGitDiff()（packages/core 側）は git リポジトリでない、HEAD が無い、マージ等の途中、
  // といった場合に null を返す。例外（git コマンドの失敗など）はエラーメッセージに変換する。
  let result: GitDiffResult | null;
  try {
    result = await fetchGitDiff(cwd);
  } catch (error) {
    return {
      type: 'message',
      messageType: 'error',
      content: `${t('Failed to compute git diff stats')}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }

  if (!result) {
    return {
      type: 'message',
      messageType: 'info',
      content: t(
        'No diff available. Either this is not a git repository, HEAD is missing, or a merge/rebase/cherry-pick/revert is in progress.',
      ),
    };
  }

  if (result.stats.filesCount === 0) {
    return {
      type: 'message',
      messageType: 'info',
      content: t('Clean working tree — no changes against HEAD.'),
    };
  }

  const model = buildDiffRenderModel(result);

  return {
    type: 'message',
    messageType: 'info',
    content: renderDiffModelText(model),
  };
}

/**
 * Convert the raw `fetchGitDiff` result into a display-ready structure that
 * both the Ink component and the plain-text renderer consume.
 *
 * Row order is the iteration order of `result.perFileStats`, which is a
 * `Map` and therefore preserves insertion order: tracked numstat entries
 * first (alphabetical, as git emits them), then untracked entries appended
 * by `fetchGitDiff` in their `ls-files --others` order. Renderers depend on
 * this — if `perFileStats` ever switches to a different container, the row
 * sequence must continue to be stable across runs.
 *
 * 日本語
 * `fetchGitDiff` の生の結果を、Ink コンポーネントとプレーンテキスト描画の両方が使う表示用の構造に変換する。
 *
 * 行の順序は `result.perFileStats` の反復順になる。これは `Map` なので挿入順が保たれる。
 * つまり、追跡済みファイルの numstat エントリが先（git が出力するとおりアルファベット順）、
 * その後に `fetchGitDiff` が `ls-files --others` の順で追加した未追跡エントリが続く。
 * 描画側はこの順序に依存しているので、`perFileStats` を別のコンテナに変える場合も、
 * 行の並びが実行ごとに安定していなければならない。
 *
 * 【補足】hiddenCount: 全変更ファイル数（stats.filesCount）のうち、perFileStats に含まれず
 * 表示されないファイル数。fetchGitDiff がファイル別の詳細件数に上限（MAX_FILES 等。
 * packages/core/src/utils/gitDiff.ts）を設けているため差が生じ得る。
 */
export function buildDiffRenderModel(result: GitDiffResult): DiffRenderModel {
  const rows: DiffRenderRow[] = [];
  for (const [filename, s] of result.perFileStats) {
    rows.push(toRow(filename, s));
  }
  const hiddenCount = Math.max(0, result.stats.filesCount - rows.length);
  return {
    filesCount: result.stats.filesCount,
    linesAdded: result.stats.linesAdded,
    linesRemoved: result.stats.linesRemoved,
    rows,
    hiddenCount,
  };
}

// 【補足】1 ファイル分の統計を表示行に変換する。バイナリファイルは行数を持たないので added/removed を
// 含めない。未追跡（新規）ファイルは削除行が無いので removed を 0 にする。
// `Boolean(x)` は undefined を false に正規化するため（任意プロパティを必須 boolean にそろえる）。
function toRow(filename: string, s: PerFileStats): DiffRenderRow {
  if (s.isBinary) {
    return {
      filename,
      oldPath: s.oldPath,
      isBinary: true,
      isUntracked: Boolean(s.isUntracked),
      isDeleted: Boolean(s.isDeleted),
      truncated: false,
    };
  }
  return {
    filename,
    oldPath: s.oldPath,
    added: s.added,
    removed: s.isUntracked ? 0 : s.removed,
    isBinary: false,
    isUntracked: Boolean(s.isUntracked),
    isDeleted: Boolean(s.isDeleted),
    truncated: Boolean(s.truncated),
  };
}

/**
 * Single source of truth for the per-row column layout. Used by both the
 * Ink component and the plain-text renderer so the two paths can never
 * silently disagree on alignment.
 *
 * 日本語
 * 行ごとの列レイアウトを決める唯一の情報源（single source of truth）。Ink コンポーネントと
 * プレーンテキスト描画の両方が使うので、2 つの経路で桁揃えが知らないうちに食い違うことはない。
 */
export interface DiffColumnWidths {
  /** Digits in the widest non-binary `added` value (min 1). （バイナリ以外で最大の `added` 値の桁数。最小 1） */
  addWidth: number;
  /** Digits in the widest non-binary `removed` value (min 1). （バイナリ以外で最大の `removed` 値の桁数。最小 1） */
  remWidth: number;
  /** Visual width of the `+X -Y` stat column, used to pad the binary `~`
   *  marker so it lines up with the numeric rows.
   *  （`+X -Y` 統計列の表示幅。バイナリ用の `~` マーカーを数値行とそろえるためのパディングに使う） */
  statColumnWidth: number;
}

// 【補足】全行（バイナリ除く）の added/removed の最大値から桁数を求める。
// 例: 最大 added=120, removed=7 なら addWidth=3, remWidth=1, statColumnWidth=1+3+1+1+1=7（"+120 -7"）。
export function computeDiffColumnWidths(
  rows: readonly DiffRenderRow[],
): DiffColumnWidths {
  let maxAdded = 0;
  let maxRemoved = 0;
  for (const r of rows) {
    if (r.isBinary) continue;
    if ((r.added ?? 0) > maxAdded) maxAdded = r.added ?? 0;
    if ((r.removed ?? 0) > maxRemoved) maxRemoved = r.removed ?? 0;
  }
  const addWidth = String(maxAdded).length;
  const remWidth = String(maxRemoved).length;
  // `+` + addDigits + ' ' + `-` + remDigits.
  // （`+` + 追加行数の桁 + 空白 + `-` + 削除行数の桁）
  const statColumnWidth = 1 + addWidth + 1 + 1 + remWidth;
  return { addWidth, remWidth, statColumnWidth };
}

/**
 * Plain-text rendering of a `DiffRenderModel`. Used in non-interactive / ACP
 * modes where no Ink renderer is available, and as the source of truth for
 * the text column layout the Ink component mirrors.
 *
 * 日本語
 * `DiffRenderModel` をプレーンテキストで描画する。Ink の描画が使えない非対話 / ACP モードで使い、
 * Ink コンポーネントがまねるテキスト列レイアウトの基準にもなる。
 * 【補足】出力例:
 *   2 files changed, +12 / -3
 *     +10 -3  src/a.ts
 *     + 2 -0  src/b.ts (new)
 */
export function renderDiffModelText(model: DiffRenderModel): string {
  const { filesCount, linesAdded, linesRemoved, rows, hiddenCount } = model;
  const header =
    filesCount === 1
      ? t('{{count}} file changed, +{{added}} / -{{removed}}', {
          count: String(filesCount),
          added: String(linesAdded),
          removed: String(linesRemoved),
        })
      : t('{{count}} files changed, +{{added}} / -{{removed}}', {
          count: String(filesCount),
          added: String(linesAdded),
          removed: String(linesRemoved),
        });
  const lines = formatRowsText(rows);
  const capNote =
    hiddenCount > 0 && rows.length > 0
      ? `\n  ${t('…and {{hidden}} more (showing first {{shown}})', {
          hidden: String(hiddenCount),
          shown: String(rows.length),
        })}`
      : '';
  return lines.length > 0 ? `${header}\n${lines.join('\n')}${capNote}` : header;
}

// 【補足】各行を「  +追加 -削除  ファイル名 (注記)」形式の文字列にする。数値は padStart で右寄せし、
// バイナリ行は数値の代わりに `~` を同じ幅で表示する。
function formatRowsText(rows: DiffRenderRow[]): string[] {
  if (rows.length === 0) return [];
  const { addWidth, remWidth, statColumnWidth } = computeDiffColumnWidths(rows);

  const out: string[] = [];
  for (const r of rows) {
    // Escape ANSI sequences AND standalone control bytes in the filename. Git
    // permits raw bytes like `\x1b`, `\n`, `\r`, BEL, BS in tracked / untracked
    // paths, and the non-interactive (and ACP) text path streams straight to
    // stdout / logs / transports without going through the interactive
    // history's `escapeAnsiCtrlCodes(item)` sanitizer in `HistoryItemDisplay`.
    // Without this hop, a hostile filename could inject color resets, cursor
    // moves, full screen clears, or layout-breaking newlines into CI logs and
    // any consumer's terminal.
    //
    // 日本語
    // ファイル名中の ANSI エスケープシーケンスと単独の制御バイトをエスケープする。Git は追跡済み/未追跡の
    // パスに `\x1b`、`\n`、`\r`、BEL、BS などの生バイトを許す。非対話（および ACP）のテキスト経路は、
    // 対話モードの履歴が `HistoryItemDisplay` で通す `escapeAnsiCtrlCodes(item)` のサニタイザーを経由せず、
    // stdout・ログ・通信路へそのまま流れる。この処理が無いと、悪意あるファイル名によって CI ログや
    // 利用者の端末に色のリセット、カーソル移動、全画面クリア、レイアウトを壊す改行を注入され得る。
    const safeName = sanitizeFilenameForDisplay(r.filename);
    // Renames carry the pre-rename path; show `old → new` so the move is
    // visible (the row is still addressed by the new path).
    // リネームの場合は変更前のパスを持つので、移動がわかるよう `旧 → 新` と表示する
    // （行自体は新しいパスで識別される）。
    const displayName = r.oldPath
      ? `${sanitizeFilenameForDisplay(r.oldPath)} → ${safeName}`
      : safeName;
    if (r.isBinary) {
      const suffix = r.isUntracked
        ? ` ${t('(binary, new)')}`
        : r.isDeleted
          ? ` ${t('(binary, deleted)')}`
          : ` ${t('(binary)')}`;
      out.push(`  ${padMarker('~', statColumnWidth)}  ${displayName}${suffix}`);
      continue;
    }
    const added = `+${String(r.added ?? 0).padStart(addWidth)}`;
    const removed = `-${String(r.removed ?? 0).padStart(remWidth)}`;
    let suffix = '';
    if (r.isUntracked) {
      suffix = r.truncated ? ` ${t('(new, partial)')}` : ` ${t('(new)')}`;
    } else if (r.isDeleted) {
      suffix = ` ${t('(deleted)')}`;
    }
    out.push(`  ${added} ${removed}  ${displayName}${suffix}`);
  }
  return out;
}

// 【補足】マーカー文字列を指定幅まで右側を空白で埋める（左寄せ）。
function padMarker(marker: string, width: number): string {
  if (marker.length >= width) return marker;
  return `${marker}${' '.repeat(width - marker.length)}`;
}

export const diffCommand: SlashCommand = {
  name: 'diff',
  get description() {
    return t('Show working-tree change stats versus HEAD');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  action: diffAction,
};
