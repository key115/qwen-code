// 【補足】このファイルの役割: Live の開始/停止を切り替える macOS のグローバルショートカット（既定は Command+E）の登録を管理する。
// - src/main/index.ts で new LiveGlobalShortcut(globalShortcut, toggleLive, onState) として作られる。backend には
//   Electron の globalShortcut モジュールを渡す（テストではモックに差し替える）。
// - デーモンから受け取った設定（index.ts の shortcut.replace(status.shortcut)）や設定画面からの変更で replace() が呼ばれる。
// - onState で通知される healthy は index.ts の selfChecks.globalShortcut に反映され、false なら Live を安全側に停止する。
import { liveMessage } from '@qwen-code/qwen-live/i18n';

// 【補足】ショートカット登録の実装を抽象化した型（Electron の globalShortcut と同じ形）。register は登録できたら true を返す。
export type GlobalShortcutBackend = {
  register: (accelerator: string, callback: () => void) => boolean;
  unregister: (accelerator: string) => void;
};

// 【補足】accelerator はショートカット文字列（Electron の Accelerator 形式。例: 'Command+E'）、healthy は登録が有効か、
// error は失敗理由（ローカライズ済みメッセージ）。
export type GlobalShortcutState = {
  accelerator?: string;
  healthy: boolean;
  error?: string;
};

export class LiveGlobalShortcut {
  private accelerator: string | undefined;
  private healthy = false;

  constructor(
    private readonly backend: GlobalShortcutBackend,
    private readonly onToggle: () => void,
    private readonly onState: (state: GlobalShortcutState) => void,
  ) {}

  // 【補足】ショートカットを新しいものに置き換える。処理の流れ:
  // 1. 既に同じショートカットが有効なら何もしない（通知もしない）
  // 2. 空文字は「ショートカットなし」: 現在の登録を解除し、healthy: true として通知する
  // 3. 新しいショートカットを先に登録してみる。例外なら不正な形式、false なら他アプリが使用中とみなす
  //    - 失敗時は古いショートカットを残す。直前が正常だった場合は通知せず（古い登録が生きているため）、失敗状態を戻り値で返すだけにする
  // 4. 成功したら古いショートカットを解除してから healthy: true を通知する
  // 「先に新規登録、成功後に旧登録を解除」の順にすることで、失敗してもショートカットが無い状態にならない。
  replace(accelerator: string): GlobalShortcutState {
    if (this.healthy && accelerator === (this.accelerator ?? '')) {
      return { accelerator, healthy: true };
    }
    if (accelerator === '') {
      this.unregisterCurrent();
      return this.publish({ accelerator, healthy: true });
    }
    const previous = this.accelerator;
    const previousHealthy = this.healthy;
    let registered = false;
    let invalid = false;
    try {
      registered = this.backend.register(accelerator, this.onToggle);
    } catch {
      invalid = true;
    }
    if (!registered) {
      const state = {
        accelerator,
        healthy: false,
        error: invalid
          ? liveMessage('host.error.shortcutInvalid')
          : liveMessage('host.error.shortcutInUse'),
      };
      if (!previousHealthy) this.publish(state);
      return state;
    }
    this.accelerator = accelerator;
    this.healthy = true;
    if (previous && previous !== accelerator) this.unregister(previous);
    return this.publish({ accelerator, healthy: true });
  }

  // 【補足】登録を解除し、何か登録されていた（または有効だった）場合だけ healthy: false を通知する。
  stop(): void {
    const wasRegistered = Boolean(this.accelerator) || this.healthy;
    this.unregisterCurrent();
    if (wasRegistered) this.publish({ healthy: false });
  }

  private unregisterCurrent(): void {
    if (this.accelerator) this.unregister(this.accelerator);
    this.accelerator = undefined;
    this.healthy = false;
  }

  private unregister(accelerator: string): void {
    try {
      this.backend.unregister(accelerator);
    } catch {
      // A failed unregister must not leave the shortcut marked healthy.
      // 解除に失敗しても、ショートカットが有効なまま扱われてはならない（例外を握りつぶし、呼び出し側が状態を更新する）。
    }
  }

  // 【補足】healthy を内部状態に反映してから onState で通知し、同じ値を返す。
  private publish(state: GlobalShortcutState): GlobalShortcutState {
    this.healthy = state.healthy;
    this.onState(state);
    return state;
  }
}
