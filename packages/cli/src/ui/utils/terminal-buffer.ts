/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import process from 'node:process';

// 【補足】このファイルの役割: 現在のターミナルが対話的（TTY かつ CI でなく TERM=dumb でない）か
// を判定し、仮想ビューポート（ターミナルバッファ方式の描画）を使うかを決める。
// 主な呼び出し元: packages/cli/src/ui/startInteractiveUI.tsx、packages/cli/src/ui/AppContainer.tsx、
// packages/cli/src/ui/opentui/a11y-screen-reader.ts。isCiEnvKey は test-utils/ci-env.ts でも使われる。

type TerminalEnvironment = Record<string, string | undefined>;

// 【補足】CI 環境を示す環境変数名か（CI、CONTINUOUS_INTEGRATION、CI_ で始まる名前）。
export function isCiEnvKey(key: string): boolean {
  return (
    key === 'CI' || key === 'CONTINUOUS_INTEGRATION' || key.startsWith('CI_')
  );
}

// 【補足】値が空・'0'・'false'（大文字小文字無視）以外なら「CI が有効」とみなす。
function isActiveCiValue(value: string | undefined): boolean {
  const normalizedValue = value?.toLowerCase();
  return (
    value !== undefined &&
    value !== '' &&
    normalizedValue !== '0' &&
    normalizedValue !== 'false'
  );
}

function isCiEnvironment(env: TerminalEnvironment): boolean {
  return Object.keys(env).some(
    (key) => isCiEnvKey(key) && isActiveCiValue(env[key]),
  );
}

// 【補足】stdout が TTY、CI 環境でない、TERM が 'dumb' でない、の全てを満たせば対話的端末。
// 引数の既定値で process の値を使い、テストでは任意の値を注入できるようにしている。
export function isInteractiveTerminal(
  stdoutIsTTY: boolean | undefined = process.stdout.isTTY,
  env: TerminalEnvironment = process.env,
): boolean {
  return (
    Boolean(stdoutIsTTY) &&
    !isCiEnvironment(env) &&
    env['TERM']?.toLowerCase() !== 'dumb'
  );
}

export function shouldUseVirtualViewport(
  useTerminalBuffer: boolean | undefined,
  screenReader: boolean,
  terminalInteractive: boolean,
): boolean {
  // The settings loader does not apply schema defaults, so keep this fallback
  // in sync with settingsSchema.ts's default for ui.useTerminalBuffer.
  // 設定ローダーはスキーマの既定値を適用しないので、このフォールバック値（true）は
  // settingsSchema.ts の ui.useTerminalBuffer の既定値と一致させておくこと。
  // 【補足】スクリーンリーダー利用時は仮想ビューポートを使わない（読み上げと相性が悪いため）。
  return terminalInteractive && (useTerminalBuffer ?? true) && !screenReader;
}
