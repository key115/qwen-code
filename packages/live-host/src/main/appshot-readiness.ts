// 【補足】このファイルの役割: Appshot（前面ウィンドウのスクリーンショット＋アクセシビリティテキスト）を使えるかどうか、
// つまり macOS のアクセシビリティ権限と画面収録権限の状態を監視し、変化したときだけコールバックへ通知する。
// - src/main/index.ts で new AppshotReadinessMonitor(...) され、コールバックで permissions / selfChecks.appshot を更新し、
//   準備状態が失われたら Live を止め（failClosedForReadinessLoss）、変化があればデーモンへ再接続して状態を伝える。
// - index.ts は権限変化が起こりうるタイミング（設定画面の表示、画面ソースのキャプチャ前など）で refresh() を呼ぶ。
// - `import type` は型だけを読み込む ESM 構文で、実行時のコードには残らない。
import type { PermissionState } from '../shared/protocol.ts';
import { loadNativeAppshot, type NativeAppshot } from './native-appshot.ts';

// 【補足】各権限の状態と、両方の権限が揃って Appshot が使えるか（appshot）をまとめた値。
export type AppshotReadiness = {
  accessibility: PermissionState;
  screenRecording: PermissionState;
  appshot: boolean;
};

// 【補足】未開始・ネイティブアドオンの読み込み失敗時に使う「未確定」状態。
const EMPTY_READINESS: AppshotReadiness = {
  accessibility: 'not_determined',
  screenRecording: 'not_determined',
  appshot: false,
};

function permission(value: boolean): PermissionState {
  return value ? 'granted' : 'denied';
}

// 【補足】lastState は直前に通知した状態の JSON 文字列。同じ状態の重複通知を避けるために比較する。
// native はテストでネイティブアドオンを差し替えるための引数（既定は loadNativeAppshot）。
export class AppshotReadinessMonitor {
  private started = false;
  private lastState = '';

  constructor(
    private readonly onState: (state: AppshotReadiness) => void,
    private readonly native: () => NativeAppshot = loadNativeAppshot,
  ) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    this.refresh();
  }

  // 【補足】lastState を消すので、次に start() したときは同じ状態でも必ず 1 回通知される。
  stop(): void {
    this.started = false;
    this.lastState = '';
  }

  // 【補足】ネイティブ経由で macOS の権限要求（システム設定への誘導など）を出し、直後に状態を読み直す。
  // 要求に失敗しても例外は握りつぶす（状態の読み直しで結果が反映されるため【推測】）。
  requestPermission(kind: 'accessibility' | 'screenRecording'): void {
    if (!this.started) return;
    try {
      const native = this.native();
      if (kind === 'accessibility') native.requestAccessibility();
      else native.requestScreenRecording();
    } catch {}
    this.refresh();
  }

  // 【補足】権限状態を同期的に読み取り、前回と変わっていれば onState へコピーを渡す。
  // ネイティブ呼び出しが例外を投げた場合は EMPTY_READINESS（未確定・Appshot 不可）として扱う。
  refresh(): void {
    if (!this.started) return;
    let state = EMPTY_READINESS;
    try {
      const permissions = this.native().getPermissionState();
      state = {
        accessibility: permission(permissions.accessibility),
        screenRecording: permission(permissions.screenRecording),
        appshot: permissions.accessibility && permissions.screenRecording,
      };
    } catch {
      state = EMPTY_READINESS;
    }
    const serialized = JSON.stringify(state);
    if (serialized === this.lastState) return;
    this.lastState = serialized;
    this.onState({ ...state });
  }
}
