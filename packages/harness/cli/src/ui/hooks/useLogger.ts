/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッションごとのメッセージ履歴ロガー（core の Logger クラス）を
// React コンポーネントから使えるようにするカスタムフック useLogger を提供する。
// Logger はユーザーが送信したプロンプトをプロジェクト用一時ディレクトリの logs.json に保存し、
// 入力欄で ↑ キーを押したときの過去プロンプト履歴（getPreviousUserMessages）の元データになる。
// 主な呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx（`useLogger(config.storage)`）。
// 戻り値の logger は AppContainer 内で initializeFromLogger()（入力履歴の初期化）や
// logMessage()（送信プロンプトの記録）に使われる。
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
// 【補足】初期化が完了するまでは null を返す。呼び出し側は `logger?.logMessage(...)` のように
// null を許容して使う前提（初期化前に送信されたメッセージは記録されない）。
// storage はログファイルの保存場所（プロジェクトごとの一時ディレクトリ）を解決するオブジェクト。
export const useLogger = (storage: Storage): Logger | null => {
  const [logger, setLogger] = useState<Logger | null>(null);
  const config = useContext(ConfigContext);

  // 【補足】useEffect は Java でいう「依存値が変わったときに実行されるライフサイクル処理」。
  // storage か config（ConfigContext 経由の設定）が変わるたびに新しい Logger を作り直す。
  // セッション ID は Config から取れればそれを優先し、Context が未提供（テスト等）なら
  // core のグローバルな sessionId にフォールバックする（`?.` と `??` は null 安全な取得と既定値）。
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
    // 【補足】初期化に成功したときだけ setLogger で state を更新し、再描画で logger が非 null になる。
    // 失敗（ログファイル破損や権限エラー等）は catch で握りつぶし、logger は null のまま＝履歴機能なしで動く。
    newLogger
      .initialize()
      .then(() => {
        setLogger(newLogger);
      })
      .catch(() => {});
  }, [storage, config]);

  return logger;
};
