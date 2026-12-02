/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo } from 'react';
import {
  type EditorType,
  isValidEditorType,
  allowEditorTypeInSandbox,
  createDebugLogger,
} from '@qwen-code/qwen-code-core';
import { useSettings } from '../contexts/SettingsContext.js';

// 【補足】このファイルの役割: 設定 `general.preferredEditor`（外部エディターの希望）を読み、
// 実際に使える EditorType に正規化して返す React フック usePreferredEditor を提供する。
// - 主な呼び出し元: packages/cli/src/ui/AppContainer.tsx、
//   ui/components/shared/TextInput.tsx、ui/components/agent-view/AgentComposer.tsx
//   （外部エディターで入力を編集する機能や diff 表示で使うエディターの決定に使われる）。
// - 判定ロジック本体は packages/core/src/utils/editor.ts の isValidEditorType() /
//   allowEditorTypeInSandbox() にある。
// - 不正値やサンドボックス非対応エディターは警告ログを出して undefined（＝未指定扱い）にする。

const debugLogger = createDebugLogger('PREFERRED_EDITOR');

// 【補足】戻り値が undefined のとき、呼び出し側は「エディター未設定」として扱う
// （例: エディター選択ダイアログを出す等）。【推測】
export function usePreferredEditor(): EditorType | undefined {
  const settings = useSettings();
  // 【補足】useMemo で設定値が変わったときだけ再計算する。依存配列は preferredEditor の値のみ。
  // `?.` はオプショナルチェーン（null/undefined なら undefined を返す）、`??` は
  // null/undefined のときだけ右辺を使う演算子（Java の Optional.orElse に近い）。
  return useMemo(() => {
    const raw = settings.merged.general?.preferredEditor ?? '';
    // 【補足】空文字（未設定）は警告せずに最後の return で undefined になる。
    // 値はあるが既知のエディター名でない場合のみ警告する。
    if (raw && !isValidEditorType(raw)) {
      debugLogger.warn(
        `[usePreferredEditor] invalid preferredEditor value "${raw}", ignoring`,
      );
      return undefined;
    }
    // 【補足】isValidEditorType は型ガード（`raw is EditorType`）なので、この条件の中では
    // raw が EditorType 型に絞り込まれ allowEditorTypeInSandbox(raw) に渡せる。
    // サンドボックス（環境変数 SANDBOX が設定された状態）では VS Code 等の GUI エディターは
    // 起動できないため拒否される。vim/emacs 等の端末エディターは許可される。
    if (isValidEditorType(raw) && !allowEditorTypeInSandbox(raw)) {
      debugLogger.warn(
        `[usePreferredEditor] editor "${raw}" is not allowed in sandbox mode, ignoring`,
      );
      return undefined;
    }
    return isValidEditorType(raw) ? raw : undefined;
  }, [settings.merged.general?.preferredEditor]);
}
