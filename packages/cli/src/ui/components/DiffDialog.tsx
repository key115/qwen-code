/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text } from 'ink';
import type { StructuredPatchHunk as Hunk } from 'diff';
import type {
  FileHistoryService,
  GitDiffResult,
  PerFileStats,
  TurnDiff,
  TurnFileDiff,
} from '@qwen-code/qwen-code-core';
import type { HistoryItem } from '../types.js';
import { theme } from '../semantic-colors.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { useTurnDiffs, type TurnDiffEntry } from '../hooks/useTurnDiffs.js';
import { useDiffData } from '../hooks/useDiffData.js';
import { DiffRenderer } from './messages/DiffRenderer.js';
import { sanitizeFilenameForDisplay } from '../utils/textUtils.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: /diff コマンドで開く対話型の差分ビューアー。
// 「ソース」を左右キーで切り替えられる:
//   - Current: 作業ツリーと HEAD の差分（`git diff HEAD` 相当。../hooks/useDiffData.ts が取得）
//   - T1, T2 ...: 会話の各ターン（ユーザー 1 回の依頼）で AI が変更したファイルの差分。
//     ファイルチェックポイント（FileHistoryService が編集前後のスナップショットを保存）から
//     ../hooks/useTurnDiffs.ts が算出する
// 画面は 2 モード: 'list'（ファイル一覧, ↑↓ で選択）と 'detail'（選んだファイルの差分を DiffRenderer で表示）。
// Git 由来とターン由来で形の違うデータを、共通の UnifiedFile 型に正規化してから描画するのが設計の要点。
// 主な呼び出し元: components/DialogManager.tsx（uiState.isDiffDialogOpen のとき）。

// 【補足】一覧で同時に表示するファイル数の上限（これを超えると選択位置を中心にスクロールする）。
const MAX_VISIBLE_FILES = 8;

export interface DiffDialogProps {
  history: HistoryItem[];
  cwd: string | undefined;
  fileHistoryService: FileHistoryService | undefined;
  fileCheckpointingEnabled: boolean;
  onClose: () => void;
}

// 【補足】Git 差分とターン差分を一覧表示用に揃えた共通の 1 ファイル分の情報。
type UnifiedFile = {
  /** Raw repo-relative path. Used as a stable map key against
   *  `current.hunks` / `TurnDiff.files[].filePath`. Never rendered to the
   *  terminal — those keys can contain ANSI escapes or bare control bytes
   *  (git allows them in tracked / untracked paths via `-z`).
   *
   *  日本語
   *  リポジトリ相対の生のパス。`current.hunks` / `TurnDiff.files[].filePath` を引くための
   *  安定したマップキーとして使う。端末には決して描画しない — これらのキーには ANSI エスケープや
   *  生の制御バイトが含まれ得る（git は `-z` 経由で追跡/未追跡のパスにそれらを許す）。
   *  【補足】悪意あるファイル名で端末表示を乗っ取られる（エスケープシーケンス注入）のを防ぐためのセキュリティ上の配慮。 */
  path: string;
  /** Sanitized version of `path` safe to drop into a `<Text>` node. （`<Text>` にそのまま入れても安全なよう無害化した `path`） */
  displayPath: string;
  /** Sanitized pre-rename path for renames; absent otherwise. `displayPath`
   *  is the current (post-rename) path used to address the file.
   *  （リネーム時のみ、無害化したリネーム前のパス。`displayPath` はファイルを指すのに使う現在（リネーム後）のパス） */
  oldDisplayPath?: string;
  added: number;
  removed: number;
  isBinary: boolean;
  isUntracked: boolean;
  isDeleted: boolean;
  isNewFile: boolean;
  truncated: boolean;
  oversized: boolean;
  /** Whether the source actually has hunks for this file. Untracked
   *  files don't appear in `git diff HEAD` output, capped/oversized
   *  turn entries have empty hunks — pressing Enter on those would land
   *  the user on a dead-end "No hunks available" screen, so we block
   *  Enter in the keypress handler when this is false.
   *
   *  日本語
   *  ソース側にこのファイルのハンク（差分の塊, hunk）が実際にあるか。未追跡ファイルは `git diff HEAD` の
   *  出力に現れず、上限超過/巨大なターン項目はハンクが空になる — それらで Enter を押すと
   *  「No hunks available」という行き止まりの画面に着いてしまうので、false のときはキー処理で Enter を拒否する。 */
  hasHunks: boolean;
};

// 【補足】判別可能なユニオン型（discriminated union）。kind の値で 'current' か 'turn' かを判別し、
// `if (s.kind === 'turn')` の後では TypeScript が自動で entry プロパティの存在を認識する（型の絞り込み）。
// Java の sealed interface + パターンマッチに近い。
type Source =
  | { kind: 'current'; label: string }
  | { kind: 'turn'; label: string; entry: TurnDiffEntry };

type ViewMode = 'list' | 'detail';

export function DiffDialog({
  history,
  cwd,
  fileHistoryService,
  fileCheckpointingEnabled,
  onClose,
}: DiffDialogProps): React.JSX.Element {
  // 【補足】current: Git 差分（result=統計, hunks=ファイル→ハンク配列の Map, loading）。
  // turns: 履歴から算出したターンごとの差分。どちらも非同期に読み込まれ、読み込み中は loading が true。
  const current = useDiffData(cwd);
  const { turns, loading: turnsLoading } = useTurnDiffs(
    history,
    fileHistoryService,
    fileCheckpointingEnabled,
  );

  // 【補足】先頭が常に "Current"、続いて各ターン（ラベル T<番号>）。
  const sources = useMemo<Source[]>(() => {
    const list: Source[] = [{ kind: 'current', label: t('Current') }];
    for (const entry of turns) {
      list.push({
        kind: 'turn',
        label: `T${entry.turnIndex}`,
        entry,
      });
    }
    return list;
  }, [turns]);

  const [sourceIndex, setSourceIndex] = useState(0);
  const [fileIndex, setFileIndex] = useState(0);
  const [viewMode, setViewMode] = useState<ViewMode>('list');
  // Transient hint shown in place of the nav line when Enter lands on a
  // non-enterable row (binary / oversized / no-hunks). Cleared on the next
  // navigation keypress so it doesn't linger past the user's response.
  //
  // 日本語
  // 入れない行（バイナリ / 巨大 / ハンクなし）で Enter を押したとき、操作案内の行の代わりに出す一時的なヒント。
  // 次のナビゲーションキーで消すので、ユーザーの次の操作以降まで残らない。
  const [keyHint, setKeyHint] = useState<string | null>(null);

  // Derive clamped indexes inline rather than via a useEffect + setState.
  // Effect-based clamping causes an extra render frame (the first paint
  // uses the stale out-of-range index, the effect then schedules a
  // setState that retriggers the render), which can look like a flicker
  // in Ink. Computing on the fly keeps the dialog single-frame consistent
  // when `sources` or `files` shrink between mount and resolve.
  //
  // 日本語
  // インデックスの範囲補正（clamp）は useEffect + setState ではなく、描画中にその場で導出する。
  // エフェクトでの補正は描画フレームを 1 回余分に生む（最初の描画では範囲外の古いインデックスを使い、
  // その後エフェクトが setState を予約して再描画が起きる）ので、Ink ではちらつきに見えることがある。
  // その場で計算すれば、マウントからデータ確定までの間に `sources` や `files` が縮んでも、
  // ダイアログは 1 フレーム内で一貫した状態を保てる。
  const safeSourceIndex = Math.min(
    sourceIndex,
    Math.max(0, sources.length - 1),
  );

  // Reset file selection when switching sources — file lists between
  // sources are unrelated. (This still needs an effect: it's mutating
  // state rather than just clamping on read.)
  //
  // 日本語
  // ソースを切り替えたらファイル選択をリセットする — ソース間のファイル一覧は無関係なため。
  // （これはエフェクトが必要: 読み取り時の補正ではなく、状態を書き換えるので。）
  useEffect(() => {
    setFileIndex(0);
    setViewMode('list');
  }, [safeSourceIndex]);

  const activeSource = sources[safeSourceIndex];
  const files = useMemo<UnifiedFile[]>(() => {
    if (!activeSource) return [];
    return activeSource.kind === 'current'
      ? currentToFiles(current.result, current.hunks)
      : turnToFiles(activeSource.entry.diff);
  }, [activeSource, current.result, current.hunks]);

  const safeFileIndex = Math.min(fileIndex, Math.max(0, files.length - 1));
  const selectedFile = files[safeFileIndex];

  // 【補足】ヘッダー右側に出す集計（ファイル数・追加行数・削除行数）。
  // Git 側とターン側でフィールド名が違う（filesCount と filesChanged）ので、ここで揃える。
  const stats = useMemo(() => {
    if (!activeSource) return { filesCount: 0, linesAdded: 0, linesRemoved: 0 };
    if (activeSource.kind === 'current') {
      const s = current.result?.stats;
      return {
        filesCount: s?.filesCount ?? 0,
        linesAdded: s?.linesAdded ?? 0,
        linesRemoved: s?.linesRemoved ?? 0,
      };
    }
    const s = activeSource.entry.diff.stats;
    return {
      filesCount: s.filesChanged,
      linesAdded: s.linesAdded,
      linesRemoved: s.linesRemoved,
    };
  }, [activeSource, current.result]);

  // Refs let the keypress handler stay referentially stable across renders
  // even though it reads varying state. Without this, every render would
  // recreate the callback, churn `subscribe`/`unsubscribe` inside
  // `useKeypress`, and add unnecessary work to every keystroke.
  //
  // 日本語
  // ref を使うと、キー処理関数は変化する状態を読みながらも描画間で参照が安定したままになる。
  // これが無いと、描画のたびにコールバックが作り直され、`useKeypress` 内で `subscribe`/`unsubscribe` が
  // 繰り返され、毎キー入力に無駄な処理が加わる。
  // 【補足】useCallback の依存配列を [] にして関数を 1 回だけ作り、最新値は毎描画で ref.current に書き込む、
  // という React でよく使う「最新値を ref に退避する」パターン。
  const viewModeRef = useRef(viewMode);
  const sourcesLenRef = useRef(sources.length);
  const filesLenRef = useRef(files.length);
  const selectedFileRef = useRef(selectedFile);
  const onCloseRef = useRef(onClose);
  const setKeyHintRef = useRef(setKeyHint);
  viewModeRef.current = viewMode;
  sourcesLenRef.current = sources.length;
  filesLenRef.current = files.length;
  selectedFileRef.current = selectedFile;
  onCloseRef.current = onClose;
  setKeyHintRef.current = setKeyHint;

  const handleKeypress = useCallback((key: { name?: string }) => {
    const name = key.name;
    // Ctrl+C is intentionally NOT handled here — the AppContainer-level
    // handler routes it through `closeAnyOpenDialog`, where this dialog
    // is registered. Handling it both places would double-fire and could
    // escalate to the exit prompt after the dialog already closed.
    //
    // 日本語
    // Ctrl+C は意図的にここでは扱わない — AppContainer レベルのハンドラーが、このダイアログを登録済みの
    // `closeAnyOpenDialog` 経由で処理する。両方で扱うと二重に発火し、ダイアログが閉じた後に
    // 終了確認プロンプトまでエスカレートしかねない。
    // 【補足】キー操作のまとめ: Esc = 詳細→一覧 / 一覧→閉じる、←/Backspace（詳細時）= 一覧へ戻る、
    // ←/→ = ソース切替、↑/↓（または k/j）= ファイル選択、Enter = 詳細表示。
    if (name === 'escape') {
      if (viewModeRef.current === 'detail') {
        setViewMode('list');
      } else {
        onCloseRef.current();
      }
      return;
    }
    if (viewModeRef.current === 'detail') {
      if (name === 'left' || name === 'backspace') {
        setViewMode('list');
      }
      return;
    }
    // Any navigation key clears a previously displayed Enter-rejection
    // hint so it doesn't outlive the user's next action.
    // ナビゲーションキーを押したら、以前に表示した Enter 拒否のヒントを消す。
    // ユーザーの次の操作より後まで残らないようにするため。
    setKeyHintRef.current(null);
    if (name === 'left') {
      setSourceIndex((i) => Math.max(0, i - 1));
      return;
    }
    if (name === 'right') {
      setSourceIndex((i) => Math.min(sourcesLenRef.current - 1, i + 1));
      return;
    }
    if (name === 'up' || name === 'k') {
      setFileIndex((i) => Math.max(0, i - 1));
      return;
    }
    if (name === 'down' || name === 'j') {
      setFileIndex((i) =>
        Math.min(Math.max(0, filesLenRef.current - 1), i + 1),
      );
      return;
    }
    if (name === 'return') {
      const sel = selectedFileRef.current;
      // Refuse Enter when the detail view would have nothing to show:
      // binary / oversized rows are presented with explicit notes in
      // the list, and rows with no hunks (untracked files, capped
      // entries) would otherwise land users on a dead-end screen.
      // Surface a transient hint so the keypress isn't silently
      // consumed — without it users could mistake the dialog for hung.
      //
      // 日本語
      // 詳細画面に表示するものが無いときは Enter を拒否する: バイナリ / 巨大なファイルの行は一覧で明示的な
      // 注記付きで表示しており、ハンクの無い行（未追跡ファイル、上限で打ち切られた項目）は、そのままだと
      // 行き止まりの画面に着いてしまう。キー入力が黙って消費されないよう一時的なヒントを表示する —
      // これが無いとダイアログが固まったと誤解されかねない。
      if (!sel) return;
      if (sel.isBinary) {
        setKeyHintRef.current(t('Binary file — no diff to view.'));
        return;
      }
      if (sel.oversized) {
        setKeyHintRef.current(
          t('Oversized file — diff omitted. Use `git diff` to inspect.'),
        );
        return;
      }
      if (!sel.hasHunks) {
        setKeyHintRef.current(t('No diff content available for this file.'));
        return;
      }
      setViewMode('detail');
      return;
    }
  }, []);

  useKeypress(handleKeypress, { isActive: true });

  const { columns, rows } = useTerminalSize();
  // Cap to the app's main content area (AppContainer caps it at 100). The old
  // 110 cap exceeded that container, so on wide terminals the dialog overflowed
  // and its right border/edge was clipped off-screen.
  //
  // 日本語
  // アプリのメインコンテンツ領域（AppContainer が最大 100 に制限）に合わせて幅を制限する。以前の上限 110 は
  // そのコンテナを超えていたため、広い端末ではダイアログがはみ出し、右側の枠線/端が画面外で切れていた。
  // 【補足】詳細表示の高さは端末の行数から周辺 UI 分（12 行）を引き、最低 8 行は確保する。
  const dialogWidth = Math.min(columns - 4, 100);
  const detailHeight = Math.max(8, rows - 12);

  const headerTitle =
    activeSource?.kind === 'turn'
      ? t('Turn {{n}}', { n: String(activeSource.entry.turnIndex) })
      : t('Working tree vs HEAD');
  const headerSubtitle =
    activeSource?.kind === 'turn' && activeSource.entry.promptPreview
      ? `“${activeSource.entry.promptPreview}”`
      : activeSource?.kind === 'current'
        ? t('(git diff HEAD)')
        : '';

  const loadingNow =
    (activeSource?.kind === 'current' && current.loading) ||
    (activeSource?.kind === 'turn' && turnsLoading);

  // For "Current", `stats.filesCount` may exceed `files.length` when
  // `fetchGitDiff` capped `perFileStats` at MAX_FILES (=50). For turn
  // sources, `getTurnDiff` reports `filesOmitted` when the turn touched
  // more files than `MAX_TURN_DIFF_FILES`. Surface either gap so capped
  // rows aren't indistinguishable from "everything fit".
  //
  // Semantic asymmetry: the Current count is exact (numstat is cheap so
  // every change is counted before capping), while the turn count is an
  // upper bound — some of the cap-dropped files may have been unchanged.
  // The footer copy reflects that with "up to N more" for turn sources.
  //
  // 日本語
  // "Current" では、`fetchGitDiff` が `perFileStats` を MAX_FILES（=50）件で打ち切った場合、
  // `stats.filesCount` が `files.length` を上回ることがある。ターンのソースでは、ターンが
  // `MAX_TURN_DIFF_FILES` より多くのファイルに触れた場合に `getTurnDiff` が `filesOmitted` を報告する。
  // どちらの欠落も表示し、打ち切られた一覧が「全部収まった」一覧と区別できるようにする。
  //
  // 意味上の非対称性: Current の件数は正確（numstat は安価なので、打ち切る前にすべての変更を数える）
  // だが、ターンの件数は上限値 — 打ち切りで落とされたファイルの一部は実際には変更されていなかった
  // かもしれない。フッターの文言は、ターンのソースでは "up to N more"（最大 N 件）としてそれを反映する。
  const hiddenFileCount =
    activeSource?.kind === 'current'
      ? Math.max(0, stats.filesCount - files.length)
      : activeSource?.kind === 'turn'
        ? activeSource.entry.diff.stats.filesOmitted
        : 0;
  const hiddenIsUpperBound = activeSource?.kind === 'turn';

  // 【補足】本体の描画は、読み込み中 → 空（メッセージ表示）→ 一覧 → 詳細 の順に三項演算子で分岐する。
  // 最下行は、Enter 拒否ヒントがあればそれを警告色で、無ければ現在モードの操作案内を表示する。
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.border.default}
      paddingX={1}
      width={dialogWidth}
    >
      <Box flexDirection="row" justifyContent="space-between">
        <Text bold color={theme.text.primary}>
          /diff · {headerTitle}
          {headerSubtitle ? (
            <Text color={theme.text.secondary}> {headerSubtitle}</Text>
          ) : null}
        </Text>
        <Text color={theme.text.secondary}>
          {stats.filesCount} {stats.filesCount === 1 ? t('file') : t('files')}
          {stats.linesAdded > 0 ? (
            <Text color={theme.status.success}> +{stats.linesAdded}</Text>
          ) : null}
          {stats.linesRemoved > 0 ? (
            <Text color={theme.status.error}> -{stats.linesRemoved}</Text>
          ) : null}
        </Text>
      </Box>

      <SourceSwitcher sources={sources} sourceIndex={safeSourceIndex} />

      <Box marginTop={1} flexDirection="column">
        {loadingNow ? (
          <Text color={theme.text.secondary}>{t('Loading diff…')}</Text>
        ) : !activeSource || files.length === 0 ? (
          <Text color={theme.text.secondary}>
            {emptyMessage(
              activeSource,
              current.result,
              fileCheckpointingEnabled,
            )}
          </Text>
        ) : viewMode === 'list' ? (
          <>
            <FileList
              files={files}
              selectedIndex={safeFileIndex}
              contentWidth={dialogWidth - 4}
            />
            {hiddenFileCount > 0 ? (
              <Text color={theme.text.secondary}>
                {' '}
                {hiddenIsUpperBound
                  ? t('…and up to {{n}} more (showing first {{shown}})', {
                      n: String(hiddenFileCount),
                      shown: String(files.length),
                    })
                  : t('…and {{n}} more (showing first {{shown}})', {
                      n: String(hiddenFileCount),
                      shown: String(files.length),
                    })}
              </Text>
            ) : null}
          </>
        ) : selectedFile ? (
          <FileDetail
            file={selectedFile}
            activeSource={activeSource}
            currentHunks={current.hunks}
            availableHeight={detailHeight}
            contentWidth={dialogWidth - 4}
          />
        ) : null}
      </Box>

      <Box marginTop={1}>
        <Text color={keyHint ? theme.status.warning : theme.text.secondary}>
          {keyHint && viewMode === 'list'
            ? keyHint
            : viewMode === 'list'
              ? sources.length > 1
                ? t('←/→ source · ↑/↓ file · Enter view · Esc close')
                : t('↑/↓ file · Enter view · Esc close')
              : t('← back · Esc close')}
        </Text>
      </Box>
    </Box>
  );
}

// 【補足】ソースのタブ列「◀ Current · T1 · T2 ▶」を描画する。ソースが 1 つ（Current のみ）なら表示しない。
// ◀/▶ はその方向にまだソースがあることを示す。
function SourceSwitcher({
  sources,
  sourceIndex,
}: {
  sources: Source[];
  sourceIndex: number;
}): React.JSX.Element | null {
  if (sources.length <= 1) return null;
  return (
    <Box marginTop={1} flexDirection="row">
      {sourceIndex > 0 ? (
        <Text color={theme.text.secondary}>◀ </Text>
      ) : (
        <Text> </Text>
      )}
      {sources.map((s, i) => {
        const selected = i === sourceIndex;
        return (
          <Text
            key={`${s.kind}:${i}`}
            bold={selected}
            color={selected ? theme.text.accent : theme.text.secondary}
          >
            {i > 0 ? ' · ' : ''}
            {s.label}
          </Text>
        );
      })}
      {sourceIndex < sources.length - 1 ? (
        <Text color={theme.text.secondary}> ▶</Text>
      ) : null}
    </Box>
  );
}

// 【補足】ファイル一覧。最大 MAX_VISIBLE_FILES 件の「窓」だけを描画し、窓の外の件数を ↑/↓ で示す。
function FileList({
  files,
  selectedIndex,
  contentWidth,
}: {
  files: UnifiedFile[];
  selectedIndex: number;
  contentWidth: number;
}): React.JSX.Element {
  const { startIndex, endIndex } = useVisibleWindow(
    files.length,
    selectedIndex,
    MAX_VISIBLE_FILES,
  );
  const visible = files.slice(startIndex, endIndex);
  const aboveCount = startIndex;
  const belowCount = files.length - endIndex;
  // Reserve room for the pointer (2), the tag column (≤16 chars), and the
  // stats column (≤16 chars). Anything past that gets head-truncated so
  // overflowing paths can't wrap and break the row layout.
  //
  // 日本語
  // ポインター（2）、タグ列（16 文字以下）、統計列（16 文字以下）の分を確保する。それを超える部分は
  // 先頭側を切り詰め、はみ出したパスが折り返して行のレイアウトを壊さないようにする。
  const TAG_AND_STATS_BUDGET = 32;
  const maxPathChars = Math.max(8, contentWidth - 2 - TAG_AND_STATS_BUDGET);
  return (
    <Box flexDirection="column">
      {aboveCount > 0 ? (
        <Text color={theme.text.secondary}>
          {' '}
          ↑ {aboveCount} {aboveCount === 1 ? t('more file') : t('more files')}
        </Text>
      ) : null}
      {visible.map((f, idx) => (
        <FileRow
          key={f.path}
          file={f}
          selected={startIndex + idx === selectedIndex}
          maxPathChars={maxPathChars}
        />
      ))}
      {belowCount > 0 ? (
        <Text color={theme.text.secondary}>
          {' '}
          ↓ {belowCount} {belowCount === 1 ? t('more file') : t('more files')}
        </Text>
      ) : null}
    </Box>
  );
}

// 【補足】一覧の 1 行: 「› パス (タグ) +追加 -削除」。選択中の行はアクセント色・太字にする。
function FileRow({
  file,
  selected,
  maxPathChars,
}: {
  file: UnifiedFile;
  selected: boolean;
  maxPathChars: number;
}): React.JSX.Element {
  const pointer = selected ? '› ' : '  ';
  // Tag priority: mutually exclusive states first (a file can't be both
  // deleted and untracked), then capability flags. `isBinary` is omitted
  // here because the stats column already renders an italic "binary"
  // marker — duplicating it as a tag would just clutter the row.
  //
  // 日本語
  // タグの優先順位: まず互いに排他的な状態（削除済みかつ未追跡、ということはあり得ない）、次に性質フラグ。
  // `isBinary` はここでは扱わない。統計列がすでにイタリックの "binary" を表示するので、
  // タグとして重複させても行がごちゃつくだけだから。
  const tag = file.isDeleted
    ? t(' (deleted)')
    : file.isUntracked
      ? t(' (untracked)')
      : file.oversized
        ? t(' (oversized — diff omitted)')
        : file.isNewFile
          ? t(' (new)')
          : file.truncated
            ? t(' (truncated)')
            : '';
  // Head-truncate so the basename (the part users actually read) is kept.
  // Use the sanitized displayPath — `file.path` may carry raw control bytes.
  // For a rename, show "old → new" only when there's room for both sides
  // (≥19 cols, so each side gets ≥8 without overflowing); otherwise fall back
  // to the new path alone so a narrow terminal doesn't break the row layout.
  //
  // 日本語
  // 先頭側を切り詰め、ユーザーが実際に読む部分であるファイル名（basename）を残す。
  // 無害化済みの displayPath を使う — `file.path` には生の制御バイトが含まれ得る。
  // リネームの場合、両側を表示する余地がある（19 桁以上で、はみ出さずに各側に 8 桁以上割り当てられる）ときだけ
  // "旧 → 新" を表示する。そうでなければ新しいパスだけにフォールバックし、狭い端末でも行のレイアウトを壊さない。
  // 【補足】(maxPathChars - 3) / 2 の 3 は " → " の 3 桁分。
  const renameFits = !!file.oldDisplayPath && maxPathChars >= 19;
  const pathBudget = renameFits
    ? Math.floor((maxPathChars - 3) / 2)
    : maxPathChars;
  const path = truncatePathStart(file.displayPath, pathBudget);
  return (
    <Box flexDirection="row">
      <Text
        color={selected ? theme.text.accent : theme.text.primary}
        bold={selected}
      >
        {pointer}
      </Text>
      {renameFits ? (
        <Text color={theme.text.secondary}>
          {truncatePathStart(file.oldDisplayPath!, pathBudget)} →{' '}
        </Text>
      ) : null}
      <Text
        color={selected ? theme.text.accent : theme.text.primary}
        bold={selected}
      >
        {path}
      </Text>
      <Text color={theme.text.secondary}>{tag} </Text>
      {file.isBinary ? (
        <Text color={theme.text.secondary} italic>
          {t('binary')}
        </Text>
      ) : (
        <>
          {file.added > 0 ? (
            <Text color={theme.status.success}>+{file.added}</Text>
          ) : null}
          {file.added > 0 && file.removed > 0 ? <Text> </Text> : null}
          {file.removed > 0 ? (
            <Text color={theme.status.error}>-{file.removed}</Text>
          ) : null}
        </>
      )}
    </Box>
  );
}

// 【補足】詳細画面: 選択ファイルのハンクを unified diff 形式のテキストに組み立て直し、
// 既存の DiffRenderer（ツール結果の差分表示と同じ部品）に渡して色付き表示する。
// Current は useDiffData の hunks（Map）から、ターンは TurnDiff.files から該当ファイルを探す。
function FileDetail({
  file,
  activeSource,
  currentHunks,
  availableHeight,
  contentWidth,
}: {
  file: UnifiedFile;
  activeSource: Source;
  currentHunks: Map<string, Hunk[]>;
  availableHeight: number;
  contentWidth: number;
}): React.JSX.Element {
  const diffText = useMemo(() => {
    if (file.isBinary) return '';
    if (activeSource.kind === 'current') {
      const hunks = currentHunks.get(file.path);
      if (!hunks || hunks.length === 0) return '';
      return hunksToUnifiedDiff(file.path, hunks);
    }
    const entry = activeSource.entry.diff.files.find(
      (f) => f.filePath === file.path,
    );
    if (!entry) return '';
    return hunksToUnifiedDiff(file.path, entry.hunks);
  }, [file, activeSource, currentHunks]);

  if (file.isBinary) {
    return (
      <Text color={theme.text.secondary}>{t('Binary file — no diff.')}</Text>
    );
  }
  if (file.oversized) {
    return (
      <Text color={theme.text.secondary}>
        {t('Oversized file — diff omitted. Use `git diff` to inspect.')}
      </Text>
    );
  }
  if (!diffText) {
    return (
      <Text color={theme.text.secondary}>
        {t('No hunks available for {{path}}.', { path: file.displayPath })}
      </Text>
    );
  }

  return (
    <Box flexDirection="column">
      <Text bold color={theme.text.primary}>
        {truncatePathStart(file.displayPath, contentWidth)}
      </Text>
      <Box marginTop={1}>
        <DiffRenderer
          diffContent={diffText}
          filename={file.displayPath}
          availableTerminalHeight={availableHeight}
          contentWidth={contentWidth}
        />
      </Box>
    </Box>
  );
}

/**
 * Truncate from the **start** so the basename — the most identifying part
 * of a path — survives. Mirrors claude-code's `truncateStartToWidth` and
 * keeps long absolute paths from wrapping and shattering the row layout.
 *
 * 日本語
 * パスを **先頭側** から切り詰め、パスの中で最も識別しやすい部分であるファイル名（basename）を残す。
 * claude-code の `truncateStartToWidth` にならったもので、長い絶対パスが折り返して行のレイアウトを
 * 崩すのを防ぐ。例: ('src/ui/components/DiffDialog.tsx', 12) → '…Dialog.tsx'
 * 【補足】文字数（length）基準なので、全角文字の表示幅（2 桁）は考慮していない。
 */
function truncatePathStart(path: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (path.length <= maxChars) return path;
  if (maxChars <= 1) return path.slice(-maxChars);
  return '…' + path.slice(-(maxChars - 1));
}

// 【補足】total 件中、選択位置 selectedIndex がなるべく中央に来る windowSize 件の範囲 [start, end) を返す。
// 末尾に達したら窓を後ろ詰めにする。名前は use〜 だが内部で React のフックは使っておらず、ただの純粋関数。
function useVisibleWindow(
  total: number,
  selectedIndex: number,
  windowSize: number,
): { startIndex: number; endIndex: number } {
  if (total <= windowSize) return { startIndex: 0, endIndex: total };
  let start = Math.max(0, selectedIndex - Math.floor(windowSize / 2));
  let end = start + windowSize;
  if (end > total) {
    end = total;
    start = Math.max(0, end - windowSize);
  }
  return { startIndex: start, endIndex: end };
}

// 【補足】Git 差分（GitDiffResult）→ UnifiedFile[] への変換。パス順にソートする。
function currentToFiles(
  result: GitDiffResult | null,
  hunks: Map<string, Hunk[]>,
): UnifiedFile[] {
  if (!result) return [];
  // `result.perFileStats` is already bounded by `fetchGitDiff` (MAX_FILES=50)
  // and the whole map is empty when the diff exceeds MAX_FILES_FOR_DETAILS
  // upstream, so no additional cap is necessary here.
  // `result.perFileStats` は `fetchGitDiff` で既に上限（MAX_FILES=50）が掛かっており、差分が上流で
  // MAX_FILES_FOR_DETAILS を超えるとマップ全体が空になるので、ここで追加の上限は不要。
  const out: UnifiedFile[] = [];
  for (const [path, s] of result.perFileStats) {
    out.push(perFileToUnified(path, s, hunks));
  }
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

function perFileToUnified(
  path: string,
  s: PerFileStats,
  hunks: Map<string, Hunk[]>,
): UnifiedFile {
  const fileHunks = hunks.get(path);
  // `s.truncated` from `parseGitNumstat` already means "untracked file
  // exceeded the line-counting read cap". The earlier `total >
  // MAX_LINES_PER_FILE` OR was conflating it with `parseGitDiff`'s
  // hunk-line cap (which is a separate, on-the-hunk-side cap that
  // doesn't lose the stats). A 500-line tracked file with accurate
  // numstat counts should NOT be flagged as truncated.
  //
  // 日本語
  // `parseGitNumstat` からの `s.truncated` は既に「未追跡ファイルが行数カウントの読み込み上限を超えた」という意味。
  // 以前の `total > MAX_LINES_PER_FILE` との OR は、これを `parseGitDiff` のハンク行数上限（ハンク側の別の上限で、
  // 統計は失われない）と混同していた。numstat の件数が正確な 500 行の追跡ファイルを truncated 扱いしてはならない。
  // 【補足】未追跡ファイルは全行が「追加」なので removed は 0 に固定する。
  return {
    path,
    displayPath: sanitizeFilenameForDisplay(path),
    // Carry the pre-rename path so the interactive viewer can show `old → new`
    // for renames (keyed/addressed by the new path).
    // リネーム前のパスも持たせ、対話ビューアーでリネームを `旧 → 新` と表示できるようにする
    // （キー・参照は新しいパスで行う）。
    oldDisplayPath: s.oldPath
      ? sanitizeFilenameForDisplay(s.oldPath)
      : undefined,
    added: s.added ?? 0,
    removed: s.isUntracked ? 0 : (s.removed ?? 0),
    isBinary: !!s.isBinary,
    isUntracked: !!s.isUntracked,
    isDeleted: !!s.isDeleted,
    // `isNewFile` means "added in this turn" (snapshot before-state empty,
    // after-state populated). Git's `untracked` is a different concept
    // (never in HEAD/index) and is tagged separately — conflating them
    // would mislead users about what `/rewind` can recover, since
    // untracked files are not under file-history protection.
    //
    // 日本語
    // `isNewFile` は「このターンで追加された」（スナップショットの変更前が空で、変更後がある）という意味。
    // Git の `untracked`（HEAD にもインデックスにも無い）は別概念で、別のタグで示す — 両者を混同すると、
    // `/rewind` で何を復元できるかについてユーザーを誤解させる。未追跡ファイルはファイル履歴の保護対象外なので。
    // 【補足】そのため Git 側（Current）では常に false。
    isNewFile: false,
    truncated: !!s.truncated,
    oversized: false,
    // `git diff HEAD` skips untracked files entirely and capped/skipped
    // entries can lack hunks even when present in perFileStats — gate
    // Enter on the actual presence of hunks rather than the row's
    // existence.
    //
    // 日本語
    // `git diff HEAD` は未追跡ファイルを完全に飛ばし、上限超過/スキップされた項目は perFileStats にあっても
    // ハンクを持たないことがある — 行の存在ではなく、ハンクが実際にあるかどうかで Enter を許可する。
    hasHunks: !!fileHunks && fileHunks.length > 0,
  };
}

// 【補足】ターン差分（TurnDiff, core の FileHistoryService 由来）→ UnifiedFile[] への変換。
// ターン側には「未追跡」「truncated」の概念がないので false 固定。
function turnToFiles(diff: TurnDiff): UnifiedFile[] {
  return diff.files.map(turnFileToUnified);
}

function turnFileToUnified(f: TurnFileDiff): UnifiedFile {
  return {
    path: f.filePath,
    displayPath: sanitizeFilenameForDisplay(f.filePath),
    added: f.linesAdded,
    removed: f.linesRemoved,
    // Binary detection lives in core (`looksBinary` NUL-byte sniff): the
    // snapshot is text content, so the renderer would otherwise feed
    // garbage to DiffRenderer for a turn that edited an image.
    //
    // 日本語
    // バイナリ判定は core 側にある（`looksBinary` による NUL バイトの嗅ぎ分け）: スナップショットはテキストとして
    // 扱われるので、これが無いと画像を編集したターンで DiffRenderer にゴミを流し込んでしまう。
    isBinary: f.isBinary,
    isUntracked: false,
    isDeleted: f.isDeleted,
    isNewFile: f.isNewFile,
    truncated: false,
    oversized: f.oversized,
    hasHunks: f.hunks.length > 0,
  };
}

// 【補足】ハンク配列から unified diff テキストを組み立てる。出力例:
//   --- a/src/foo.ts
//   +++ b/src/foo.ts
//   @@ -10,3 +10,4 @@
//    変更なしの行
//   -削除行
//   +追加行
function hunksToUnifiedDiff(
  filePath: string,
  hunks: Array<{
    oldStart: number;
    oldLines: number;
    newStart: number;
    newLines: number;
    lines: string[];
  }>,
): string {
  // A header-only string isn't a valid unified diff and would confuse
  // DiffRenderer (which expects at least one `@@` block past `---/+++`).
  // The FileDetail empty-text check then catches this as "no hunks".
  // ヘッダーだけの文字列は正しい unified diff ではなく、DiffRenderer（`---/+++` の後に少なくとも 1 つの
  // `@@` ブロックを期待する）を混乱させる。空文字を返せば、FileDetail の空テキスト判定が「ハンクなし」として扱う。
  if (hunks.length === 0) return '';
  // DiffRenderer expects unified-diff text starting with the file header so
  // its `--- /+++` skip works. We hand it a minimal envelope plus the hunk
  // headers and lines verbatim. Sanitize the embedded path to defang any
  // control bytes git could have round-tripped (DiffRenderer drops the
  // `---` line and only skips `+++` past unknown content, but sanitizing
  // both keeps oddities from sneaking into log captures).
  //
  // 日本語
  // DiffRenderer は、`--- /+++` を読み飛ばす処理が働くよう、ファイルヘッダーから始まる unified diff テキストを期待する。
  // 最小限の外枠に、ハンクのヘッダーと行をそのまま加えて渡す。埋め込むパスは無害化し、git が往復させ得る
  // 制御バイトを無力化する（DiffRenderer は `---` 行を捨て、`+++` は未知の内容の後でだけ読み飛ばすが、
  // 両方を無害化しておけば、ログの取り込みなどに変な文字が紛れ込まない）。
  const safePath = sanitizeFilenameForDisplay(filePath);
  const lines: string[] = [`--- a/${safePath}`, `+++ b/${safePath}`];
  for (const h of hunks) {
    lines.push(
      `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`,
    );
    for (const l of h.lines) lines.push(l);
  }
  return lines.join('\n');
}

// 【補足】表示できるファイルが無いときの説明文を、状況（チェックポイント無効 / git 管理外 /
// 差分が大きすぎて一覧不可 / クリーン / ターンで変更なし）ごとに返す。
function emptyMessage(
  activeSource: Source | undefined,
  currentResult: GitDiffResult | null,
  fileCheckpointingEnabled: boolean,
): string {
  if (!activeSource) {
    return fileCheckpointingEnabled
      ? t('No diff data yet.')
      : t(
          'Per-turn diffs are unavailable because file checkpointing is disabled.',
        );
  }
  if (activeSource.kind === 'current') {
    if (!currentResult) {
      return t(
        'No diff available. Either this is not a git repository, HEAD is missing, or a merge/rebase/cherry-pick/revert is in progress.',
      );
    }
    // `fetchGitDiff` returns `filesCount > 0` with an empty `perFileStats`
    // map when the diff exceeds MAX_FILES_FOR_DETAILS — calling that case
    // "clean" would silently hide a large dirty tree. Surface it explicitly.
    // 差分が MAX_FILES_FOR_DETAILS を超えると、`fetchGitDiff` は `filesCount > 0` かつ空の `perFileStats` を返す
    // — これを「クリーン」と呼ぶと大量の変更がある作業ツリーを黙って隠してしまう。明示的に表示する。
    if (currentResult.stats.filesCount > 0) {
      return t(
        '{{count}} files changed but the diff is too large to list per-file (+{{added}} / -{{removed}}). Use `git diff` for details.',
        {
          count: String(currentResult.stats.filesCount),
          added: String(currentResult.stats.linesAdded),
          removed: String(currentResult.stats.linesRemoved),
        },
      );
    }
    return t('Working tree is clean.');
  }
  return t('No file changes were captured in this turn.');
}
