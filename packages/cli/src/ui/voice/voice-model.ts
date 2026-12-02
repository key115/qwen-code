// 【補足】このファイルの役割: services/voice-model.ts（音声認識モデルの選択・既定値などの定義）を再エクスポートする窓口。
// ui/components/ModelDialog.tsx、ui/commands/modelCommand.ts、ui/opentui/dialog-data.ts から import される。
// `export * from` は ESM 構文で、対象モジュールの名前付きエクスポートをすべて転送する（default は対象外）。
export * from '../../services/voice-model.js';
