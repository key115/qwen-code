/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useMemo, useCallback, useEffect, useState } from 'react';
import { Box, Text, useStdin } from 'ink';
import {
  getGlobalContextFilePaths,
  getScopedAutoMemoryDirs,
  type Config,
} from '@qwen-code/core';
import { theme } from '../../semantic-colors.js';
import {
  BaseSelectionList,
  type RenderItemContext,
} from '../shared/BaseSelectionList.js';
import type { SelectionListItem } from '../../hooks/useSelectionList.js';
import type { ShortcutHint } from '../../hooks/useContainerKeyboard.js';
import { BaseTabDialog } from '../shared/BaseTabDialog.js';
import { SHORTCUT_HINTS } from '../../constants/shortcuts.js';
import { openFileInEditor } from '../../utils/editorUtils.js';
import { isGitRepository } from '../../utils/gitDiff.js';
import { exec } from 'node:child_process';
import * as path from 'node:path';
import * as fs from 'node:fs';

// 【補足】このファイルの役割: `/memory` コマンドで開く「メモリ概要」ダイアログ。
// ここでいう「メモリ（memory）」は、エージェントに毎回読み込ませる指示ファイル
// （例: ~/.qwen/QWEN.md のユーザーメモリ、プロジェクト直下の QWEN.md、git 管理外のローカルメモリ）と、
// エージェントが自動で書き溜める自動メモリ（auto-memory）フォルダーのこと。
// 呼び出し元: packages/harness/cli/src/ui/commands/memoryCommand.tsx が `<MemoryOverview>` を描画する。
// 項目を選ぶと、ファイルなら外部エディターで開き（無ければ空ファイルを作る）、
// フォルダーなら OS のファイルマネージャー（open / explorer / xdg-open）で開く。

// 【補足】リスト 1 行分のデータ。SelectionListItem<T> の T（value の型）に OverviewEntry | null を指定している。
// isHeader / headerLabel は見出し行用の任意プロパティ（`?:` は Java でいう null 許容のフィールドに近い）。
interface MemoryOverviewItem extends SelectionListItem<OverviewEntry | null> {
  isHeader?: boolean;
  headerLabel?: string;
}

// 【補足】項目を選んだときの動作。'open-file' はエディターで開く、'open-folder' はファイルマネージャーで開く。
type OverviewEntryAction = 'open-file' | 'open-folder';

interface OverviewEntry {
  label: string;
  detail: string;
  action: OverviewEntryAction;
  filePath?: string;
}

interface MemoryOverviewProps {
  config: Config;
  onClose: () => void;
}

// 【補足】macOS と Windows のファイルシステムは通常パスの大文字・小文字を区別しないため、
// 比較前に小文字へそろえるかどうかの判定に使う。
const caseInsensitive =
  process.platform === 'darwin' || process.platform === 'win32';

const normaliseForCompare = (p: string) => {
  const normalized = path.normalize(p);
  return caseInsensitive ? normalized.toLowerCase() : normalized;
};

const homeDir = process.env['HOME'] ?? '';

// 【補足】path.relative() の結果が「..」で始まらず絶対パスでもなければ、基準ディレクトリの内側にあると判断する。
function isRelativeInside(relativePath: string): boolean {
  return !relativePath.startsWith('..') && !path.isAbsolute(relativePath);
}

// 【補足】filePath が baseDir の内側なら baseDir からの相対パスを、外側なら null を返す。
// 大文字・小文字を区別しない OS では、表記ゆれ（例: /Users/Foo と /users/foo）でも内側と判定できるよう、
// 小文字化したパスでもう一度試す。
function getRelativeInside(baseDir: string, filePath: string): string | null {
  const relative = path.relative(baseDir, filePath);
  if (relative === '' || isRelativeInside(relative)) return relative;

  if (!caseInsensitive) return null;

  const relativeIgnoreCase = path.relative(
    path.resolve(baseDir).toLowerCase(),
    path.resolve(filePath).toLowerCase(),
  );
  if (relativeIgnoreCase === '' || isRelativeInside(relativeIgnoreCase)) {
    return relativeIgnoreCase;
  }

  return null;
}

// 【補足】表示用パスのファイル名部分が preferredBasename と大文字・小文字違いで一致する場合、
// ファイル名だけを preferredBasename の表記に差し替える（例: ./qwen.md → ./QWEN.md）。
// 大文字・小文字を区別しない OS で、実際のファイル名ではなく設定上の正式名を見せるため【推測】。
function withPreferredBasename(
  displayValue: string,
  preferredBasename?: string,
): string {
  if (
    !preferredBasename ||
    normaliseForCompare(path.basename(displayValue)) !==
      normaliseForCompare(preferredBasename)
  ) {
    return displayValue;
  }

  const dir = path.dirname(displayValue);
  if (dir === '.') {
    return displayValue.startsWith('./')
      ? `./${preferredBasename}`
      : preferredBasename;
  }
  return path.join(dir, preferredBasename);
}

// 【補足】ホームディレクトリ配下の絶対パスを「~/...」の短い形に置き換える。
function shortenHomePath(filePath: string): string {
  if (!path.isAbsolute(filePath)) return filePath;
  if (!homeDir) return filePath;
  const relative = getRelativeInside(homeDir, filePath);
  if (relative === '') return '~';
  if (relative !== null) {
    return path.join('~', relative);
  }
  return filePath;
}

// 【補足】画面に出すパス文字列を作る。baseDir（プロジェクトルート）の内側なら「./相対パス」、
// そうでなければホーム配下を「~」に短縮した形にする。
function displayPath(
  filePath: string,
  baseDir?: string,
  preferredBasename?: string,
): string {
  if (baseDir && path.isAbsolute(filePath)) {
    const relative = getRelativeInside(baseDir, filePath);
    if (relative === '') return '.';
    if (relative !== null) {
      return withPreferredBasename('./' + relative, preferredBasename);
    }
  }
  return withPreferredBasename(shortenHomePath(filePath), preferredBasename);
}

// 【補足】シンボリックリンク（symlink）を辿った実体パスを返す。まずネイティブ実装の realpathSync.native を試し、
// 失敗したら JS 実装の realpathSync、それも失敗したら元のパスをそのまま使う。
// エディターにリンクではなく実体ファイルを開かせるため【推測】。
function resolveEditorFilePath(filePath: string): string {
  try {
    return fs.realpathSync.native(filePath);
  } catch {
    try {
      return fs.realpathSync(filePath);
    } catch {
      return filePath;
    }
  }
}

// 【補足】ダイアログに並べる項目を組み立てる。並び順は次のとおり:
// 1. ユーザーメモリ（グローバル。無ければ「Not created yet」の項目を 1 件）
// 2. プロジェクトメモリ（git 管理されるもの。無ければ同様に未作成の項目）
// 3. ローカルメモリ（git 管理外の個人用。あるものだけ）
// 4. 自動メモリが有効なら、スコープ（user / project など）ごとのフォルダー
// 未作成の項目も filePath を持たせておき、選ぶとその場所に空ファイルを作って開けるようにしている。
function buildItems(
  config: Config,
  autoMemoryEnabled: boolean,
  isGit: boolean,
): MemoryOverviewItem[] {
  const items: MemoryOverviewItem[] = [];
  const contextFileName = config.getCurrentContextFileName();
  const [globalFilePath] = getGlobalContextFilePaths(
    config.getAllContextFileNames(),
  );
  const cwd = config.storage.getProjectRoot();
  const projectFilePath = path.join(cwd, contextFileName);

  // Get categorized paths from config
  // 設定から種類別のパスを取得する。
  const categorized = config.getCategorizedMemoryPaths();
  const globalPaths = categorized?.global ?? [];
  const projectPaths = categorized?.project ?? [];
  const localPaths = categorized?.local ?? [];

  // User memory section
  // ユーザーのメモリを表示する欄
  if (globalPaths.length > 0) {
    for (const fp of globalPaths) {
      items.push({
        key: fp,
        value: {
          label: 'User memory',
          detail: `Saved in ${displayPath(fp, undefined, contextFileName)}`,
          action: 'open-file',
          filePath: fp,
        },
      });
    }
  } else {
    items.push({
      key: 'global-memory',
      value: {
        label: 'User memory',
        detail: 'Not created yet',
        action: 'open-file',
        filePath: globalFilePath,
      },
    });
  }

  // Project memory section (checked in)
  // リポジトリで共有するプロジェクトメモリの欄
  if (projectPaths.length > 0) {
    for (const fp of projectPaths) {
      const relPath = displayPath(fp, cwd, path.basename(projectFilePath));

      const isMainProjectFile =
        normaliseForCompare(fp) === normaliseForCompare(projectFilePath);
      items.push({
        key: fp,
        value: {
          label: isMainProjectFile ? 'Project memory' : `Project: ${relPath}`,
          detail: `${isGit ? 'Checked in at' : 'Saved in'} ${relPath}`,
          action: 'open-file',
          filePath: fp,
        },
      });
    }
  } else {
    items.push({
      key: 'project-memory',
      value: {
        label: 'Project memory',
        detail: `Not created yet (${path.basename(projectFilePath)})`,
        action: 'open-file',
        filePath: projectFilePath,
      },
    });
  }

  // Local memory section (private, not checked in)
  // バージョン管理に含めない個人用のローカルメモリの欄
  for (const fp of localPaths) {
    const relPath = displayPath(fp, cwd);

    const isRootLocalFile =
      normaliseForCompare(path.dirname(fp)) === normaliseForCompare(cwd);
    items.push({
      key: fp,
      value: {
        label: isRootLocalFile ? 'Local memory' : `Local: ${relPath}`,
        detail: `Private, not checked in (${relPath})`,
        action: 'open-file',
        filePath: fp,
      },
    });
  }

  // Auto-memory folder entries — one per independently enabled scope root.
  // 自動メモリのフォルダー項目。
  // 有効にした設定範囲のルートごとに1件表示する。
  if (autoMemoryEnabled) {
    const scopedDirs = getScopedAutoMemoryDirs(config);
    const multiScope = scopedDirs.length > 1;
    for (const { scope, dir } of scopedDirs) {
      items.push({
        key: `auto-memory-folder-${scope}`,
        value: {
          label: multiScope || scope === 'user'
            ? `Open auto-memory folder (${scope} scope)`
            : 'Open auto-memory folder',
          detail: displayPath(dir),
          action: 'open-folder',
          filePath: dir,
        },
      });
    }
  }

  return items;
}

export const MemoryOverview: React.FC<MemoryOverviewProps> = ({
  config,
  onClose,
}) => {
  // 【補足】Ink の useStdin から標準入力と raw モード切り替え関数を受け取る。
  // 外部エディターを起動する間は Ink のキー入力処理を止める必要があり、openFileInEditor に渡して使う。
  const { stdin, setRawMode } = useStdin();
  const autoMemoryEnabled = config.isAutoMemoryEnabled();
  const cwd = config.storage.getProjectRoot();
  const [isGit, setIsGit] = useState(false);
  // 【補足】git リポジトリかどうかは非同期に調べる（表示文言「Checked in at」か「Saved in」かの切り替えに使う）。
  // active フラグは、結果が返る前にコンポーネントが消えたり cwd が変わったりしたとき、
  // 古い結果で state を更新しないためのもの。useEffect が返す関数はクリーンアップ（後始末）で、
  // 次の実行前やアンマウント時に呼ばれる。
  useEffect(() => {
    let active = true;
    setIsGit(false);
    void isGitRepository(cwd).then((value) => {
      if (active) setIsGit(value);
    });
    return () => {
      active = false;
    };
  }, [cwd]);
  const items = useMemo(
    () => buildItems(config, autoMemoryEnabled, isGit),
    [config, autoMemoryEnabled, isGit],
  );

  const handleSelect = useCallback(
    async (value: OverviewEntry | null) => {
      if (!value) return;

      switch (value.action) {
        case 'open-folder': {
          if (!value.filePath) return;
          const platform = process.platform;
          const cmd =
            platform === 'darwin'
              ? 'open'
              : platform === 'win32'
                ? 'explorer'
                : 'xdg-open';
          // 【補足】exec は子プロセスを起動するだけで完了を待たない（結果のコールバックも渡していない）。
          exec(`${cmd} "${value.filePath}"`);
          onClose();
          return;
        }
        case 'open-file': {
          if (!value.filePath) return;
          // Ensure file exists before opening
          // エディターで開く前にファイルが存在することを確認する。
          if (!fs.existsSync(value.filePath)) {
            const dir = path.dirname(value.filePath);
            if (!fs.existsSync(dir)) {
              fs.mkdirSync(dir, { recursive: true });
            }
            fs.writeFileSync(value.filePath, '', 'utf-8');
          }
          try {
            await openFileInEditor(
              resolveEditorFilePath(value.filePath),
              stdin,
              setRawMode,
            );
          } catch {
            // Already surfaced by openFileInEditor. Swallow so a failed launch
            // doesn't become an unhandled rejection.
            // エディターを開けなかったことは openFileInEditor ですでに通知している。
            // 未処理の Promise 拒否が残らないよう、ここで受け止める。
          } finally {
            onClose();
          }
          return;
        }
        default: {
          return;
        }
      }
    },
    [stdin, setRawMode, onClose],
  );

  // 【補足】ダイアログのフッターに「Enter で選択」のヒントを追加する。order は並び順の目安。
  const extraHints = useMemo<ShortcutHint[]>(
    () => [{ label: SHORTCUT_HINTS.SELECT, order: 30 }],
    [],
  );

  // 【補足】タブは使わないので tabs は空配列。リスト部分は BaseSelectionList に任せ、
  // renderItem で各項目を「太字のラベル＋その下に灰色の詳細」の 2 行で描画する。
  return (
    <BaseTabDialog
      title="Memory"
      tabs={[]}
      activeKey=""
      onTabChange={() => {}}
      onClose={onClose}
      extraHints={extraHints}
    >
      <BaseSelectionList<OverviewEntry | null, MemoryOverviewItem>
        items={items}
        onSelect={handleSelect}
        showNumbers
        variant="arrow"
        renderItem={(
          item: MemoryOverviewItem,
          ctx: RenderItemContext,
        ): React.ReactNode => {
          if (item.isHeader) {
            return (
              <Text bold color={theme.text.secondary}>
                {item.headerLabel}
              </Text>
            );
          }

          const entry = item.value;
          if (!entry) return null;

          return (
            <Box flexDirection="column">
              <Text color={ctx.titleColor} bold>
                {entry.label}
              </Text>
              {entry.detail && (
                <Text color={theme.text.secondary}>{entry.detail}</Text>
              )}
            </Box>
          );
        }}
      />
    </BaseTabDialog>
  );
};
