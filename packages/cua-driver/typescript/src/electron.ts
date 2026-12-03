// 【補足】このファイルの役割: `@qwen-code/cua-sdk/electron` サブパス（package.json の exports）の実体。
// Electron アプリのメインプロセスから macOS の権限（アクセシビリティ・画面収録）を要求・確認するための
// 薄いラッパーで、実処理は UniFFI 生成コード（./native/index.js → cua_driver_sdk.js、Rust 実装）に委譲する。
// 公開名は `MacOS...`（S 大文字）で、生成コード側の `MacOs...` 表記との互換のために別名を付けている。
// 利用例は packages/cua-driver/typescript/README.md、テストは test/electron-main.test.mjs。
// 【補足】`type MacOsPermissionStatus` は型だけの import（実行時には消える）。Java の import と違い、
// TypeScript では値と型の import を区別でき、`verbatimModuleSyntax` 下では型には `type` 指定が必要。
import {
  type MacOsPermissionStatus,
  openMacOsScreenRecordingSettings as openGeneratedSettings,
  requestMacOsPermissions as requestGeneratedPermissions,
} from './native/index.js';

/** Compatibility spelling retained for the Electron-specific entry point. （Electron 専用エントリポイント向けに残している互換用の綴り） */
export type MacOSPermissionStatus = MacOsPermissionStatus;

/** Call after Electron's app.whenReady(), from the Electron main process. （Electron の app.whenReady() 完了後に、メインプロセスから呼ぶこと） */
// 【補足】同期関数。Rust 側が権限ダイアログ等を出し、現在の権限状態（accessibility / screenRecording の真偽値）を返す。
// 【推測】whenReady() 前に呼ぶと AppKit の UI が初期化されておらず権限プロンプトが出せないため、この制約がある。
export const requestMacOSPermissions = (): MacOSPermissionStatus => {
  return requestGeneratedPermissions();
};

// 【補足】CUA（Computer Use Agent）の操作には「アクセシビリティ」と「画面収録」の両方が必要で、
// 両方が許可されているときだけ true を返す。
export const hasRequiredMacOSPermissions = (status: MacOSPermissionStatus): boolean =>
  status.accessibility && status.screenRecording;

// 【補足】macOS の「システム設定 > プライバシーとセキュリティ > 画面収録」を開く。
// 生成側の関数を Promise<void> を返す async 関数として公開している。
export const openMacOSScreenRecordingSettings = async (): Promise<void> =>
  openGeneratedSettings();
