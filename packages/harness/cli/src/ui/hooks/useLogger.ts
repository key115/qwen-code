/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useEffect, useContext } from 'react';
import {
  sessionId as globalSessionId,
  Logger,
  type Storage,
} from '@qwen-code/core';
import { ConfigContext } from '../contexts/ConfigContext.js';

/**
 * Hook to manage the logger instance.
 */
// ロガーのインスタンスを管理するフック。
export const useLogger = (storage: Storage): Logger | null => {
  const [logger, setLogger] = useState<Logger | null>(null);
  const config = useContext(ConfigContext);

  useEffect(() => {
    const activeSessionId = config?.getSessionId() ?? globalSessionId;
    const newLogger = new Logger(activeSessionId, storage);

    /**
     * Start async initialization, no need to await. Using await slows down the
     * time from launch to see the prompt and it's better to not save
     * messages than for the cli to hanging waiting for the logger to loading.
     */
    // 完了を待たずに非同期の初期化を開始する。
    // await すると起動からプロンプトを表示するまでが遅くなる。
    // ロガーの読み込み待ちで CLI が応答しなくなるくらいなら、メッセージを保存しない方がよい。
    newLogger
      .initialize()
      .then(() => {
        setLogger(newLogger);
      })
      .catch(() => {});
  }, [storage, config]);

  return logger;
};
