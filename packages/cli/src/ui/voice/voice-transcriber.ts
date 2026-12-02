// 【補足】このファイルの役割: services/voice-transcriber.ts（録音音声を文字起こしする処理）を再エクスポートする窓口。
// ui/hooks/use-prompt-voice-input.ts から import され、テスト（ui/opentui/voice-input-parity.test.tsx）は
// このパスを vi.mock() で差し替える。UI 層からの参照先を 1 か所に固定しておくことでモックしやすくしている。
export * from '../../services/voice-transcriber.js';
