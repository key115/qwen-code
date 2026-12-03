/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { isCiEnvKey } from '../ui/utils/terminal-buffer.js';

// 【補足】このファイルの役割: テスト専用ヘルパー。CI を示す環境変数（CI、CONTINUOUS_INTEGRATION、
// CI_ で始まるもの。判定は ../ui/utils/terminal-buffer.ts の isCiEnvKey()）を一時的に消す。
// CI 上でテストを実行すると「CI なので非対話モード」と判定され、ローカルと挙動が変わってしまう。
// それを防ぎ、どこで実行しても同じ前提でテストできるようにするために使う。
// 主な利用元: packages/cli/src/ui/AppContainer.test.tsx（beforeEach で呼び、afterEach で復元関数を呼ぶ）。

// 【補足】CI 系の環境変数を削除し、元に戻すための関数（復元関数）を返す。
// 呼び出し側は戻り値を保存しておき、テスト後に呼ぶ（JUnit の @BeforeEach/@AfterEach の組に相当）。
export function clearCiEnv(): () => void {
  const saved = new Map<string, string | undefined>();

  for (const key of Object.keys(process.env)) {
    if (isCiEnvKey(key)) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
  }

  // 【補足】復元処理は 2 段階:
  //   1. テスト中に新しく追加された CI 系変数（退避していないもの）を削除する。
  //   2. 退避しておいた値を書き戻す。
  return () => {
    for (const key of Object.keys(process.env)) {
      if (isCiEnvKey(key) && !saved.has(key)) {
        delete process.env[key];
      }
    }

    for (const [key, value] of saved) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  };
}
