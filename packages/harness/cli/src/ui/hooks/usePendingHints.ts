/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Config, InjectionSource } from '@qwen-code/core';

// 【補足】このファイルの役割: 「モデルステアリング（model steering）」用のヒントを溜めておくフック。
// モデルが応答・ツール実行中にユーザーが追加の指示（ヒント）を送ると、コアの InjectionService
// （packages/harness/core/src/config/injectionService.ts）に 'user_steering' として登録され、ここに届く。
// - 呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx。モデルが Idle に戻り入力可能になったら
//   consumePendingHints() で溜めたヒントを改行区切りで取り出し、ステアリング用プロンプトとして送信する。
// - pendingHintCount は UI 表示や、上記送信 effect を再実行させるきっかけに使われる。
export interface UsePendingHintsReturn {
  pendingHintCount: number;
  consumePendingHints: () => string | null;
}

/**
 * Buffers user_steering injections from the core injection service so the
 * input prompt can splice them into the next submission. background_completion
 * notifications go through `messageQueueManager` instead, so we ignore them
 * here.
 */
// コアの注入サービスから届く user_steering を一時保存し、入力プロンプトで次の送信に組み込めるようにする。
// background_completion の通知は messageQueueManager 経由で扱うので、ここでは無視する。
export function usePendingHints(config: Config): UsePendingHintsReturn {
  // 【補足】ヒント本体は ref（同期的に追記・取り出しできる）に、件数だけを state（再レンダーのため）に持つ二重管理。
  const pendingHintsRef = useRef<string[]>([]);
  const [pendingHintCount, setPendingHintCount] = useState(0);

  const consumePendingHints = useCallback(() => {
    if (pendingHintsRef.current.length === 0) {
      return null;
    }
    // 【補足】溜まったヒントを 1 つの文字列にまとめ、バッファーと件数をリセットする（一度取り出したら消える）。
    const hint = pendingHintsRef.current.join('\n');
    pendingHintsRef.current = [];
    setPendingHintCount(0);
    return hint;
  }, []);

  useEffect(() => {
    const hintListener = (text: string, source: InjectionSource) => {
      if (source !== 'user_steering') {
        return;
      }
      pendingHintsRef.current.push(text);
      setPendingHintCount((prev) => prev + 1);
    };
    config.injectionService.onInjection(hintListener);
    return () => {
      config.injectionService.offInjection(hintListener);
    };
  }, [config]);

  return { pendingHintCount, consumePendingHints };
}
