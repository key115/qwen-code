// 【補足】このファイルの役割: packages/core/src/extension ディレクトリのバレル（barrel）ファイル。
// 拡張機能（extension）関連の公開 API をまとめて再エクスポートする。
// `export * from` は Java にない構文で、別モジュールの公開シンボルをすべてこのモジュール経由で
// 公開する。ESM なので import パスには実行時の拡張子 `.js` を付ける（ソースは .ts でもよい）。
// ここに載っていないモジュール（managed-package.ts など）は個別パスで import される。
export * from './extensionManager.js';
export * from './i18n.js';
export * from './variables.js';
export * from './github.js';
export * from './extensionSettings.js';
export * from './extension-git-credentials.js';
export * from './marketplace.js';
export * from './sourceRegistry.js';
export * from './extensionPreferences.js';
export * from './npm.js';
export * from './claude-converter.js';
export * from './redaction.js';
export * from './extension-store.js';
