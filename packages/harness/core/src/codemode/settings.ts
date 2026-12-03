/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CodeMode（モデルが JavaScript スクリプトを書いて
// 複数のツール呼び出しをまとめて実行する機能）の設定値の型と、
// 「この実行環境で使えるか」「設定から最終的にどの公開モードになるか」の判定を提供する。
// 主な呼び出し元: packages/harness/core/src/config/config.ts の
// getCodeModeExposure() / getCodeModeDefaultMode() / ツール登録処理。
// 型 CodeModeSetting / CodeModeExposure は prompts/*, tools/tool-exposure.ts,
// tools/tool-registry.ts などからも import される。

/** `codeMode.mode`: `off` hides the tool, `on` keeps direct tools, `only` routes supported tools through scripts. （設定 `codeMode.mode` の値: `off` はツールを隠す、`on` は通常の直接ツールも残す、`only` は対応ツールをスクリプト経由に寄せる） */
// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列で
// 実行時のオブジェクトは作られない。
export type CodeModeSetting = 'off' | 'on' | 'only';
// 【補足】Exclude<T, U> はユニオン型 T から U を取り除くユーティリティ型。
// ここでは 'on' | 'only'（＝CodeMode が有効なときの公開方法）になる。
export type CodeModeExposure = Exclude<CodeModeSetting, 'off'>;

// Match the desktop/server targets shipped by Node and Bun. HarmonyOS uses a
// separate runtime and remains excluded until its Worker/WASM path is supported.
//
// 日本語
// Node と Bun が提供するデスクトップ/サーバー向けターゲットに合わせる。HarmonyOS は
// 別ランタイムを使うため、その Worker/WASM 経路がサポートされるまで対象外とする。
// 【補足】CodeMode は Worker スレッド上で WASM 製の JS エンジン（QuickJS 系）を動かすため、
// OS/CPU アーキテクチャが限定される（runtime.ts / worker.ts 参照）。
export function isCodeModeSupported(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): boolean {
  return (
    ['darwin', 'linux', 'win32'].includes(platform) &&
    ['x64', 'arm64'].includes(arch) &&
    // Keep this literal read: release builds inline the OHOS flag via define.
    // このリテラルな読み取り形式を保つこと: リリースビルドはバンドラーの define で
    // OHOS フラグをインライン展開する（書き方を変えると置換されなくなる）。
    process.env['CLI_OHOS_BUILD'] !== 'true'
  );
}

// 【補足】設定オブジェクト（codeMode 設定）から実効モードを求める。
// mode 未指定なら defaultMode（リモート設定由来の既定値など）を使い、
// 'on' / 'only' ならそれを返し、'off' や不正値なら undefined（＝CodeMode 無効）を返す。
// settings は unknown 型で受け、`'mode' in settings` で型を絞り込んでから読む
// （ユーザー設定ファイル由来で形が保証されないため）。
export function resolveCodeModeExposure(
  settings: unknown,
  defaultMode: CodeModeSetting = 'off',
): CodeModeExposure | undefined {
  const mode =
    settings && typeof settings === 'object' && 'mode' in settings
      ? settings.mode
      : undefined;
  const effectiveMode = mode === undefined ? defaultMode : mode;
  return effectiveMode === 'on' || effectiveMode === 'only' ? effectiveMode : undefined;
}
