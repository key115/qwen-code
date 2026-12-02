/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useSyncExternalStore } from 'react';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  getInteractiveModSession,
  type ModBand,
} from '../../services/interactive-mod-session.js';

// 【補足】このファイルの役割: Mods（ユーザー拡張プラグイン）が入力プロンプトの上に描く
// 「バンド（band）」領域のツリーを React コンポーネントへ供給するフック。
// 実データは packages/cli/src/services/interactive-mod-session.ts の
// InteractiveModSession が保持し、subscribeBand / getBand で外部ストアとして公開している。
// 主な呼び出し元: packages/cli/src/ui/components/Composer.tsx、
// packages/cli/src/ui/opentui/opentui-app-shell.tsx。

// 【補足】Mods セッションが存在しない場合（Mods 無効・非対話モード）のダミー。
// useSyncExternalStore は subscribe 関数と getSnapshot 関数を必須とするため、
// 「何も購読しない（解除関数も何もしない）」「常に undefined を返す」関数を渡す。
const unsubscribed = () => () => {};
const none = () => undefined;

/** The tree the Mods' band draws above the prompt, if any. （Mods のバンドがプロンプトの上に描くツリー。無ければ undefined） */
export function useModBand(config: Config): ModBand | undefined {
  const session = getInteractiveModSession(config);
  // 【補足】useSyncExternalStore は React 外部のストア（ここでは InteractiveModSession）を
  // 安全に購読する React 18+ の標準フック。subscribeBand で変更通知を受け取り、
  // getBand で最新スナップショットを読む。session?.x ?? y は「session が無ければ y」の意味
  // （オプショナルチェーン `?.` と Null 合体演算子 `??`。Java の Optional.map().orElse() に近い）。
  return useSyncExternalStore(
    session?.subscribeBand ?? unsubscribed,
    session?.getBand ?? none,
  );
}
