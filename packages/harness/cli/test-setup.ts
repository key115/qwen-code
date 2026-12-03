/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { format } from 'node:util';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { coreEvents, runLogger } from '@qwen-code/core';
import { themeManager } from './src/ui/themes/theme-manager.js';
import { mockInkSpinner } from './src/test-utils/mockSpinner.js';

// 【補足】このファイルの役割: @qwen-code/cli パッケージの vitest 共通セットアップ。
// vitest.config.ts の setupFiles に指定されており、各テストファイルの実行前に毎回読み込まれる
// （JUnit でいう全テスト共通の @BeforeEach / 拡張機能をまとめた基底設定に近い）。
// 主な内容:
// - 環境変数の固定（CI・NO_COLOR・FORCE_COLOR など）で、ローカルと CI でスナップショット結果を揃える。
// - 各テスト前に themeManager の状態リセットと runLogger のモック化。
// - React の「act(...) で包まれていない状態更新」警告を収集し、テスト後に表示（CI では失敗扱い）する。

// Globally mock ink-spinner to prevent non-deterministic snapshot/act flakes.
// ink-spinner（ターミナル上の回転アニメーション）を全体でモックし、スナップショットや act 警告が実行ごとに変わる不安定さを防ぐ。
mockInkSpinner();

// Unset CI environment variable so that ink renders dynamically as it does in a real terminal
// 環境変数 CI を削除し、Ink が実際のターミナルと同じように動的描画するようにする（CI=true だと Ink は静的出力モードになる）。
if (process.env.CI !== undefined) {
  delete process.env.CI;
}

// 【補足】React に「テスト環境である」と伝えるグローバルフラグ。これが true でないと act() 関連の警告が正しく出ない。
global.IS_REACT_ACT_ENVIRONMENT = true;

// Increase max listeners to avoid warnings in large test suites
// 大規模なテストスイートで「リスナー数が多すぎる（MaxListenersExceededWarning）」警告が出ないよう、上限を引き上げる。
EventEmitter.defaultMaxListeners = 500;
process.setMaxListeners(500);
coreEvents.setMaxListeners(500);

// Coverage writes temporary artifacts into coverage/.tmp. Ensure the
// directory exists before suites start so coverage finalization does not
// fail after the tests themselves pass.
//
// 日本語
// カバレッジ計測は一時ファイルを coverage/.tmp に書き出す。テスト自体は成功したのに
// カバレッジの最終処理だけが失敗する、ということがないよう、スイート開始前にディレクトリを作っておく。
fs.mkdirSync(path.resolve(process.cwd(), 'coverage', '.tmp'), {
  recursive: true,
});

// Unset NO_COLOR environment variable to ensure consistent theme behavior between local and CI test runs
// 環境変数 NO_COLOR を削除し、ローカルと CI でテーマ（配色）の挙動を揃える。
if (process.env.NO_COLOR !== undefined) {
  delete process.env.NO_COLOR;
}

// Force true color output for ink so that snapshots always include color information.
// Ink の出力をトゥルーカラー（24bit 色、レベル 3）に固定し、スナップショットに必ず色情報が含まれるようにする。
process.env.FORCE_COLOR = '3';

// Force generic keybinding hints to ensure stable snapshots across different operating systems.
// キー操作のヒント表示を OS 共通の表記に固定し、OS（macOS の ⌘ 表記など）によってスナップショットが変わらないようにする。
process.env.FORCE_GENERIC_KEYBINDING_HINTS = 'true';

// Force generic terminal declaration to ensure stable snapshots across different host environments.
// ターミナル種別を汎用（generic）に固定し、実行環境（iTerm、VS Code 等）によってスナップショットが変わらないようにする。
process.env.TERM_PROGRAM = 'generic';

// 【補足】独自のアサーション（expect の拡張マッチャー）を登録する副作用 import。
// ESM の import は本来ファイル先頭に巻き上げ（hoist）されて先に評価される点に注意。
import './src/test-utils/customMatchers.js';

// 【補足】各テストで作成するスパイ（呼び出しを監視・差し替えるモック）と、収集した act 警告の一覧。
let consoleErrorSpy: vi.SpyInstance;
let actWarnings: Array<{ message: string; stack: string }> = [];

let logSpy: vi.SpyInstance;
let warnSpy: vi.SpyInstance;
let errorSpy: vi.SpyInstance;
let debugSpy: vi.SpyInstance;

// 【補足】全テスト共通の事前処理。テーマ状態のリセット、runLogger のモック化、console.error の監視を行う。
beforeEach(() => {
  // Reset themeManager state to ensure test isolation
  // テスト同士が影響し合わないよう、themeManager（シングルトン）の状態をリセットする。
  themeManager.resetForTesting();

  // Mock runLogger to avoid test output noise
  // テスト出力が雑音で埋まらないよう runLogger をモック化する。
  // 【補足】log/debug は捨て、warn/error は console に流して見えるようにしている（error は下の監視対象にもなる）。
  logSpy = vi.spyOn(runLogger, 'log').mockImplementation(() => {});
  warnSpy = vi.spyOn(runLogger, 'warn').mockImplementation((...args) => {
    console.warn(...args);
  });
  errorSpy = vi.spyOn(runLogger, 'error').mockImplementation((...args) => {
    console.error(...args);
  });
  debugSpy = vi.spyOn(runLogger, 'debug').mockImplementation(() => {});

  // 【補足】console.error を差し替え、React の「not wrapped in act(...)」警告だけを拾って actWarnings に溜める。
  // 手順: 1. 警告文か判定 → 2. スタックから React 内部（react-reconciler）のフレームを除いて原因箇所を抽出
  // → 3. 既知で許容しているファイル（OverflowContext.tsx 等）由来なら無視 → 4. それ以外を記録。
  // それ以外の console.error 呼び出しは握りつぶされる（mockImplementation で置き換えているため）。
  actWarnings = [];
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation((...args) => {
    const firstArg = args[0];
    if (
      typeof firstArg === 'string' &&
      firstArg.includes('was not wrapped in act(...)')
    ) {
      const stackLines = (new Error().stack || '').split('\n');
      let lastReactFrameIndex = -1;

      // Find the index of the last frame that comes from react-reconciler
      // react-reconciler 由来の最後のスタックフレームの位置を探す。
      for (let i = 0; i < stackLines.length; i++) {
        if (stackLines[i].includes('react-reconciler')) {
          lastReactFrameIndex = i;
        }
      }

      // If we found react-reconciler frames, start the stack trace after the last one.
      // Otherwise, just strip the first line (which is the Error message itself).
      //
      // 日本語
      // react-reconciler のフレームが見つかればその直後からをスタックとして使う。
      // 見つからなければ先頭行（Error メッセージそのもの）だけを取り除く。
      const relevantStack =
        lastReactFrameIndex !== -1
          ? stackLines.slice(lastReactFrameIndex + 1).join('\n')
          : stackLines.slice(1).join('\n');

      if (
        relevantStack.includes('OverflowContext.tsx') ||
        relevantStack.includes('useTimedMessage.ts') ||
        relevantStack.includes('useInlineEditBuffer.ts')
      ) {
        return;
      }

      actWarnings.push({
        message: format(...args),
        stack: relevantStack,
      });
    }
  });
});

// 【補足】全テスト共通の後処理。スパイを元に戻し、vi.stubEnv で差し替えた環境変数を復元し、
// 溜まった act 警告があれば表示（STRICT_ACT=1 か CI では例外を投げてテストを失敗させる）。
afterEach(() => {
  consoleErrorSpy.mockRestore();

  logSpy?.mockRestore();
  warnSpy?.mockRestore();
  errorSpy?.mockRestore();
  debugSpy?.mockRestore();

  vi.unstubAllEnvs();
  if (actWarnings.length > 0) {
    const messages = actWarnings
      .map(({ message, stack }) => `${message}\n${stack}`)
      .join('\n\n');
    // Default behavior: log only. Set STRICT_ACT=1 (or run in CI) to fail the
    // suite on unwrapped React state updates. This keeps local iteration fast
    // without hiding the warnings entirely.
    //
    // 日本語
    // 既定ではログ出力のみ。STRICT_ACT=1 を設定するか CI で実行すると、React の状態更新が
    // act() で包まれていない場合にスイートを失敗させる。ローカルでの反復を速く保ちつつ、警告を完全には隠さないための方針。
    // 【補足】ただしこのファイル冒頭で process.env.CI を削除しているため、【推測】vitest 実行中は CI 判定が通常は成立せず、
    // 実質的に STRICT_ACT=1（または各テストで CI=true を設定した場合）でのみ厳格モードになると思われる。
    const strict = process.env.STRICT_ACT === '1' || process.env.CI === 'true';
    if (strict) {
      throw new Error(`Failing test due to "act(...)" warnings:\n${messages}`);
    } else {
      console.warn(`act(...) warnings (non-fatal):\n${messages}`);
    }
  }
});
