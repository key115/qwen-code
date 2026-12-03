/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import { relative } from 'node:path';
import {
  type Config,
  type MemoryChangedPayload,
  CoreEvent,
  coreEvents,
  MAX_MEMORY_CHARACTER_COUNT,
  type StartupWarning,
  WarningPriority,
} from '@qwen-code/core';

// 【補足】このファイルの役割: AGENTS.md（QWEN.md 等のプロジェクト指示＝「メモリ」ファイル）の
// 読み込み件数と、巨大ファイル・読み込み失敗の警告を UI 用 state として保持するフック。
// - packages/harness/cli/src/ui/AppContainer.tsx から呼ばれ、件数はステータス表示に、
//   警告（StartupWarning）は起動時警告の一覧表示に使われる。
// - 値はコア側でメモリ再読み込み（/memory refresh など）時に発火する CoreEvent.MemoryChanged で更新される。
export interface UseMemoryStatusReturn {
  memoryMdFileCount: number;
  memoryWarnings: StartupWarning[];
}

/**
 * Tracks AGENTS.md / memory file count + per-file warnings emitted via
 * CoreEvent.MemoryChanged. Owns its own state so AppContainer doesn't have
 * to thread MemoryChanged listeners alongside its other responsibilities.
 */
// CoreEvent.MemoryChanged が通知する AGENTS.md などのメモリファイルの件数と、ファイル別の警告を追跡する。
// 専用の状態を持つことで、他の処理も担う AppContainer に MemoryChanged のリスナーを引き回さずに済む。
export function useMemoryStatus(config: Config): UseMemoryStatusReturn {
  const [memoryMdFileCount, setMemoryMdFileCount] = useState<number>(
    config.getMemoryMdFileCount(),
  );
  const [memoryWarnings, setMemoryWarnings] = useState<StartupWarning[]>([]);

  useEffect(() => {
    // 【補足】表示パスを cwd からの相対パスに短くするため、作業ディレクトリを最初に一度だけ取得する。
    // 依存配列が [] なので、この effect はマウント時に 1 回だけ登録され、アンマウント時に解除される。
    const cwd = process.cwd();
    const handleMemoryChanged = (result: MemoryChangedPayload) => {
      setMemoryMdFileCount(result.fileCount);
      const warnings: StartupWarning[] = [];

      // 【補足】文字数上限（MAX_MEMORY_CHARACTER_COUNT）を超えたファイルは、毎回プロンプトに載って
      // コンテキストウィンドウを圧迫するため高優先度で警告する。id にパスを含めて警告を一意にしている。
      if (result.largeFiles && result.largeFiles.length > 0) {
        for (const file of result.largeFiles) {
          const displayPath = file.path.startsWith(cwd)
            ? relative(cwd, file.path)
            : file.path;
          warnings.push({
            id: `large-memory-${file.path}`,
            message: `Large ${displayPath} will impact performance (${file.characterCount.toLocaleString()} chars > ${MAX_MEMORY_CHARACTER_COUNT.toLocaleString()})`,
            priority: WarningPriority.High,
          });
        }
      }

      if (result.failedFiles && result.failedFiles.length > 0) {
        for (const file of result.failedFiles) {
          const displayPath = file.path.startsWith(cwd)
            ? relative(cwd, file.path)
            : file.path;
          warnings.push({
            id: `failed-memory-${file.path}`,
            message: `Failed to load ${displayPath}: ${file.error}`,
            priority: WarningPriority.High,
          });
        }
      }

      // 【補足】警告は追記ではなく毎回作り直して置き換える。直したファイルの警告が次のイベントで消えるようにするため。
      setMemoryWarnings(warnings);
    };
    coreEvents.on(CoreEvent.MemoryChanged, handleMemoryChanged);
    return () => {
      coreEvents.off(CoreEvent.MemoryChanged, handleMemoryChanged);
    };
  }, []);

  return { memoryMdFileCount, memoryWarnings };
}
