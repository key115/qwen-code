// 【補足】このファイルの役割: macOS ネイティブアドオン（qwen-live-appshot.node。ソースは
// packages/live-host/src/native/appshot.mm、scripts/build.mjs でビルド）を遅延ロードし、その API の型を定義する。
// アドオンは「前面アプリのウィンドウのスクリーンショット＋アクセシビリティテキスト（appshot）」の取得、
// ディスプレイ一覧・ディスプレイ単位のキャプチャ、アクセシビリティ／画面収録権限の確認・要求を提供する。
// 主な利用者: appshot-capture.ts の AppshotCaptureService と appshot-readiness.ts の
// AppshotReadinessMonitor（どちらもテスト用に loadNativeAppshot を差し替え可能な引数で受け取る）。
import { createRequire } from 'node:module';
import { join } from 'node:path';

// 【補足】macOS のプライバシー権限状態（アクセシビリティ／画面収録が許可されているか）。
export type NativeAppshotPermissions = {
  accessibility: boolean;
  screenRecording: boolean;
};

// 【補足】前面ウィンドウのキャプチャ結果。screenshot は PNG バイト列、accessibilityText は
// アクセシビリティ API から取得したウィンドウ内テキスト（LLM に画面の文脈を渡すために使う）。
export type NativeAppshotCapture = {
  appName: string;
  bundleIdentifier?: string;
  windowTitle?: string;
  windowId: number;
  accessibilityText: string;
  screenshot: Uint8Array;
};

// 【補足】接続中ディスプレイの情報（設定パネルのディスプレイ選択に使われる）。
export type NativeDisplay = {
  id: string;
  name: string;
  width: number;
  height: number;
  primary: boolean;
};

export type NativeDisplayCapture = {
  displayId: string;
  screenshot: Uint8Array;
};

// 【補足】ネイティブアドオンが公開する関数群のインターフェース。キャプチャ系は非同期（Promise）、
// 権限確認・ディスプレイ列挙は同期呼び出し。
export type NativeAppshot = {
  getPermissionState: () => NativeAppshotPermissions;
  requestAccessibility: () => boolean;
  requestScreenRecording: () => boolean;
  captureAppshot: () => Promise<NativeAppshotCapture>;
  listDisplays: () => NativeDisplay[];
  captureDisplay: (displayId: string) => Promise<NativeDisplayCapture>;
};

// 【補足】ロード済みアドオンのキャッシュ（一度だけ require するシングルトン）。
let loaded: NativeAppshot | undefined;
// 【補足】このモジュールの置き場所。esbuild で CommonJS（dist/main.cjs）にバンドルされた実行時は
// __dirname が使えるが、ESM のまま tsx 等でテスト実行される場合は __dirname が無いので
// process.cwd()/src/main を代用する。
// createRequire() は ESM から CommonJS の require を作る Node.js API で、.node ネイティブ
// アドオンや electron を require で読み込むために使う。
const moduleDirectory =
  typeof __dirname === 'string'
    ? __dirname
    : join(process.cwd(), 'src', 'main');
const require = createRequire(join(moduleDirectory, 'main.cjs'));

// 【補足】アドオンのパスを決める。パッケージ済みアプリ（electron-builder で .app 化）なら
// Resources/native 配下、開発時はビルド出力ディレクトリ（dist）直下の native 配下を参照する。
// electron は関数内で遅延 require しているため、このモジュールを import しただけでは Electron は読み込まれない。
function addonPath(): string {
  const { app } = require('electron') as typeof import('electron');
  return app.isPackaged
    ? join(process.resourcesPath, 'native', 'qwen-live-appshot.node')
    : join(moduleDirectory, 'native', 'qwen-live-appshot.node');
}

// 【補足】初回呼び出し時にアドオンを読み込み、以降はキャッシュを返す。読み込み失敗時は例外が
// そのまま呼び出し元（AppshotCaptureService / AppshotReadinessMonitor）へ伝播する。
export function loadNativeAppshot(): NativeAppshot {
  if (loaded) return loaded;
  loaded = require(addonPath()) as NativeAppshot;
  return loaded;
}
