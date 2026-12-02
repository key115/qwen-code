/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box, Text } from 'ink';
import { useCallback, useEffect, useMemo, useState } from 'react';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  getUserAutoMemoryRoot,
  AUTO_MEMORY_INDEX_FILENAME,
} from '@qwen-code/qwen-code-core/memory/paths.js';
import { getAllMemoryFilenames } from '@qwen-code/qwen-code-core/utils/memory-constants.js';
import { useConfig } from '../contexts/ConfigContext.js';
import { useSettings } from '../contexts/SettingsContext.js';
import { SettingScope } from '../../config/settings.js';
import { useLaunchEditor } from '../hooks/useLaunchEditor.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { keyMatchers, Command } from '../keyMatchers.js';
import { theme } from '../semantic-colors.js';
import { formatRelativeTime } from '../utils/formatters.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: `/memory` コマンド（引数なし）で開く「メモリ」ダイアログ。
// 1. 自動メモリ（Auto-memory）・自動ドリーム（Auto-dream: メモリの整理/統合）・自動スキル（Auto-skill）・
//    自動スキル保存前の確認、の 4 つのトグルを表示し、Enter で設定（ワークスペーススコープ）を切り替える。
// 2. ユーザー/プロジェクトのメモリの保存先一覧を表示し、選択するとエディタまたはファイルマネージャーで開く。
//    管理型メモリ（managed memory）が使える場合はフォルダを、使えない場合は QWEN.md 等のファイルを開く。
// 呼び出し元: packages/cli/src/ui/components/DialogManager.tsx（packages/cli/src/ui/commands/memoryCommand.ts が
// dialog: 'memory' を返すと開かれる）。

// 【補足】一覧の各項目が指す対象（project / global）と、開き方（file: ファイルをエディタで開く、
// folder: フォルダを開く）。DISPLAY_ENV_VARS は Linux で GUI（X11 / Wayland / Mir）が使えるかの判定に使う環境変数名。
type MemoryDialogTarget = 'project' | 'global';
type MemoryDialogAction = 'file' | 'folder';
const DISPLAY_ENV_VARS = ['DISPLAY', 'WAYLAND_DISPLAY', 'MIR_SOCKET'] as const;

interface MemoryDialogProps {
  onClose: () => void;
}

interface DialogItem {
  label: string;
  value: MemoryDialogTarget;
  action: MemoryDialogAction;
  description?: string;
}

// 【補足】設定されたメモリファイル名（QWEN.md など。複数設定可）を順に試し、dir 内に最初に存在した
// ファイルのパスを返す。どれも無ければ fallbackFilename のパスを返す（ファイルは作成しない）。
async function resolvePreferredMemoryFile(
  dir: string,
  fallbackFilename: string,
): Promise<string> {
  for (const filename of getAllMemoryFilenames()) {
    const filePath = path.join(dir, filename);
    try {
      await fs.access(filePath);
      return filePath;
    } catch {
      // Try the next configured file name.
      // 次に設定されているファイル名を試す。
    }
  }

  return path.join(dir, fallbackFilename);
}

// 【補足】OS 標準のファイルマネージャーでフォルダを開く（macOS: open、Windows: explorer、それ以外: xdg-open）。
// detached + unref() で子プロセスを CLI から切り離し、CLI の終了を妨げないようにする。
// Promise は子プロセスの起動成功（'spawn' イベント）で resolve、起動失敗（'error'）で reject する。
async function openFolderPath(folderPath: string): Promise<void> {
  let command = 'xdg-open';

  switch (process.platform) {
    case 'darwin':
      command = 'open';
      break;
    case 'win32':
      command = 'explorer';
      break;
    default:
      command = 'xdg-open';
      break;
  }

  const child = spawn(command, [folderPath], {
    detached: true,
    stdio: 'ignore',
  });

  child.unref();

  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    // Exit codes are intentionally not observed: the folder opener is
    // fire-and-forget, and waiting for exit can block until the file manager
    // closes.
    // 終了コードは意図的に監視しない: フォルダを開く処理は投げっぱなし（fire-and-forget）であり、
    // 終了を待つとファイルマネージャーが閉じられるまでブロックしてしまう可能性があるため。
    child.once('spawn', () => resolve());
  });
}

// 【補足】フォルダを GUI で開けそうか判定する。macOS / Windows は常に可、それ以外（Linux 等）は
// 表示サーバー用の環境変数がある場合のみ可。SSH 接続先などでは偽になり、代わりに索引ファイルを
// エディタで開く（handleSelect 参照）。
function shouldOpenFolderPath(): boolean {
  if (process.platform === 'darwin' || process.platform === 'win32') {
    return true;
  }
  return DISPLAY_ENV_VARS.some((key) => Boolean(process.env[key]));
}

// 【補足】親ディレクトリを作成し、ファイルが無ければ空ファイルを作る（エディタで開く前の準備）。
async function ensureFileExists(filePath: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  try {
    await fs.access(filePath);
  } catch {
    await fs.writeFile(filePath, '', 'utf-8');
  }
}

// 【補足】表示用にホームディレクトリ部分を「~」に置き換える。
function formatDisplayPath(filePath: string): string {
  const home = os.homedir();
  if (filePath.startsWith(home)) {
    return `~${filePath.slice(home.length)}`;
  }
  return filePath;
}

export function MemoryDialog({ onClose }: MemoryDialogProps) {
  const config = useConfig();
  const loadedSettings = useSettings();
  const launchEditor = useLaunchEditor();
  const [error, setError] = useState<string | null>(null);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  // 'autoMemory' | 'autoDream' | 'autoSkill' | 'autoSkillConfirm' = focus on that toggle row; 'list' = focus on the file list
  // 'autoMemory' 等 = そのトグル行にフォーカスがある状態。'list' = ファイル一覧にフォーカスがある状態
  const [focusedSection, setFocusedSection] = useState<
    'autoMemory' | 'autoDream' | 'autoSkill' | 'autoSkillConfirm' | 'list'
  >('list');
  // Read the initial toggle state from the live merged settings rather than
  // the Config snapshot: Config is frozen at startup and never reflects a
  // setValue() write, so reopening the dialog would otherwise show stale state.
  //
  // 日本語
  // トグルの初期状態は Config のスナップショットではなく、現在のマージ済み設定から読む。
  // Config は起動時に固定され setValue() での書き込みを反映しないため、そうしないとダイアログを
  // 開き直したときに古い状態が表示されてしまう。
  // 【補足】bare モード / セーフモードでは常に off と表示する。設定値が未定義なら既定は on（`?? true`）。
  // useState(() => …) は初回描画時だけ初期化関数を実行する遅延初期化。
  const bareMode = config.getBareMode();
  const safeMode = config.isSafeMode();
  const readToggle = (value: boolean | undefined): boolean =>
    !bareMode && !safeMode && (value ?? true);
  const [autoMemoryOn, setAutoMemoryOn] = useState(() =>
    readToggle(loadedSettings.merged.memory?.enableManagedAutoMemory),
  );
  const [autoDreamOn, setAutoDreamOn] = useState(() =>
    readToggle(loadedSettings.merged.memory?.enableManagedAutoDream),
  );
  const [autoSkillOn, setAutoSkillOn] = useState(() =>
    readToggle(loadedSettings.merged.memory?.enableAutoSkill),
  );
  const [autoSkillConfirmOn, setAutoSkillConfirmOn] = useState(() =>
    readToggle(loadedSettings.merged.memory?.autoSkillConfirm ?? true),
  );
  const [lastDreamAt, setLastDreamAt] = useState<number | null>(null);

  // 【補足】各メモリの保存先パス。
  // - globalMemoryPath / projectMemoryPath: 従来型のメモリファイル（グローバル設定ディレクトリ（通常 ~/.qwen）や作業ディレクトリの QWEN.md 等）
  // - managedMemoryPath / managedUserMemoryPath: 管理型の自動メモリのディレクトリ（プロジェクト用 / ユーザー用）
  // useMemo(…, []) は初回だけ計算してその後は同じ値を使い回す（依存配列が空のため）。
  const globalMemoryPath = useMemo(
    () =>
      path.join(
        Storage.getGlobalQwenDir(),
        getAllMemoryFilenames()[0] ?? 'QWEN.md',
      ),
    [],
  );
  const projectMemoryPath = path.join(
    config.getWorkingDir(),
    getAllMemoryFilenames()[0] ?? 'QWEN.md',
  );
  const managedMemoryPath = config.getProjectAutoMemoryRoot();
  const managedUserMemoryPath = useMemo(() => getUserAutoMemoryRoot(), []);

  const memoryStatePath = path.dirname(managedMemoryPath);

  // 【補足】一覧項目の組み立て。管理型メモリが使えるならフォルダを開く項目、
  // そうでなければ従来のメモリファイルを開く項目を返す。
  const items = useMemo<DialogItem[]>(() => {
    if (config.isManagedMemoryAvailable()) {
      return [
        {
          label: t('User memory'),
          value: 'global',
          action: 'folder',
          description: t('Saved in {{path}}', {
            path: formatDisplayPath(managedUserMemoryPath),
          }),
        },
        {
          label: t('Project memory'),
          value: 'project',
          action: 'folder',
          description: t('Saved in {{path}}', {
            path: formatDisplayPath(managedMemoryPath),
          }),
        },
      ];
    }

    return [
      {
        label: t('User memory'),
        value: 'global',
        action: 'file',
        description: t('Saved in {{path}}', {
          path: formatDisplayPath(globalMemoryPath),
        }),
      },
      {
        label: t('Project memory'),
        value: 'project',
        action: 'file',
        description: t('Saved in {{path}}', {
          path:
            path.relative(config.getWorkingDir(), projectMemoryPath) ||
            path.basename(projectMemoryPath),
        }),
      },
    ];
  }, [
    config,
    globalMemoryPath,
    managedMemoryPath,
    managedUserMemoryPath,
    projectMemoryPath,
  ]);

  // Load lastDreamAt from meta.json
  // meta.json から lastDreamAt（最後にドリーム処理を実行した日時）を読み込む
  // 【補足】cancelled フラグは、読み込み完了前にアンマウント（または依存値変化）した場合に
  // setState しないためのもの。useEffect の戻り値（クリーンアップ）で true にする。
  useEffect(() => {
    let cancelled = false;

    async function loadMeta() {
      try {
        const metadataPath = path.join(memoryStatePath, 'meta.json');
        const content = await fs.readFile(metadataPath, 'utf-8');
        const parsed = JSON.parse(content) as { lastDreamAt?: string };
        if (!cancelled && parsed.lastDreamAt) {
          const ts = new Date(parsed.lastDreamAt).getTime();
          if (!Number.isNaN(ts)) {
            setLastDreamAt(ts);
          }
        }
      } catch {
        // meta.json not found or invalid — keep null
        // meta.json が無い、または不正 — null のままにする（表示は「never」）
      }
    }

    void loadMeta();
    return () => {
      cancelled = true;
    };
  }, [memoryStatePath]);

  const dreamStatusText = useMemo(() => {
    if (lastDreamAt !== null) return formatRelativeTime(lastDreamAt);
    return t('never');
  }, [lastDreamAt]);

  // 【補足】選択項目から開く対象のパスを求める。folder なら管理型メモリのディレクトリ、
  // file なら既存のメモリファイル（無ければ既定名）のパス。
  // `const _exhaustive: never = item.value` は網羅性チェック: すべての case を処理していれば
  // ここに来る値は存在しない（never 型）ので、ユニオン型に値が追加されるとコンパイルエラーになる。
  const resolveTargetPath = useCallback(
    async (item: DialogItem): Promise<string> => {
      if (item.action === 'folder') {
        switch (item.value) {
          case 'global':
            return managedUserMemoryPath;
          case 'project':
            return managedMemoryPath;
          default: {
            const _exhaustive: never = item.value;
            return _exhaustive;
          }
        }
      }

      switch (item.value) {
        case 'project':
          return resolvePreferredMemoryFile(
            config.getWorkingDir(),
            getAllMemoryFilenames()[0] ?? 'QWEN.md',
          );
        case 'global':
          return resolvePreferredMemoryFile(
            Storage.getGlobalQwenDir(),
            getAllMemoryFilenames()[0] ?? 'QWEN.md',
          );
        default: {
          const _exhaustive: never = item.value;
          return _exhaustive;
        }
      }
    },
    [config, managedMemoryPath, managedUserMemoryPath],
  );

  // 【補足】項目選択時の処理。
  // - folder: ディレクトリを作成し、GUI があればファイルマネージャーで開く。無ければ索引ファイル
  //   （MEMORY.md）を作ってエディタで開く。
  // - file: ファイルが無ければ空で作成し、エディタで開く。
  // 成功したらダイアログを閉じ、失敗したらエラーメッセージをダイアログ内に表示する。
  const handleSelect = useCallback(
    async (item: DialogItem) => {
      try {
        setError(null);
        const targetPath = await resolveTargetPath(item);
        if (item.action === 'folder') {
          await fs.mkdir(targetPath, { recursive: true });
          if (shouldOpenFolderPath()) {
            await openFolderPath(targetPath);
          } else {
            const indexPath = path.join(targetPath, AUTO_MEMORY_INDEX_FILENAME);
            await ensureFileExists(indexPath);
            await launchEditor(indexPath);
          }
        } else {
          await ensureFileExists(targetPath);
          await launchEditor(targetPath);
        }
        onClose();
      } catch (selectionError) {
        setError(
          selectionError instanceof Error
            ? selectionError.message
            : String(selectionError),
        );
      }
    },
    [launchEditor, onClose, resolveTargetPath],
  );

  // 【補足】各トグル: 設定をワークスペーススコープ（プロジェクトの .qwen/settings.json）に保存し、
  // 画面上の状態も更新する。
  const handleToggleAutoMemory = useCallback(() => {
    const newValue = !autoMemoryOn;
    loadedSettings.setValue(
      SettingScope.Workspace,
      'memory.enableManagedAutoMemory',
      newValue,
    );
    setAutoMemoryOn(newValue);
  }, [autoMemoryOn, loadedSettings]);

  const handleToggleAutoDream = useCallback(() => {
    const newValue = !autoDreamOn;
    loadedSettings.setValue(
      SettingScope.Workspace,
      'memory.enableManagedAutoDream',
      newValue,
    );
    setAutoDreamOn(newValue);
  }, [autoDreamOn, loadedSettings]);

  const handleToggleAutoSkill = useCallback(() => {
    const newValue = !autoSkillOn;
    loadedSettings.setValue(
      SettingScope.Workspace,
      'memory.enableAutoSkill',
      newValue,
    );
    // Also drive the live Config flag: it is copied from settings at startup and
    // read live by the skill-review scheduler. Without this, toggling here would
    // not take effect until restart — and in particular could not re-enable
    // auto-skill after the review dialog's turn-off option disabled it this
    // session.
    //
    // 日本語
    // 実行中の Config のフラグも更新する: このフラグは起動時に設定からコピーされ、スキルレビューの
    // スケジューラーが実行時に読む。これをしないと、ここで切り替えても再起動まで反映されず、
    // 特にこのセッションでレビューダイアログの「オフにする」選択によって無効化された auto-skill を
    // 再度有効化できなくなる。
    config.setAutoSkillEnabled(newValue);
    setAutoSkillOn(newValue);
  }, [autoSkillOn, loadedSettings, config]);

  const handleToggleAutoSkillConfirm = useCallback(() => {
    const newValue = !autoSkillConfirmOn;
    loadedSettings.setValue(
      SettingScope.Workspace,
      'memory.autoSkillConfirm',
      newValue,
    );
    setAutoSkillConfirmOn(newValue);
  }, [autoSkillConfirmOn, loadedSettings]);

  // 【補足】キー操作。フォーカスは上から autoMemory → autoDream → autoSkill → autoSkillConfirm → list
  // の順に上下キーで移動する。トグル行では Enter で切り替え、一覧では Enter または数字キー（1〜9）で
  // 項目を開く。一覧の先頭で上キーを押すとトグル行に戻る。下キーは一覧内で循環する。
  // 初期フォーカスは 'list'。Esc はどこでもダイアログを閉じる。
  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onClose();
        return;
      }

      if (focusedSection === 'autoMemory') {
        // No "up" target above autoMemory; only handle down → autoDream.
        // autoMemory より上には移動先が無いので、下キー → autoDream のみ処理する。
        if (keyMatchers[Command.SELECTION_DOWN](key)) {
          setFocusedSection('autoDream');
          return;
        }
        if (key.name === 'return') {
          handleToggleAutoMemory();
          return;
        }
        return;
      }

      if (focusedSection === 'autoDream') {
        if (keyMatchers[Command.SELECTION_UP](key)) {
          setFocusedSection('autoMemory');
          return;
        }
        if (keyMatchers[Command.SELECTION_DOWN](key)) {
          setFocusedSection('autoSkill');
          return;
        }
        if (key.name === 'return') {
          handleToggleAutoDream();
          return;
        }
        return;
      }

      if (focusedSection === 'autoSkill') {
        if (keyMatchers[Command.SELECTION_UP](key)) {
          setFocusedSection('autoDream');
          return;
        }
        if (keyMatchers[Command.SELECTION_DOWN](key)) {
          setFocusedSection('autoSkillConfirm');
          return;
        }
        if (key.name === 'return') {
          handleToggleAutoSkill();
          return;
        }
        return;
      }

      if (focusedSection === 'autoSkillConfirm') {
        if (keyMatchers[Command.SELECTION_UP](key)) {
          setFocusedSection('autoSkill');
          return;
        }
        if (keyMatchers[Command.SELECTION_DOWN](key)) {
          setFocusedSection('list');
          setHighlightedIndex(0);
          return;
        }
        if (key.name === 'return') {
          handleToggleAutoSkillConfirm();
          return;
        }
        return;
      }

      // focusedSection === 'list'
      // （ここに来るのは focusedSection === 'list' の場合）
      if (keyMatchers[Command.SELECTION_UP](key)) {
        if (highlightedIndex === 0) {
          setFocusedSection('autoSkillConfirm');
        } else {
          setHighlightedIndex((current) => current - 1);
        }
        return;
      }

      if (keyMatchers[Command.SELECTION_DOWN](key)) {
        setHighlightedIndex((current) => (current + 1) % items.length);
        return;
      }

      if (key.name === 'return') {
        const selectedItem = items[highlightedIndex] ?? items[0];
        if (selectedItem) {
          void handleSelect(selectedItem);
        }
        return;
      }

      if (key.sequence && /^[1-9]$/.test(key.sequence)) {
        const nextIndex = Number(key.sequence) - 1;
        if (items[nextIndex]) {
          setHighlightedIndex(nextIndex);
          void handleSelect(items[nextIndex]);
        }
      }
    },
    { isActive: true },
  );

  return (
    <Box
      borderStyle="round"
      borderColor={theme.border.default}
      flexDirection="column"
      padding={1}
      width="100%"
    >
      <Text bold>{t('Memory')}</Text>

      <Box marginTop={1} flexDirection="column">
        <Text
          color={
            focusedSection === 'autoMemory'
              ? theme.status.success
              : theme.text.secondary
          }
        >
          {focusedSection === 'autoMemory' ? '› ' : '  '}
          {t('Auto-memory: {{status}}', {
            status: autoMemoryOn ? t('on') : t('off'),
          })}
        </Text>
        <Text
          color={
            focusedSection === 'autoDream'
              ? theme.status.success
              : theme.text.secondary
          }
        >
          {focusedSection === 'autoDream' ? '› ' : '  '}
          {t('Auto-dream: {{status}} · {{lastDream}} · /dream to run', {
            status: autoDreamOn ? t('on') : t('off'),
            lastDream: dreamStatusText,
          })}
        </Text>
        <Text
          color={
            focusedSection === 'autoSkill'
              ? theme.status.success
              : theme.text.secondary
          }
        >
          {focusedSection === 'autoSkill' ? '› ' : '  '}
          {t('Auto-skill: {{status}}', {
            status: autoSkillOn ? t('on') : t('off'),
          })}
        </Text>
        <Text
          color={
            focusedSection === 'autoSkillConfirm'
              ? theme.status.success
              : theme.text.secondary
          }
        >
          {focusedSection === 'autoSkillConfirm' ? '› ' : '  '}
          {t('Confirm auto-skills before saving: {{status}}', {
            status: autoSkillConfirmOn ? t('on') : t('off'),
          })}
        </Text>
      </Box>

      {error && (
        <Box marginTop={1}>
          <Text color={theme.status.error}>{error}</Text>
        </Box>
      )}

      <Box marginTop={1} flexDirection="column">
        {items.map((item, index) => {
          const isSelected =
            focusedSection === 'list' && index === highlightedIndex;
          return (
            <Box key={`${item.value}-${item.action}`} flexDirection="row">
              <Text color={isSelected ? theme.status.success : undefined}>
                {isSelected ? '› ' : '  '}
                {index + 1}. {item.label}
              </Text>
              {item.description ? (
                <Text
                  color={theme.text.secondary}
                >{`  ${item.description}`}</Text>
              ) : null}
            </Box>
          );
        })}
      </Box>

      <Box marginTop={1}>
        <Text color={theme.text.secondary}>
          {t('Enter to confirm · Esc to cancel')}
        </Text>
      </Box>
    </Box>
  );
}
