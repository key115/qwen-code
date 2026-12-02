// 【補足】このファイルの役割: managed-lifecycle-messages.ts の「空の差し替え版（stub）」。
// vite.lib.config.ts が `--mode transcript`（エクスポート用の読み取り専用トランスクリプトのビルド）で
// 本体モジュールをこのファイルに置き換える。トランスクリプトはセッションのライフサイクル操作（閉じる/アーカイブ/削除/エクスポート）の UI を描画しないため、
// 文言を含めずバンドルサイズを抑える。export 名は本体と同一にしておく必要がある。
export const MANAGED_LIFECYCLE_MESSAGES_EN = {};
export const MANAGED_LIFECYCLE_MESSAGES_ZH = {};
export const MANAGED_LIFECYCLE_MESSAGES_RU = {};
