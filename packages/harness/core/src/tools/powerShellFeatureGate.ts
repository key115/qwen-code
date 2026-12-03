/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: シェル系ツールとして Bash ツールと PowerShell ツールの
// どちらを LLM に公開するか、既定のシェルはどちらかを決める「機能ゲート（feature gate）」。
// 判断材料は OS、環境変数による上書き、Git Bash の有無、QCS（リモート設定サービス）の値。
// config/config.ts がツールレジストリ構築時に resolveShellCapabilitySnapshot() を呼び、
// 結果を Promise としてキャッシュする（`??=` で初回のみ計算）。

import { isPowerShellToolQcsEnabled } from '../config-service/features/powerShellTool.js';
import { getPlatform } from '../utils/platform.js';
import { probeGitBashPathSync } from '../utils/windowsPaths.js';
import { BRAND_FIXED_ENV_PREFIX } from '../config/brand.js';

// 【補足】PowerShell ツールの有効/無効を強制する環境変数名（ブランドごとの接頭辞 + USE_POWERSHELL_TOOL）。
export const ENV_USE_POWERSHELL_TOOL = `${BRAND_FIXED_ENV_PREFIX}USE_POWERSHELL_TOOL`;

// 【補足】環境変数による上書き値。true=強制有効、false=強制無効、undefined=上書きなし（既定の判定に従う）。
export type PowerShellToolOverride = true | false | undefined;

// 【補足】判定結果。exposeBash/exposePowerShell は各ツールを LLM に公開するか、
// defaultShell は既定で使うシェル（null は該当なし）。
export type ShellCapabilityDecision = {
  exposeBash: boolean;
  exposePowerShell: boolean;
  defaultShell: 'bash' | 'powershell' | null;
};

// 【補足】判定結果に、判定の根拠となった入力値（OS・Git Bash 有無・上書き値・QCS 値）を足したもの。
// `A & {...}` は交差型（intersection type）で、両方のプロパティを併せ持つ型になる。
// `ReturnType<typeof getPlatform>` は関数 getPlatform の戻り値の型を取り出す書き方。
export type ShellCapabilitySnapshot = ShellCapabilityDecision & {
  platform: ReturnType<typeof getPlatform>;
  hasGitBash: boolean;
  override: PowerShellToolOverride;
  qcsEnabled: boolean;
};

// 【補足】環境変数の文字列を真偽値に解釈する。'1'/'true'/'yes'/'on' は true、
// '0'/'false'/'no'/'off' は false、未設定・空・それ以外の値は undefined（上書きなし）。
// `value == null` は null と undefined の両方に一致する（== を使う数少ない定番パターン）。
export function parsePowerShellToolOverride(
  value: string | undefined,
): PowerShellToolOverride {
  if (value == null || value.trim() === '') return undefined;
  switch (value.trim().toLowerCase()) {
    case '1':
    case 'true':
    case 'yes':
    case 'on':
      return true;
    case '0':
    case 'false':
    case 'no':
    case 'off':
      return false;
    default:
      return undefined;
  }
}

// 【補足】入力から公開するツールを決める純粋関数（テストしやすいよう副作用なし）。
// - Windows 以外: Bash は常に公開し既定。PowerShell は環境変数で明示的に有効化された場合のみ追加公開。
// - Windows: PowerShell の公開は「上書き値があればそれ、無ければ QCS の値」。
//   Bash は Git Bash がある場合、または PowerShell を公開しない場合に公開する。
//   Bash を公開するなら既定は bash、しない場合のみ powershell。
//   例: Git Bash なし + PowerShell 有効 → Bash 非公開・既定 powershell。
export function resolveShellCapabilityDecision(input: {
  platform: ReturnType<typeof getPlatform>;
  override: PowerShellToolOverride;
  hasGitBash: boolean;
  qcsEnabled: boolean;
}): ShellCapabilityDecision {
  if (input.platform !== 'windows') {
    return {
      exposeBash: true,
      exposePowerShell: input.override === true,
      defaultShell: 'bash',
    };
  }

  const exposePowerShell = input.override ?? input.qcsEnabled;
  // Disabling the new tool restores the original Bash preparation/execution
  // path, even when Git Bash has not finished installing yet.
  // 新しい（PowerShell）ツールを無効にした場合は、Git Bash のインストールがまだ終わっていなくても、
  // 従来の Bash 準備/実行経路に戻す。
  const exposeBash = input.hasGitBash || !exposePowerShell;
  return {
    exposeBash,
    exposePowerShell,
    defaultShell: exposeBash ? 'bash' : 'powershell',
  };
}

/**
 * Resolves one coherent capability snapshot for a tool-registry rebuild.
 * QCS controls every Windows entrypoint unless explicitly overridden.
 *
 * 日本語
 * ツールレジストリの再構築 1 回分について、一貫した（途中で変わらない）判定スナップショットを作る。
 * 明示的に上書きされない限り、Windows のすべての入口（エントリポイント）は QCS の設定に従う。
 * 【補足】手順: 1. OS 判定 2. 環境変数の上書き値を解釈 3. Windows なら Git Bash の存在を同期的に確認
 * （Windows 以外は常に true 扱い）4. Windows かつ上書きなしの場合だけ QCS を参照
 * 5. resolveShellCapabilityDecision() で判定し、入力値と合わせて返す。
 * 【補足】async だが内部で await はしていない。呼び出し側（config.ts）が Promise として扱うための形。
 */
export async function resolveShellCapabilitySnapshot(): Promise<ShellCapabilitySnapshot> {
  const platform = getPlatform();
  const override = parsePowerShellToolOverride(
    process.env[ENV_USE_POWERSHELL_TOOL],
  );
  const hasGitBash =
    platform === 'windows' ? probeGitBashPathSync() !== null : true;

  const qcsEnabled =
    platform === 'windows' && override === undefined
      ? isPowerShellToolQcsEnabled()
      : false;
  const decision = resolveShellCapabilityDecision({
    platform,
    override,
    hasGitBash,
    qcsEnabled,
  });
  return {
    platform,
    hasGitBash,
    override,
    qcsEnabled,
    ...decision,
  };
}
