// 【補足】このファイルの役割: 音声エンジン（src/preload/audio-engine.ts の HostAudioEngine）の
// 非同期操作を 1 本の Promise チェーンで直列化し、「世代（generation）」番号で古い操作を捨てる小さなクラス。
// HostAudioEngine の initialize() → activate()、各種操作 → runIfCurrent()、dispose() → deactivate() と対応する。
// テストは src/main/__tests__/audio-lifecycle.test.ts。
// 【補足】なぜ必要か: マイクや AudioContext の開閉は async で時間がかかるため、初期化中に破棄や再初期化が
// 来ると処理が交錯する。キューで順番に実行し、世代が変わった後の古い操作はスキップして競合を防ぐ。
export class HostAudioLifecycle {
  // 【補足】queue: 直前に積まれた操作の Promise（チェーンの末尾）。generation: activate/deactivate ごとに増える世代番号。
  private queue = Promise.resolve();
  private generation = 0;

  // 【補足】新しい世代を開始して operation を積む。旧世代向けに積まれた未実行の操作は実行時にスキップされる。
  activate(operation: () => Promise<void>): Promise<void> {
    const generation = ++this.generation;
    return this.enqueue(generation, operation);
  }

  // 【補足】現在の世代番号で operation を積む。実行までに activate/deactivate が挟まれば世代がずれてスキップされる。
  runIfCurrent(operation: () => Promise<void>): Promise<void> {
    return this.enqueue(this.generation, operation);
  }

  // 【補足】世代を進めて積まれている既存操作を無効化し、deactivateNow を「同期的に即時」実行したうえで、
  // cleanup は世代チェックなし（generation=undefined）で必ずキューの最後に実行する。
  deactivate(
    deactivateNow: () => void,
    cleanup: () => Promise<void>,
  ): Promise<void> {
    this.generation += 1;
    deactivateNow();
    return this.enqueue(undefined, cleanup);
  }

  // 【補足】キュー末尾に操作をつなぐ。前の操作が失敗しても `.catch(() => undefined)` でチェーンを切らさない。
  // 実行直前に世代を比較し、generation が undefined（cleanup）なら常に実行する。
  // 戻り値 pending は呼び出し元にはエラーを伝えるが、次の操作は前段の失敗に影響されない。
  private enqueue(
    generation: number | undefined,
    operation: () => Promise<void>,
  ): Promise<void> {
    const pending = this.queue
      .catch(() => undefined)
      .then(async () => {
        if (generation !== undefined && generation !== this.generation) return;
        await operation();
      });
    this.queue = pending;
    return pending;
  }
}
