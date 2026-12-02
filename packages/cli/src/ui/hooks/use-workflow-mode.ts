/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';

// 【補足】このファイルの役割: Config が保持する「ワークフローモード」の現在値を React の state として
// 公開し、変更があれば再レンダーさせるフック。
// 主な呼び出し元: packages/cli/src/ui/components/Footer.tsx、packages/cli/src/ui/opentui/opentui-footer.tsx。
// 【補足】`config?.getWorkflowMode?.()` は「config が無い、またはメソッドが無い場合は undefined」
// を返すオプショナル呼び出し（テスト用の簡易 Config モックでも落ちないようにする意図と【推測】）。
export function useWorkflowMode(config: Config | undefined) {
  const [state, setState] = useState(() => config?.getWorkflowMode?.());
  // 【補足】マウント時（および config 変更時）に最新値を読み直し、onWorkflowModeChange で変更を購読する。
  // onWorkflowModeChange が返す購読解除関数を useEffect の戻り値にすることで、アンマウント時に解除される。
  useEffect(() => {
    const refresh = () => setState(config?.getWorkflowMode?.());
    refresh();
    return config?.onWorkflowModeChange?.(refresh);
  }, [config]);
  return state;
}
