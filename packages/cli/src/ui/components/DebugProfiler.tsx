/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Text } from 'ink';
import { useEffect, useRef, useState } from 'react';
import { theme } from '../semantic-colors.js';
import { useKeypress } from '../hooks/useKeypress.js';

// 【補足】このファイルの役割: 開発者向けのデバッグ表示。Ctrl+B で「Renders: N」（このコンポーネントが
// 何回再描画されたか）の表示を ON/OFF する。親の再描画頻度を目視で確認する用途。
// 【推測】現時点の本番コードではどこからも描画されていない（AppContainer.tsx のコメントで名前が挙がるのみ）。

export const DebugProfiler = () => {
  const numRenders = useRef(0);
  const [showNumRenders, setShowNumRenders] = useState(false);

  // 【補足】依存配列を省略した useEffect は「毎回の描画後」に実行される。
  // カウンターを useRef に置くのは、useState にすると更新のたびに再描画が起きて無限ループになるため。
  useEffect(() => {
    numRenders.current++;
  });

  useKeypress(
    (key) => {
      if (key.ctrl && key.name === 'b') {
        setShowNumRenders((prev) => !prev);
      }
    },
    { isActive: true },
  );

  if (!showNumRenders) {
    return null;
  }

  return (
    <Text color={theme.status.warning}>Renders: {numRenders.current} </Text>
  );
};
