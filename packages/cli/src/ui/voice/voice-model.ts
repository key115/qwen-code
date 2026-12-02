// 【補足】このファイルの役割: services/voice-model.ts（モデルの転送方式（VoiceTransport）の判定や、音声入力に使える/選べるモデルかの判定など）を再エクスポートする窓口。
// ui/components/ModelDialog.tsx、ui/commands/modelCommand.ts、ui/opentui/dialog-data.ts から import される。
// `export * from` は ESM 構文で、対象モジュールの名前付きエクスポートをすべて転送する（default は対象外）。
export * from '../../services/voice-model.js';
