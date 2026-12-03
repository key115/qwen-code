// 【補足】このファイルの役割: オーバーレイウィンドウのレンダラー（Chromium の描画プロセス）が
// クラッシュ・無応答・preload 失敗・ロード失敗したときに、少し待ってから自動復旧させる制御。
// packages/live-host/src/main/index.ts の app.whenReady() で OverlayRecoveryController が生成され、
// createOverlay() 内の webContents イベント（'render-process-gone' / 'unresponsive' /
// 'preload-error' / 'did-fail-load'）から handleFailure() が、'did-finish-load' から markReady() が、
// アプリ終了時（'before-quit'）に stop() が呼ばれる。復旧処理の本体は index.ts の recoverOverlay()
// （ウィンドウが壊れていれば作り直し、生きていれば reload）。

// 【補足】障害の種類を表す文字列リテラルのユニオン型（Java の enum に相当するが、実体はただの文字列）。
export type OverlayFailureReason =
  | 'renderer_process_gone'
  | 'renderer_unresponsive'
  | 'preload_failed'
  | 'renderer_load_failed';

// 【補足】「callback を delayMs 後に実行し、キャンセル関数を返す」関数の型。
// テストで setTimeout を差し替えられるようにするための注入ポイント（依存性注入）。
export type OverlayRecoveryScheduler = (
  callback: () => void,
  delayMs: number,
) => () => void;

// 【補足】障害検知から復旧を試みるまでの待ち時間。連続した障害イベントを 1 回の復旧にまとめる役割もある。
const OVERLAY_RECOVERY_DELAY_MS = 500;

// 【補足】既定のスケジューラ。timer.unref() により、このタイマーだけが残っていても
// Node.js/Electron のイベントループが終了をブロックされない。
const scheduleOverlayRecovery: OverlayRecoveryScheduler = (
  callback,
  delayMs,
) => {
  const timer = setTimeout(callback, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
};

// 【補足】'did-fail-load' のうち復旧対象とすべきものを判定する。
// サブフレームの失敗は無視し、メインフレームのみ対象。errorCode -3 は Chromium の ERR_ABORTED
// （reload などで読み込みが中断されただけ）なので障害扱いしない。
export function isRecoverableOverlayLoadFailure(
  errorCode: number,
  isMainFrame: boolean,
): boolean {
  return isMainFrame && errorCode !== -3;
}

// 【補足】復旧のスケジューリングを管理するクラス。
// - cancelRecovery: 予約済み復旧のキャンセル関数（undefined なら未予約）。
// - stopped: stop() 後は一切の処理をしない（終了処理中に再生成しないため）。
// constructor の `private readonly onFailure` のような引数はパラメータプロパティと呼ばれ、
// 宣言と代入を同時に行う TypeScript の省略記法（Java でいうフィールド宣言＋コンストラクタ代入）。
export class OverlayRecoveryController {
  private cancelRecovery: (() => void) | undefined;
  private stopped = false;

  constructor(
    private readonly onFailure: (reason: OverlayFailureReason) => void,
    private readonly onRecover: () => void,
    private readonly scheduler = scheduleOverlayRecovery,
  ) {}

  // 【補足】障害通知。onFailure（音声停止や状態リセット）は毎回即時に呼ぶが、復旧（onRecover）は
  // 既に予約済みなら追加で予約しない（多重 reload を防ぐデバウンス的な動き）。
  handleFailure(reason: OverlayFailureReason): void {
    if (this.stopped) return;
    this.onFailure(reason);
    if (this.cancelRecovery) return;
    this.cancelRecovery = this.scheduler(() => {
      this.cancelRecovery = undefined;
      if (!this.stopped) this.onRecover();
    }, OVERLAY_RECOVERY_DELAY_MS);
  }

  // 【補足】レンダラーの読み込みが正常完了したら、予約中の復旧は不要なので取り消す。
  markReady(): void {
    if (this.stopped) return;
    this.cancelScheduledRecovery();
  }

  // 【補足】アプリ終了時に呼ばれ、以後の障害通知・復旧を完全に無効化する。
  stop(): void {
    this.stopped = true;
    this.cancelScheduledRecovery();
  }

  private cancelScheduledRecovery(): void {
    this.cancelRecovery?.();
    this.cancelRecovery = undefined;
  }
}
