/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type React from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import { InputField } from './InputField.js';
import { useSearchBuffer } from '../../hooks/useSearchBuffer.js';
import { useCompletion } from '../../hooks/useCompletion.js';
import { useConfig } from '../../contexts/ConfigContext.js';
import { useUIState } from '../../contexts/UIStateContext.js';
import { theme } from '../../semantic-colors.js';
import { resolvePath } from '../../../utils/resolvePath.js';
import { getDirectoryCompletions } from '../../../utils/directoryCompletions.js';
import { formatScopeTag } from '../../utils/scopeTag.js';
import { SuggestionsDisplay, type Suggestion } from '../SuggestionsDisplay.js';
import { useKeypress, type Key } from '../../hooks/useKeypress.js';

// 【補足】このファイルの役割: ディレクトリパスを Tab 補完付きで入力させる汎用入力欄。
// 主な利用元は ../permissions/AddWorkspaceDirectory.tsx（/permissions でワークスペースに
// 追加の作業ディレクトリを信頼登録する画面）。入力されたパスは存在確認・ディレクトリ確認をしたうえで、
// シンボリックリンクを解決した実パス（realpath）として onSubmit に渡される。
// 信頼登録されたディレクトリはエージェントのファイル操作ツールがアクセスできる範囲に入るため、
// 実在しないパスや誤ったパスを登録させないための検証がここで行われる。

// 【補足】useSearchBuffer に渡す「何もしない」コールバック。毎描画で新しい関数を作らないようモジュール定数にしている。
const NOOP = () => {};

// 【補足】候補一覧に出す最大件数。巨大なディレクトリで描画が重くならないよう上限を設ける。
const MAX_DIRECTORY_SUGGESTIONS = 50;

// ── Types ────────────────────────────────────────────────────────────────────
// ── 型 ────────────────────────────────────────────────────────────────────

interface DirectoryPathInputProps {
  /** Resolved real path is reported on success. */
  // 成功時は解決後の実パスを通知する。
  onSubmit: (resolvedPath: string) => void;
  /** Esc / Ctrl+C closes the input. */
  // Esc または Ctrl+C で入力欄を閉じる。
  onCancel: () => void;
  /** Optional bold title rendered above the input. */
  // 任意の見出し。
  // 入力欄の上に太字で表示する。
  title?: string;
  /** Optional descriptive subtitle. */
  // 任意の説明用の副見出し。
  description?: React.ReactNode;
  /** Optional input placeholder. */
  // 任意の入力プレースホルダー。
  placeholder?: string;
}

// ── Component ────────────────────────────────────────────────────────────────
// ── コンポーネント ────────────────────────────────────────────────────────────────

/**
 * Generic directory path input with directory completion.
 *
 * Driven by the same useCompletion state machine that the main prompt uses,
 * so navigation, scrolling and "highlight commits on Enter" behaviours stay
 * in lock-step with the rest of the CLI:
 *
 *   - Empty buffer  → no candidate list (avoids accidental selection).
 *   - Each keystroke recomputes candidates via getDirectoryCompletions.
 *   - ↓/↑           → navigate the highlight.
 *   - Tab           → apply the highlighted candidate, append a trailing
 *                     path separator so the user can drill further.
 *   - Enter         → if a candidate is highlighted, submit that candidate;
 *                     otherwise validate the literal buffer text. Either
 *                     way the resolved real path is reported via onSubmit.
 *   - Esc / Ctrl+C  → onCancel.
 */
// ディレクトリ名の補完に対応した汎用のパス入力欄。
// メインプロンプトと同じ useCompletion の状態管理を使い、移動、スクロール、Enter での確定を CLI の他の入力欄とそろえる。
// 空の入力には誤選択を避けるため候補を出さず、キー入力ごとに getDirectoryCompletions で候補を計算する。
// 上下矢印で移動し、Tab で選択中の候補と末尾のパス区切りを適用して下層へ進める。
// Enter は強調中の候補があればそれを、なければ入力内容を検証し、解決した実パスを onSubmit に渡す。
// Esc または Ctrl+C は onCancel を呼ぶ。
export function DirectoryPathInput({
  onSubmit,
  onCancel,
  title,
  description,
  placeholder = 'Enter directory path…',
}: DirectoryPathInputProps): React.JSX.Element {
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Drive the input from the underlying TextBuffer directly. useTextBuffer
  // owns its own reducer, so the parent re-renders on every edit; reading
  // buffer.text inline keeps suggestions in lock-step with each keystroke.
  // 基となる TextBuffer から直接入力を読み取る。
  // useTextBuffer が独自のリデューサーを持つため、編集ごとに親が再描画される。
  // buffer.text をその場で読めば、キー入力と候補表示が同期する。
  const buffer = useSearchBuffer({ initialText: '', onChange: NOOP });
  const text = buffer.text;

  // Snapshot of the workspace context's additional working directories.
  // Used so we can render the same coloured scope tag the Trust tab shows
  // (e.g. [session] yellow, [project (local)] blue) next to candidates that
  // are already trusted.
  // ワークスペースのコンテキストにある追加の作業ディレクトリのスナップショット。
  // 信頼済みの候補に、信頼タブと同じ色分けの範囲ラベルを付けるために使う。
  // たとえば session は黄、project (local) は青。
  const config = useConfig();
  // The module keeps a flat list with no source attribution, so a suggestion can
  // be marked as already trusted but not as to *where* the trust came from. See #67.
  // このモジュールは出典を持たない平坦な一覧を保つため、候補が信頼済みであるとは表示できても、どこで信頼されたかは表示できない。
  // issue 67 参照。
  const trustedDirs = useMemo(
    () => new Set(config.permission?.getAdditionalDirectories() ?? []),
    [config],
  );
  // 【補足】useMemo の依存配列が [] なので、cwd はマウント時に一度だけ取得される。
  const cwd = useMemo(() => process.cwd(), []);

  // 【補足】候補一覧の状態（候補配列・選択中インデックス・スクロール位置）と上下移動の操作は
  // メインプロンプトと共通の useCompletion フックに任せる。
  const {
    suggestions,
    activeSuggestionIndex,
    visibleStartIndex,
    setSuggestions,
    setActiveSuggestionIndex,
    setVisibleStartIndex,
    navigateUp,
    navigateDown,
  } = useCompletion();

  // Recompute candidates per keystroke. Empty input clears the list so an
  // accidental Enter never picks the cwd's first sub-directory by surprise.
  // キー入力ごとに候補を求め直す。
  // 入力が空のときは一覧も消し、誤って Enter を押しても現在の作業ディレクトリの最初の子を選んでしまわないようにする。
  useEffect(() => {
    if (text.trim().length === 0) {
      setSuggestions([]);
      return;
    }
    const candidates = getDirectoryCompletions(text).slice(
      0,
      MAX_DIRECTORY_SUGGESTIONS,
    );
    // 【補足】候補が相対パスのこともあるので cwd 基準で絶対パスにしてから信頼済み集合と照合する
    // （集合側に相対のまま入っている可能性も考えて p 自体でも照合）。
    const next: Suggestion[] = candidates.map((p) => {
      const abs = path.isAbsolute(p) ? p : path.resolve(cwd, p);
      const trusted = trustedDirs.has(abs) || trustedDirs.has(p);
      const tag = trusted ? formatScopeTag(undefined) : null;
      return {
        label: p,
        value: p,
        // SuggestionsDisplay renders `description` as a right-aligned hint;
        // mark already-trusted entries with the same coloured scope tag
        // used in the Trust tab listing so both surfaces speak the same
        // visual language.
        // SuggestionsDisplay は description を右寄せの案内として描く。
        // 信頼済みの項目には信頼タブの一覧と同じ色付きの範囲ラベルを付け、どちらでも同じ意味に見えるようにする。
        description: tag ? `[${tag.label}]` : undefined,
        descriptionColor: tag?.color,
      };
    });
    setSuggestions(next);
  }, [text, setSuggestions, trustedDirs, cwd]);

  // When the candidate list shape changes, snap the highlight to the first
  // entry (or -1 when empty) and rewind the visible window to the top.
  // 候補一覧の構成が変わったら先頭を強調する。
  // 空なら -1 にし、表示範囲も先頭へ戻す。
  useEffect(() => {
    setActiveSuggestionIndex(suggestions.length > 0 ? 0 : -1);
    setVisibleStartIndex(0);
  }, [suggestions, setActiveSuggestionIndex, setVisibleStartIndex]);

  // 【補足】パスを検証して確定する。手順:
  // 1. 前後の空白を除き、空なら何もしない。
  // 2. resolvePath() で `~` などを展開し、path.resolve() で絶対パス化する。
  // 3. 存在しない / ディレクトリでない場合は画面下にエラーを表示して確定しない。
  // 4. OK なら realpathSync() でシンボリックリンクを解決した実パスを onSubmit に渡す。
  // fs の同期 API（existsSync 等）を使っているのは、Enter 1 回の処理で軽量なため。
  // useCallback は依存が変わらない限り同じ関数インスタンスを返し、不要な再描画や再登録を防ぐ。
  const validateAndSubmit = useCallback(
    (rawCandidate: string) => {
      const candidate = rawCandidate.trim();
      if (!candidate) return;
      try {
        const absolutePath = path.resolve(resolvePath(candidate));
        if (!fs.existsSync(absolutePath)) {
          setErrorMsg(`Directory does not exist: ${absolutePath}`);
          return;
        }
        const stats = fs.statSync(absolutePath);
        if (!stats.isDirectory()) {
          setErrorMsg(`Path is not a directory: ${absolutePath}`);
          return;
        }
        setErrorMsg(null);
        onSubmit(fs.realpathSync(absolutePath));
      } catch (err) {
        setErrorMsg((err as Error).message);
      }
    },
    [onSubmit],
  );

  const handleSubmit = useCallback(
    (value: string) => {
      // Pressing Enter on a highlighted suggestion always selects that
      // candidate, regardless of the buffer text. The visible highlight
      // is the user's current intent.
      // 候補にフォーカスした状態では、バッファーのテキストにかかわらず Enter はその候補を選ぶ。
      // 目に見えるフォーカスを現在のユーザーの意図として扱う。
      if (activeSuggestionIndex >= 0) {
        const active = suggestions[activeSuggestionIndex];
        if (active) {
          validateAndSubmit(active.value);
          return;
        }
      }
      validateAndSubmit(value);
    },
    [activeSuggestionIndex, suggestions, validateAndSubmit],
  );

  // 【補足】候補一覧があるときだけ ↓/↑/Tab を横取りする。true を返すとそのキーは消費済みとなり、
  // InputField（テキスト編集）側には渡らない。候補が無ければ false で通常の入力処理に任せる。
  const handleKey = useCallback(
    (key: Key) => {
      if (suggestions.length === 0) return false;
      if (key.name === 'down') {
        navigateDown();
        return true;
      }
      if (key.name === 'up') {
        navigateUp();
        return true;
      }
      if (key.name === 'tab' && activeSuggestionIndex >= 0) {
        const picked = suggestions[activeSuggestionIndex];
        if (picked) {
          // Append the path separator so subsequent keystrokes drill
          // further into the chosen directory without a manual `/`.
          // 手動で / を加えず次のキー入力で選択したディレクトリのさらに下を探せるよう、末尾にパス区切りを補う。
          buffer.setText(picked.value + path.sep, 'end');
        }
        return true;
      }
      return false;
    },
    [suggestions, activeSuggestionIndex, navigateUp, navigateDown, buffer],
  );

  useKeypress(handleKey, { isActive: true });

  const { mainAreaWidth } = useUIState();
  // 【補足】候補表示の幅は画面幅から枠線と余白分（4 桁）を引いた値。狭すぎる端末でも最低 20 桁は確保する。
  const suggestionsWidth = Math.max(20, (mainAreaWidth ?? 80) - 4);

  // 【補足】描画構成: 角丸枠の中に、見出し → 説明 → 入力欄 → 候補一覧（あれば）→ エラー（あれば）→ 操作ヒント。
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.ui.active}
      paddingLeft={1}
      paddingRight={1}
    >
      {title && (
        <Box flexDirection="column" marginBottom={1}>
          <Text bold color={theme.ui.active}>
            {title}
          </Text>
        </Box>
      )}

      {description && <Box flexDirection="column">{description}</Box>}

      <Box flexDirection="column" marginTop={1}>
        <InputField
          buffer={buffer}
          placeholder={placeholder}
          onSubmit={handleSubmit}
          onCancel={onCancel}
        />
      </Box>

      {suggestions.length > 0 && (
        <Box marginTop={1}>
          <SuggestionsDisplay
            suggestions={suggestions}
            activeIndex={activeSuggestionIndex}
            isLoading={false}
            width={suggestionsWidth}
            scrollOffset={visibleStartIndex}
            userInput={text}
            mode="reverse"
            showSeparator={false}
          />
        </Box>
      )}

      {errorMsg && (
        <Box marginTop={1}>
          <Text color={theme.status.error}>{errorMsg}</Text>
        </Box>
      )}

      <Box marginTop={1}>
        <Text dimColor>↓↑ browse · Tab apply · Enter submit · Esc cancel</Text>
      </Box>
    </Box>
  );
}
