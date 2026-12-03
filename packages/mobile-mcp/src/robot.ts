// 【補足】このファイルの役割: 端末操作の共通インターフェース Robot と、関連する型・例外を定義する。
// プラットフォームごとの実装:
//   - ./android.ts の AndroidRobot（adb 経由で Android 実機/エミュレーター）
//   - ./ios.ts の IosRobot（iOS 実機、go-ios + WebDriverAgent）
//   - ./mobile-device.ts の MobileDevice（mobilecli 経由。現状は iOS シミュレーターで使用）
//   - ./iphone-simulator.ts の Simctl（xcrun simctl + WebDriverAgent。旧来の iOS シミュレーター実装で、
//     現在は server.ts から生成されていない）
// ./server.ts の getRobotFromDevice() が deviceId から適切な実装を選び、各 MCP ツールは
// この Robot インターフェースだけを通して端末を操作する（Java のインターフェース + 実装クラスと同じ構図）。

// 【補足】画面サイズ。ScreenSize の scale は物理ピクセル / 論理ポイントの倍率（Retina なら 2 や 3）。
// server.ts はスクリーンショットを「幅 / scale」まで縮小して論理解像度に合わせる。
export interface Dimensions {
  width: number;
  height: number;
}

export interface ScreenSize extends Dimensions {
  scale: number;
}

export interface InstalledApp {
  packageName: string;
  appName: string;
}

// 【補足】文字列リテラルのユニオン型。Java の enum の代わりによく使われる（実行時は単なる文字列）。
export type SwipeDirection = 'up' | 'down' | 'left' | 'right';

export type Button =
  | 'HOME'
  | 'BACK'
  | 'VOLUME_UP'
  | 'VOLUME_DOWN'
  | 'ENTER'
  | 'DPAD_CENTER'
  | 'DPAD_UP'
  | 'DPAD_DOWN'
  | 'DPAD_LEFT'
  | 'DPAD_RIGHT';

// 【補足】画面上の UI 要素（アクセシビリティツリー / UIAutomator の要素）。mobile_list_elements_on_screen の
// 結果として JSON でモデルに返され、モデルは rect の中心座標をタップ位置に使う。
export interface ScreenElementRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenElement {
  type: string;
  label?: string;
  text?: string;
  name?: string;
  value?: string;
  identifier?: string;
  rect: ScreenElementRect;

  // currently only on android tv
  // 現状は Android TV でのみ設定される（D-pad 操作でどの要素にフォーカスがあるかを示す）
  focused?: boolean;
}

// 【補足】「ユーザー/モデルが対処できる」エラー（端末が見つからない、未対応のボタン等）。
// server.ts の tool() ラッパーはこの例外を isError なしの通常テキスト
// （"<message>. Please fix the issue and try again."）として返し、モデルに修正・再試行を促す。
// それ以外の例外は isError: true の「本当の失敗」として扱われる。
export class ActionableError extends Error {
  constructor(message: string) {
    super(message);
  }
}

// 【補足】アプリインストールのオプション。各フラグは adb install のオプションに対応する（主に Android 用）。
export interface InstallOptions {
  /** -r: replace existing application (default true for backward compatibility) （既存アプリを置き換える。後方互換のため既定は true） */
  replace?: boolean;
  /** -g: grant all runtime permissions on install （インストール時に全ランタイム権限を付与する） */
  grantPermissions?: boolean;
  /** -d: allow version code downgrade （バージョンコードのダウングレードを許可する） */
  allowDowngrade?: boolean;
  /** -t: allow test APKs （テスト用 APK を許可する） */
  allowTest?: boolean;
}

export type Orientation = 'portrait' | 'landscape';

// 【補足】端末操作の抽象。すべて非同期（Promise を返す）で、実装は外部コマンド（adb / go-ios /
// mobilecli / simctl）や WebDriverAgent への HTTP 通信で処理する。座標はピクセル（iOS はポイント）単位。
export interface Robot {
  /**
   * Get the screen size of the device in pixels.
   * （端末の画面サイズをピクセル単位で取得する）
   */
  getScreenSize(): Promise<ScreenSize>;

  /**
   * Swipe in a direction.
   * （指定方向にスワイプする。開始位置は画面中央付近で実装ごとに決まる）
   */
  swipe(direction: SwipeDirection): Promise<void>;

  /**
   * Swipe from a specific coordinate in a direction.
   * （指定座標から指定方向にスワイプする。distance 省略時は実装ごとの既定距離）
   */
  swipeFromCoordinate(
    x: number,
    y: number,
    direction: SwipeDirection,
    distance?: number,
  ): Promise<void>;

  /**
   * Get a screenshot of the screen. Returns a Buffer that contains
   * a PNG image of the screen. Will be same dimensions as getScreenSize().
   *
   * 日本語
   * 画面のスクリーンショットを取得する。画面の PNG 画像を含む Buffer を返す。
   * サイズは getScreenSize() と同じになる。
   */
  getScreenshot(): Promise<Buffer>;

  /**
   * List all installed apps on the device. Returns an array of package names (or
   * bundle identifiers in iOS) for all installed apps.
   *
   * 日本語
   * 端末にインストールされている全アプリを一覧する。各アプリのパッケージ名
   * （iOS ではバンドル ID）の配列を返す。
   * 【補足】実際の戻り値はパッケージ名と表示名の組（InstalledApp）の配列。
   */
  listApps(): Promise<InstalledApp[]>;

  /**
   * Launch an app.
   * （アプリを起動する。locale を指定できる実装もある）
   */
  launchApp(packageName: string, locale?: string): Promise<void>;

  /**
   * Terminate an app. If app was already terminated (or non existent) then this
   * is a no-op.
   *
   * 日本語
   * アプリを終了する。既に終了している（または存在しない）場合は何もしない。
   */
  terminateApp(packageName: string): Promise<void>;

  /**
   * Install an app on the device from a file path.
   * （ファイルパスからアプリを端末にインストールする）
   */
  installApp(path: string, options?: InstallOptions): Promise<void>;

  /**
   * Uninstall an app from the device.
   * （端末からアプリをアンインストールする）
   */
  uninstallApp(bundleId: string): Promise<void>;

  /**
   * Open a URL in the device's web browser. Can be an https:// url, or a
   * custom scheme (e.g. "myapp://").
   *
   * 日本語
   * 端末の Web ブラウザで URL を開く。https:// の URL、またはカスタムスキーム
   * （例: "myapp://"）を指定できる。
   */
  openUrl(url: string): Promise<void>;

  /**
   * Send keys to the device, simulating keyboard input.
   * （キーボード入力を模擬して端末に文字を送る）
   */
  sendKeys(text: string): Promise<void>;

  /**
   * Press a button on the device, simulating a physical button press.
   * （物理ボタンの押下を模擬して端末のボタンを押す）
   */
  pressButton(button: Button): Promise<void>;

  /**
   * Tap on a specific coordinate on the screen.
   * （画面上の指定座標をタップする）
   */
  tap(x: number, y: number): Promise<void>;

  /**
   * Tap on a specific coordinate on the screen.
   * （画面上の指定座標をタップする）
   * 【注意: 実装との差異】説明文は tap と同じだが、実際はダブルタップ（2 回連続タップ）を行うメソッド。
   */
  doubleTap(x: number, y: number): Promise<void>;

  /**
   * Long press on a specific coordinate on the screen.
   * @param x - The x coordinate to long press
   * @param y - The y coordinate to long press
   * @param duration - Duration of the long press in milliseconds
   *
   * 日本語
   * 画面上の指定座標を長押しする。
   * x: 長押しする x 座標、y: 長押しする y 座標、duration: 長押しの時間（ミリ秒）。
   */
  longPress(x: number, y: number, duration: number): Promise<void>;

  /**
   * Get all elements on the screen. Works only on native apps (not webviews). Will
   * return a filtered list of elements that make sense to interact with.
   *
   * 日本語
   * 画面上の全要素を取得する。ネイティブアプリでのみ動作する（WebView 内は不可）。
   * 操作対象として意味のある要素だけに絞り込んだ一覧を返す。
   */
  getElementsOnScreen(): Promise<ScreenElement[]>;

  /**
   * Change the screen orientation of the device.
   * @param orientation The desired orientation ("portrait" or "landscape")
   *
   * 日本語
   * 端末の画面の向きを変更する。orientation: 希望する向き（"portrait" = 縦 / "landscape" = 横）。
   */
  setOrientation(orientation: Orientation): Promise<void>;

  /**
   * Get the current screen orientation.
   * （現在の画面の向きを取得する）
   */
  getOrientation(): Promise<Orientation>;
}
