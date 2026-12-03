// 【補足】このファイルの役割: 外部 CLI「mobilecli」を通じて端末を操作する Robot 実装 MobileDevice。
// 各操作は `mobilecli <サブコマンド> ... --device <id>` の同期実行に変換され、JSON 出力を解析して返す。
// ./server.ts の getRobotFromDevice() で、iOS 実機・Android に該当しない iOS シミュレーターに対して
// new MobileDevice(deviceId) として生成される（コメントによれば将来は全端末種別をこれに置き換える予定）。
// メソッドは async だが中身は同期実行（execFileSync）なので、実行中はイベントループがブロックされる。
import { Mobilecli } from './mobilecli';
import {
  Button,
  InstalledApp,
  InstallOptions,
  Orientation,
  Robot,
  ScreenElement,
  ScreenSize,
  SwipeDirection,
} from './robot';

// 【補足】以下 *Response は mobilecli の JSON 出力の形を表す内部専用の型（export されない）。
interface InstalledAppsResponse {
  status: 'ok';
  data: Array<{
    packageName: string;
    appName?: string; // ios （iOS のみ）
    version?: string; // ios （iOS のみ）
  }>;
}

interface DeviceInfoResponse {
  status: 'ok';
  data: {
    device: {
      id: string;
      name: string;
      platform: string;
      type: string;
      version: string;
      state: string;
      screenSize?: {
        width: number;
        height: number;
        scale: number;
      };
    };
  };
}

interface UIElementResponse {
  type: string;
  label?: string;
  text?: string;
  name?: string;
  value?: string;
  identifier?: string;
  rect: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  focused?: boolean;
}

interface DumpUIResponse {
  status: 'ok';
  data: {
    elements: UIElementResponse[];
  };
}

interface OrientationResponse {
  status: 'ok';
  data: {
    orientation: Orientation;
  };
}

export class MobileDevice implements Robot {
  private mobilecli: Mobilecli;

  public constructor(private deviceId: string) {
    this.mobilecli = new Mobilecli();
  }

  // 【補足】すべての端末コマンドに `--device <id>` を付けて実行する共通ヘルパー。
  // `[...args, x]` はスプレッド構文で、元配列を変更せず新しい配列を作る。
  private runCommand(args: string[]): string {
    const fullArgs = [...args, '--device', this.deviceId];
    return this.mobilecli.executeCommand(fullArgs);
  }

  // 【補足】`device info` の screenSize を返す。取得できない場合は 0x0（scale 1）を返すので、
  // 呼び出し側（server.ts）で不正値として扱われうる。
  public async getScreenSize(): Promise<ScreenSize> {
    const response = JSON.parse(
      this.runCommand(['device', 'info']),
    ) as DeviceInfoResponse;
    if (response.data.device.screenSize) {
      return response.data.device.screenSize;
    }
    return { width: 0, height: 0, scale: 1.0 };
  }

  // 【補足】画面中央を中心に、指定方向へ 400px スワイプする。'up' は指を下から上へ動かす
  // （＝コンテンツは上にスクロールし、下の内容が見える）。
  public async swipe(direction: SwipeDirection): Promise<void> {
    const screenSize = await this.getScreenSize();
    const centerX = Math.floor(screenSize.width / 2);
    const centerY = Math.floor(screenSize.height / 2);
    const distance = 400; // Default distance in pixels （既定の距離。ピクセル単位）

    let startX = centerX;
    let startY = centerY;
    let endX = centerX;
    let endY = centerY;

    switch (direction) {
      case 'up':
        startY = centerY + distance / 2;
        endY = centerY - distance / 2;
        break;
      case 'down':
        startY = centerY - distance / 2;
        endY = centerY + distance / 2;
        break;
      case 'left':
        startX = centerX + distance / 2;
        endX = centerX - distance / 2;
        break;
      case 'right':
        startX = centerX - distance / 2;
        endX = centerX + distance / 2;
        break;
    }

    this.runCommand(['io', 'swipe', `${startX},${startY},${endX},${endY}`]);
  }

  // 【補足】(x, y) から指定方向へ distance（省略時 400）だけスワイプする。`||` なので distance=0 も 400 扱い。
  public async swipeFromCoordinate(
    x: number,
    y: number,
    direction: SwipeDirection,
    distance?: number,
  ): Promise<void> {
    const swipeDistance = distance || 400;
    let endX = x;
    let endY = y;

    switch (direction) {
      case 'up':
        endY = y - swipeDistance;
        break;
      case 'down':
        endY = y + swipeDistance;
        break;
      case 'left':
        endX = x - swipeDistance;
        break;
      case 'right':
        endX = x + swipeDistance;
        break;
    }

    this.runCommand(['io', 'swipe', `${x},${y},${endX},${endY}`]);
  }

  // 【補足】`--output -` で PNG を標準出力に書かせ、バイナリ（Buffer）として受け取る。
  public async getScreenshot(): Promise<Buffer> {
    const fullArgs = [
      'screenshot',
      '--device',
      this.deviceId,
      '--format',
      'png',
      '--output',
      '-',
    ];
    return this.mobilecli.executeCommandBuffer(fullArgs);
  }

  // 【補足】表示名が無い（Android 等）場合はパッケージ名を表示名として使う。
  public async listApps(): Promise<InstalledApp[]> {
    const response = JSON.parse(
      this.runCommand(['apps', 'list']),
    ) as InstalledAppsResponse;
    return response.data.map((app) => ({
      appName: app.appName || app.packageName,
      packageName: app.packageName,
    })) as InstalledApp[];
  }

  public async launchApp(packageName: string, locale?: string): Promise<void> {
    const args = ['apps', 'launch', packageName];
    if (locale) {
      args.push('--locale', locale);
    }

    this.runCommand(args);
  }

  public async terminateApp(packageName: string): Promise<void> {
    this.runCommand(['apps', 'terminate', packageName]);
  }

  // 【補足】InstallOptions（adb 用のフラグ）は mobilecli では使わないため無視する（先頭の _ は未使用引数の慣習）。
  public async installApp(
    path: string,
    _options?: InstallOptions,
  ): Promise<void> {
    this.runCommand(['apps', 'install', path]);
  }

  public async uninstallApp(bundleId: string): Promise<void> {
    this.runCommand(['apps', 'uninstall', bundleId]);
  }

  public async openUrl(url: string): Promise<void> {
    this.runCommand(['url', url]);
  }

  public async sendKeys(text: string): Promise<void> {
    this.runCommand(['io', 'text', text]);
  }

  public async pressButton(button: Button): Promise<void> {
    this.runCommand(['io', 'button', button]);
  }

  public async tap(x: number, y: number): Promise<void> {
    this.runCommand(['io', 'tap', `${x},${y}`]);
  }

  public async doubleTap(x: number, y: number): Promise<void> {
    // TODO: should move into mobilecli itself as "io doubletap"
    // TODO: mobilecli 自体に "io doubletap" として移すべき（現状はタップを 2 回連続で送って代用している）
    await this.tap(x, y);
    await this.tap(x, y);
  }

  public async longPress(
    x: number,
    y: number,
    duration: number,
  ): Promise<void> {
    this.runCommand([
      'io',
      'longpress',
      `${x},${y}`,
      '--duration',
      `${duration}`,
    ]);
  }

  // 【補足】`dump ui` の UI ツリー（平坦化済みの要素一覧）を ScreenElement に詰め替える。
  // ここでは絞り込み（フィルタ）は行わず、mobilecli が返した要素をそのまま返す。
  public async getElementsOnScreen(): Promise<ScreenElement[]> {
    const response = JSON.parse(
      this.runCommand(['dump', 'ui']),
    ) as DumpUIResponse;
    return response.data.elements.map((element) => ({
      type: element.type,
      label: element.label,
      text: element.text,
      name: element.name,
      value: element.value,
      identifier: element.identifier,
      rect: element.rect,
      focused: element.focused,
    }));
  }

  public async setOrientation(orientation: Orientation): Promise<void> {
    this.runCommand(['device', 'orientation', 'set', orientation]);
  }

  public async getOrientation(): Promise<Orientation> {
    const response = JSON.parse(
      this.runCommand(['device', 'orientation', 'get']),
    ) as OrientationResponse;
    return response.data.orientation;
  }
}
