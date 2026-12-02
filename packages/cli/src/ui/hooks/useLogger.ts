/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: コアの Logger（core/logger.ts）をセッションごとに生成・初期化して返すフック。
// Logger はユーザーのプロンプトをプロジェクト共有の logs.json に記録し、↑キーの入力履歴などに使われる。
// 初期化（ファイル読み込み）は非同期で、完了するまでは null を返す。
// 主な呼び出し元: ui/AppContainer.tsx、ui/opentui/start-opentui-ui.tsx。
import { useState, useEffect } from 'react';
import type { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { Logger } from '@qwen-code/qwen-code-core/core/logger.js';

/**
 * Hook to manage the logger instance.
 *
 * 日本語
 * ロガーのインスタンスを管理するフック。
 */
export const useLogger = (storage: Storage, sessionId: string) => {
  const [ready, setReady] = useState<{
    logger: Logger;
    sessionId: string;
    storage: Storage;
  } | null>(null);

  useEffect(() => {
    if (!sessionId) {
      return;
    }

    let cancelled = false;

    const newLogger = new Logger(sessionId, storage);
    /**
     * Start async initialization, no need to await. Using await slows down the
     * time from launch to see the gemini-cli prompt and it's better to not save
     * messages than for the cli to hanging waiting for the logger to loading.
     *
     * 日本語
     * 非同期の初期化を開始するが、await する必要はない。await すると起動から gemini-cli（本 CLI）の
     * プロンプトが表示されるまでの時間が延びる。ロガーの読み込み待ちで CLI が固まるくらいなら、
     * メッセージを保存しない方がましである。
     * 【補足】初期化失敗は .catch(() => {}) で無視され、その場合ロガーは null のまま（ログ保存なし）になる。
     */
    newLogger
      .initialize()
      .then(() => {
        if (!cancelled) {
          setReady({ logger: newLogger, sessionId, storage });
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [storage, sessionId]);

  // 【補足】セッション ID や storage が切り替わった直後は、古いセッション用のロガーを返さないよう null にする
  // （新しいロガーの初期化完了を待つ）。
  return ready?.sessionId === sessionId && ready.storage === storage
    ? ready.logger
    : null;
};
