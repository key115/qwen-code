// 【補足】このファイルの役割: managed-mcp-messages.ts の「空の差し替え版（stub）」。
// vite.lib.config.ts が `--mode transcript`（エクスポート用の読み取り専用トランスクリプトのビルド）で
// 本体モジュールをこのファイルに置き換える。トランスクリプトはMCP 管理画面の UI を描画しないため、
// 文言を含めずバンドルサイズを抑える。export 名は本体と同一にしておく必要がある。
export const MANAGED_MCP_MESSAGES_EN = {};
export const MANAGED_MCP_MESSAGES_ZH = {};
export const MANAGED_MCP_MESSAGES_RU = {};
