/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /permissions 画面の「信頼（Trust）」タブ。エージェントが作業してよい
// 追加ディレクトリ（ワークスペースのルート以外に信頼したディレクトリ）を一覧表示し、追加・削除する。
// 呼び出し元: PermissionRuleList.tsx。子画面として AddWorkspaceDirectory.tsx（追加）と
// RemoveWorkspaceDirectory.tsx（削除確認）を同じ枠内に切り替えて表示する。
// 変更は 2 か所に反映する: (a) settings.local.json（保存を選んだ場合）、(b) 実行中の権限モジュール（applyUpdates）。
import type React from 'react';
import { useCallback, useMemo, useRef, useState } from 'react';
import { Box, Text } from 'ink';
import * as process from 'node:process';
import type { PermissionUpdate } from '@qwen-code/core';
import { theme } from '../../semantic-colors.js';

/**
 * Where a trusted directory came from.
 *
 * Derived from the settings file rather than carried on the directory itself: the
 * module keeps one flat list with no source attribution, and reading the truth out
 * of settings is more reliable than a label remembered from when it was added.
 * A directory that is not in local settings is session-scoped in effect — it goes
 * away on the next launch unless `--add-dir` names it again.
 */
// 信頼済みディレクトリの登録元は設定ファイルから判断する。
// モジュールは出所のない単一の一覧を持つため、追加時に覚えたラベルより保存済みの設定を調べる方が確実。
// ローカル設定にないディレクトリは、このセッションでだけ有効になり、次回の起動で --add-dir に再指定しなければ消える。
type DirSource = 'localSettings' | 'session';

interface DirEntry {
  path: string;
  source: DirSource;
}
import { useSettingsStore, useSettings } from '../../contexts/SettingsContext.js';
import { useConfig } from '../../contexts/ConfigContext.js';
import { SettingScope } from '../../../config/settings.js';
import {
  RadioButtonSelect,
  type RadioSelectItem,
} from '../shared/RadioButtonSelect.js';
import type { RenderItemContext } from '../shared/BaseSelectionList.js';
import { useRegisterFallbackHandler } from '../../contexts/ActionHandlerRegistry.js';
import { RemoveWorkspaceDirectory } from './RemoveWorkspaceDirectory.js';
import { AddWorkspaceDirectory } from './AddWorkspaceDirectory.js';
import type { AddDirTrustChoice } from '../../commands/AddDirTrustSelector.js';
import { formatScopeTag } from '../../utils/scopeTag.js';

// Sentinel value used as the "Add directory…" entry's item key/value.
// 「Add directory…」の操作項目を識別するキーおよび値。
const ADD_DIRECTORY_KEY = '__add-workspace-directory__';

// 【補足】ここからは補助関数をまとめた区画。
// ── Helpers ──────────────────────────────────────────────────────────────────
// ── 補助関数 ──────────────────────────────────────────────────────────────────

/**
 * Maps a directory's source to a human-readable scope label.
 * Delegates to the shared formatScopeTag helper.
 */
// ディレクトリの登録元を、範囲を表す読みやすいラベルに変換する。
// 共通の formatScopeTag を使う。
function formatSourceTag(source: DirSource | undefined) {
  return formatScopeTag(source);
}

/** The paths local settings has written down. */
// ローカル設定に保存されたパス。
function persistedDirectories(
  localPermissions: Record<string, unknown> | undefined,
): string[] {
  return (localPermissions?.['additionalDirectories'] as string[]) ?? [];
}

// ── Types ────────────────────────────────────────────────────────────────────
// ── 型 ────────────────────────────────────────────────────────────────────

interface TrustTabProps {
  /** The directories trusted beyond the workspace root, as the module holds them. */
  // モジュールが保持する、ワークスペースのルート以外で信頼済みのディレクトリ。
  trustedDirectories: string[];
  /** Applies directory changes to the live module and re-renders the dialog. */
  // ディレクトリの変更を実行中の権限モジュールに反映し、画面を描き直す。
  applyUpdates: (...updates: PermissionUpdate[]) => void;
  /** Close callback (currently unused but kept for parity with other tabs). */
  // 画面を閉じるコールバック。
  // 現在は使わないが、他のタブとの共通性を保つために残す。
  onClose: () => void;
}

// ── Component ────────────────────────────────────────────────────────────────
// ── コンポーネント ────────────────────────────────────────────────────────────────

/**
 * Trust tab content for the /permissions dialog.
 *
 * The data source is the runtime `additionalWorkingDirectories` map on the
 * permission context, so both session-only and persisted directories are
 * visible in a single unified list — keeping the UI in sync with what the
 * permission pipeline actually sees. Users can add new directories from the
 * top-of-list "Add directory…" entry (path input + trust choice flow) and
 * remove existing ones with x (gated by the confirmation sub-screen).
 *
 * Keyboard:
 *   ↑/↓   navigate
 *   Enter "Add directory…" → AddWorkspaceDirectory flow
 *   x     request removal of the highlighted directory; the actual delete
 *         is gated by the RemoveWorkspaceDirectory confirmation sub-screen.
 */
// /permissions の信頼タブ。
// 権限コンテキストの additionalWorkingDirectories から取得し、セッション限定の項目と保存済みの項目を1つの一覧にまとめるため、実際の権限判定に使う内容と画面が一致する。
// 上下キーで移動し、先頭の「Add directory…」で Enter を押すと、パスと信頼範囲の入力に進む。
// 選択したディレクトリで x を押すと削除を申し込み、RemoveWorkspaceDirectory で確認して初めて削除する。
export function TrustTab({
  trustedDirectories,
  applyUpdates,
  onClose: _onClose,
}: TrustTabProps): React.JSX.Element {
  const { settings } = useSettingsStore();
  const rawSettings = useSettings();
  const config = useConfig();
  const cwd = process.cwd();

  // Source of truth: the in-memory permission context. Includes both
  // session-only directories (added via /add-dir → 'memory' choice) and
  // persisted directories loaded from settings files.
  // メモリ上の権限コンテキストが信頼済みディレクトリの情報源。
  // /add-dir でこのセッションだけの登録を選んだものと、設定から読み込んだ保存済みのものを両方含む。
  const directories: DirEntry[] = useMemo(() => {
    const persisted = new Set(
      persistedDirectories(
        settings.local.settings.permissions as Record<string, unknown> | undefined,
      ),
    );
    return trustedDirectories.map((path) => ({
      path,
      source: persisted.has(path) ? 'localSettings' : 'session',
    }));
  }, [trustedDirectories, settings]);

  const items: Array<RadioSelectItem<string>> = [
    {
      key: ADD_DIRECTORY_KEY,
      value: ADD_DIRECTORY_KEY,
      label: 'Add directory…',
    },
    ...directories.map((dir) => ({
      key: dir.path,
      value: dir.path,
      label: dir.path,
    })),
  ];

  // Build a quick lookup so renderItem can show the originating source
  // without re-iterating the directories array on every render frame.
  // ディレクトリから登録元を引く表を先に作り、renderItem が描画のたびにディレクトリの配列全体をたどらずに済むようにする。
  const sourceByPath = useMemo(() => {
    const map = new Map<string, DirSource>();
    for (const d of directories) map.set(d.path, d.source);
    return map;
  }, [directories]);

  // Track highlighted directory via ref to avoid stale closures in the
  // fallback handler. Initialize to the first item.
  // フォールバックのハンドラーが古い選択を参照しないよう、選択中のディレクトリを ref に保持する。
  // 初期値は先頭の項目。
  // 【注意: 実装との差異】一覧の先頭項目は「Add directory…」だが、初期値は directories[0]（最初の実ディレクトリ）になっている。
  // 【推測】カーソルを動かす前に x を押すと、画面上は「Add directory…」が選ばれていても最初のディレクトリの削除確認が開く。
  // ただし削除は確認画面を経るため、誤って消えることはない。
  const highlightedPathRef = useRef<string | undefined>(directories[0]?.path);

  const handleHighlight = useCallback((path: string) => {
    highlightedPathRef.current = path;
  }, []);

  // When non-null, the dialog is showing the RemoveWorkspaceDirectory
  // confirmation sub-screen for this directory.
  // 値がある間は、このディレクトリの RemoveWorkspaceDirectory の削除確認画面を表示する。
  const [pendingRemoval, setPendingRemoval] = useState<
    DirEntry | null
  >(null);

  // 【補足】削除処理: settings.local.json に保存されていたものは、まず設定ファイルの配列から取り除く
  // （書き込み失敗なら中断）。その後、実行中の権限モジュールから removeDirectories で外す。
  const performDelete = useCallback(
    (dir: DirEntry) => {
      if (dir.source === 'localSettings') {
        const saved = rawSettings.updateValue(
          SettingScope.Local,
          'permissions.additionalDirectories',
          (current) =>
            (Array.isArray(current) ? current : []).filter(
              (entry) => entry !== dir.path,
            ),
        );
        if (!saved) return;
      }

      applyUpdates({
        type: 'removeDirectories',
        destination: 'session',
        directories: [dir.path],
      });
    },
    [applyUpdates, rawSettings],
  );

  const handleRequestRemove = useCallback(
    (path: string) => {
      const dir = directories.find((d) => d.path === path);
      if (!dir) return;
      setPendingRemoval(dir);
    },
    [directories],
  );

  const handleConfirmRemove = useCallback(() => {
    if (pendingRemoval) {
      performDelete(pendingRemoval);
    }
    setPendingRemoval(null);
  }, [pendingRemoval, performDelete]);

  const handleCancelRemove = useCallback(() => {
    setPendingRemoval(null);
  }, []);

  // Add directory flow ------------------------------------------------------
  // ディレクトリを追加する手順
  const [isAddingDirectory, setIsAddingDirectory] = useState(false);
  const [addWarning, setAddWarning] = useState<string | null>(null);

  // 【補足】追加処理。戻り値の意味: null = 成功、文字列 = 警告メッセージ付きで完了（または重複で中止）、
  // false = 設定ファイルへの保存に失敗（子画面を閉じずに再試行できるようにする）。
  // 手順:
  // 1. 既に信頼済みなら警告を返して終了。
  // 2. 'persist' でもローカル設定が読み取り専用（ホームディレクトリを開いている等）なら 'memory' に格下げ。
  // 3. 'persist' なら settings.local.json の additionalDirectories に追記（文字列以外の不正値は除外し、重複は追加しない）。
  // 4. ワークスペースコンテキスト（ファイル操作ツールが参照する作業範囲）に追加。
  // 5. 権限モジュールに addDirectories を適用し、画面を更新。
  const performAdd = useCallback(
    (
      resolvedPath: string,
      choice: AddDirTrustChoice,
    ): string | null | false => {
      // Reject duplicate (exact match)
      // パスが完全に一致する重複登録は受け付けない。
      if (trustedDirectories.includes(resolvedPath)) {
        return `Directory already trusted: ${resolvedPath}`;
      }

      // If local settings is read-only (home directory workspace), downgrade
      // ホームディレクトリをワークスペースにしてローカル設定が読み取り専用の場合は、このセッションだけの登録に切り替える。
      let effectiveChoice = choice;
      if (choice === 'persist' && rawSettings.local.readOnly) {
        effectiveChoice = 'memory';
      }

      if (effectiveChoice === 'persist') {
        const saved = rawSettings.updateValue(
          SettingScope.Local,
          'permissions.additionalDirectories',
          (current) => {
            const existing = Array.isArray(current)
              ? current.filter(
                  (entry): entry is string => typeof entry === 'string',
                )
              : [];
            return existing.includes(resolvedPath)
              ? existing
              : [...existing, resolvedPath];
          },
        );
        if (!saved) return false;
      }

      try {
        config.getWorkspaceContext().addDirectory(resolvedPath);
      } catch {
        // If workspace context rejects, continue.
        // ワークスペースのコンテキストが変更を受け付けなかった場合も、後続の処理を続ける。
      }

      applyUpdates({
        type: 'addDirectories',
        destination: 'session',
        directories: [resolvedPath],
      });

      if (choice === 'persist' && effectiveChoice !== 'persist') {
        return 'Cannot persist in this workspace (home directory) \u2014 added for this session only.';
      }
      return null;
    },
    [config, trustedDirectories, applyUpdates, rawSettings],
  );

  const handleAddSubmit = useCallback(
    (resolvedPath: string, choice: AddDirTrustChoice) => {
      const warning = performAdd(resolvedPath, choice);
      if (warning === false) return;
      setAddWarning(warning);
      setIsAddingDirectory(false);
    },
    [performAdd],
  );

  const handleAddCancel = useCallback(() => {
    setIsAddingDirectory(false);
  }, []);

  const handleListSelect = useCallback(
    (value: string) => {
      setAddWarning(null);
      if (value === ADD_DIRECTORY_KEY) {
        setIsAddingDirectory(true);
        return;
      }
      // Pressing Enter on an existing directory entry asks to remove it.
      // The actual delete is still gated by the RemoveWorkspaceDirectory
      // confirmation sub-screen, so a stray Enter cannot drop a trusted
      // directory by accident.
      // 既存のディレクトリで Enter を押すと削除の確認に進む。
      // 削除は RemoveWorkspaceDirectory での確認を待つので、誤って Enter を押しただけで信頼済みの項目が消えることはない。
      handleRequestRemove(value);
    },
    [handleRequestRemove],
  );

  // Handle 'x' key to request removal of the highlighted directory.
  // The actual delete waits for confirmation in RemoveWorkspaceDirectory.
  // Skipped while the highlight is on the synthetic "Add directory…" entry,
  // and while either sub-screen is active.
  // x は選択中のディレクトリの削除を申し込む操作で、実際の削除は RemoveWorkspaceDirectory での確認後に行う。
  // 追加用の項目が選ばれている間や、追加・削除の子画面が開いている間は処理しない。
  useRegisterFallbackHandler(
    'Select',
    useCallback(
      (key) => {
        if (
          key.sequence === 'x' &&
          highlightedPathRef.current &&
          highlightedPathRef.current !== ADD_DIRECTORY_KEY
        ) {
          handleRequestRemove(highlightedPathRef.current);
          return true;
        }
        return false;
      },
      [handleRequestRemove],
    ),
    directories.length > 0 && pendingRemoval === null && !isAddingDirectory,
  );

  const renderItem = useCallback(
    (item: RadioSelectItem<string>, { titleColor }: RenderItemContext) => {
      if (item.value === ADD_DIRECTORY_KEY) {
        return (
          <Box>
            <Text color={titleColor} bold>
              {item.label}
            </Text>
          </Box>
        );
      }
      const source = sourceByPath.get(item.value);
      const tag = formatSourceTag(source);
      return (
        <Box>
          <Text color={titleColor} wrap="truncate">
            {item.label}
          </Text>
          {tag && (
            <>
              <Text color={theme.text.secondary}> </Text>
              <Text color={tag.color} bold>
                [{tag.label}]
              </Text>
            </>
          )}
        </Box>
      );
    },
    [sourceByPath],
  );

  // Sub-screens rendered alongside the main list. The main list stays
  // mounted (display:none) so RadioButtonSelect keeps its cursor position.
  // IMPORTANT: display:none Box must render BEFORE sub-screens so that its
  // useLayoutEffect (unregister Select) fires before the sub-screen's
  // mount effect (register Select), keeping Select context active.
  // 子画面を開いても一覧は display:none でマウントを保ち、RadioButtonSelect のカーソル位置を維持する。
  // 非表示の Box は子画面より前に描画する必要がある。
  // 一覧の useLayoutEffect が Select の登録を解除し、その後で子画面のマウント処理が Select を登録する順になり、キー入力が有効なままになる。
  // 【補足】!! は値を真偽値に変換する JavaScript の慣用句（null → false、オブジェクト → true）。
  const isSubScreenActive = !!pendingRemoval || isAddingDirectory;

  return (
    <Box flexDirection="column">
      <Box flexDirection="column" display={isSubScreenActive ? 'none' : 'flex'}>
        {addWarning && (
          <Box marginBottom={1}>
            <Text color={theme.status.warning}>{addWarning}</Text>
          </Box>
        )}
        <Box marginBottom={1} flexDirection="column">
          <Text color={theme.text.secondary}>
            {cwd} <Text dimColor>(Original working directory)</Text>
          </Text>
        </Box>

        <Box flexDirection="column">
          <Text>Additional Directories:</Text>
          <Box marginTop={1}>
            <RadioButtonSelect
              items={items}
              onSelect={handleListSelect}
              onHighlight={handleHighlight}
              isFocused={!isSubScreenActive}
              showNumbers={false}
              renderItem={renderItem}
            />
          </Box>
          {directories.length === 0 && (
            <Box marginTop={1}>
              <Text color={theme.text.secondary}>
                No additional directories added yet — pick “Add directory…” above
                to add one.
              </Text>
            </Box>
          )}
        </Box>
      </Box>

      {pendingRemoval && (
        <RemoveWorkspaceDirectory
          directory={pendingRemoval.path}
          isPersisted={pendingRemoval.source === 'localSettings'}
          onConfirm={handleConfirmRemove}
          onCancel={handleCancelRemove}
        />
      )}
      {isAddingDirectory && (
        <AddWorkspaceDirectory
          onSubmit={handleAddSubmit}
          onCancel={handleAddCancel}
        />
      )}
    </Box>
  );
}
