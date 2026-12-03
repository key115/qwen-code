// 【補足】このファイルの役割: デーモン接続フェーズ（ConnectionPhase）に応じて、macOS ネイティブ機能
// （マイク／カメラ権限監視、グローバルショートカット、画面キャプチャ準備状態の監視など）を
// 有効化・無効化すべきかを判定する純粋関数。
// packages/live-host/src/main/index.ts の LiveDaemonConnection の onSnapshot コールバックから呼ばれ、
// activateNativeServices() / deactivateNativeServices() の実行可否を決める。
// 'connecting' はどちらにも該当しない（＝現状維持）点がポイントで、再接続中の一時的な状態で
// 権限監視やショートカット登録を無駄に作り直さないようにしている【推測】。
import type { ConnectionPhase } from './daemon-connection.ts';

// 【補足】ハンドシェイク完了（'ready'）時のみネイティブ機能を起動する。
export function shouldActivateNativeServices(phase: ConnectionPhase): boolean {
  return phase === 'ready';
}

// 【補足】切断・バージョン非互換・エラーのいずれかでネイティブ機能を停止する
// （デーモンが無い状態でマイクやショートカットを掴み続けないため、フェイルクローズ）。
export function shouldDeactivateNativeServices(
  phase: ConnectionPhase,
): boolean {
  return (
    phase === 'disconnected' || phase === 'incompatible' || phase === 'error'
  );
}
