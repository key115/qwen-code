// 【補足】このファイルの役割: Android 実機/エミュレーターを adb（Android Debug Bridge）で操作する
// Robot 実装 AndroidRobot と、接続中の端末を列挙する AndroidDeviceManager。
// すべての操作は `adb -s <deviceId> ...` の同期実行（execFileSync）で行う:
//   - 画面操作: `adb shell input tap/swipe/text/keyevent`
//   - スクリーンショット: `adb exec-out screencap -p`（PNG をそのまま標準出力で受け取る）
//   - UI 要素: `adb exec-out uiautomator dump /dev/tty` の XML を fast-xml-parser で解析
//   - アプリ管理: `pm` / `cmd package` / `monkey` / `am`
// 主な呼び出し元: ./server.ts の getRobotFromDevice()（汎用ツール）と getAndroidRobotFromDevice()
// （mobile_ui_dump / mobile_adb_pull / mobile_adb_push など Android 専用ツール）、端末一覧ツール。
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

import * as xml from 'fast-xml-parser';

import {
  ActionableError,
  Button,
  InstalledApp,
  InstallOptions,
  Robot,
  ScreenElement,
  ScreenElementRect,
  ScreenSize,
  SwipeDirection,
  Orientation,
} from './robot';
import { validatePackageName, validateLocale } from './utils';

// 【補足】接続中の Android 端末。deviceType は Android TV（leanback 機能あり）か通常端末か。
export interface AndroidDevice {
  deviceId: string;
  deviceType: 'tv' | 'mobile';
}

// 【補足】uiautomator dump の XML を fast-xml-parser で解析した結果の形。XML 属性は
// attributeNamePrefix: '' 指定によりそのままのプロパティ名になり、値はすべて文字列（'true' 等）。
// 子要素 node は 1 個ならオブジェクト、複数なら配列になる（collectElements で両方に対応している）。
interface UiAutomatorXmlNode {
  node: UiAutomatorXmlNode[];
  class?: string;
  text?: string;
  bounds?: string;
  hint?: string;
  focused?: string;
  checkable?: string;
  'content-desc'?: string;
  'resource-id'?: string;
}

interface UiAutomatorXml {
  hierarchy: {
    node: UiAutomatorXmlNode;
  };
}

// 【補足】adb 実行ファイルの探索順: 1. $ANDROID_HOME/platform-tools、2. Windows の既定 SDK パス、
// 3. macOS の既定 SDK パス（~/Library/Android/sdk）、4. PATH 上の adb。
// 【補足】1 行目は process.env.platform（環境変数）を見ているが、OS 判定なら本来は process.platform のはず
// （下の分岐はそうなっている）。そのため Windows でも ANDROID_HOME 経由のパスは 'adb'（.exe なし）になる。
const getAdbPath = (): string => {
  const exeName = process.env.platform === 'win32' ? 'adb.exe' : 'adb';
  if (process.env.ANDROID_HOME) {
    return path.join(process.env.ANDROID_HOME, 'platform-tools', exeName);
  }

  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const windowsAdbPath = path.join(
      process.env.LOCALAPPDATA,
      'Android',
      'Sdk',
      'platform-tools',
      'adb.exe',
    );
    if (existsSync(windowsAdbPath)) {
      return windowsAdbPath;
    }
  }

  if (process.platform === 'darwin' && process.env.HOME) {
    const defaultAndroidSdk = path.join(
      process.env.HOME,
      'Library',
      'Android',
      'sdk',
      'platform-tools',
      'adb',
    );
    if (existsSync(defaultAndroidSdk)) {
      return defaultAndroidSdk;
    }
  }

  // fallthrough, hope for the best
  // どれにも該当しなければ、うまくいくことを祈って PATH 上のコマンド名に任せる
  return exeName;
};

// 【補足】Robot の Button 名 → Android の KEYCODE への対応表。Record<Button, string> 型なので、
// Button のユニオンに値を追加するとここに対応を書かない限りコンパイルエラーになる（網羅性チェック）。
const BUTTON_MAP: Record<Button, string> = {
  BACK: 'KEYCODE_BACK',
  HOME: 'KEYCODE_HOME',
  VOLUME_UP: 'KEYCODE_VOLUME_UP',
  VOLUME_DOWN: 'KEYCODE_VOLUME_DOWN',
  ENTER: 'KEYCODE_ENTER',
  DPAD_CENTER: 'KEYCODE_DPAD_CENTER',
  DPAD_UP: 'KEYCODE_DPAD_UP',
  DPAD_DOWN: 'KEYCODE_DPAD_DOWN',
  DPAD_LEFT: 'KEYCODE_DPAD_LEFT',
  DPAD_RIGHT: 'KEYCODE_DPAD_RIGHT',
};

// 【補足】adb 1 回あたりのタイムアウト（30 秒）と最大出力サイズ（8MiB。スクリーンショット PNG を受けるため大きめ）。
const TIMEOUT = 30000;
const MAX_BUFFER_SIZE = 1024 * 1024 * 8;

type AndroidDeviceType = 'tv' | 'mobile';

export class AndroidRobot implements Robot {
  public constructor(private deviceId: string) {}

  // 【補足】`adb -s <deviceId> ...args` を同期実行し、標準出力を Buffer で返す。失敗時は例外
  // （error.stdout / error.stderr に子プロセスの出力が付く）。
  public adb(...args: string[]): Buffer {
    return execFileSync(getAdbPath(), ['-s', this.deviceId, ...args], {
      maxBuffer: MAX_BUFFER_SIZE,
      timeout: TIMEOUT,
    });
  }

  // 【補足】adb() と同じだが stderr もパイプで受ける（親プロセスの stderr に垂れ流さない）。
  // 失敗が想定内のコマンド（古い Android での set-app-locales 等）に使う。
  public silentAdb(...args: string[]): Buffer {
    return execFileSync(getAdbPath(), ['-s', this.deviceId, ...args], {
      maxBuffer: MAX_BUFFER_SIZE,
      timeout: TIMEOUT,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }

  // 【補足】`pm list features` で端末の機能一覧（"feature:xxx" 行）を取得する。TV 判定に使う。
  public getSystemFeatures(): string[] {
    return this.adb('shell', 'pm', 'list', 'features')
      .toString()
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('feature:'))
      .map((line) => line.substring('feature:'.length));
  }

  // 【補足】`wm size` の出力（例: "Physical size: 1080x2400"）の最後の語を WxH として解析する。
  // Android ではタップ座標もピクセル単位なので scale は常に 1。
  // 【推測】"Override size:" 行もある端末では複数行になるが、空白区切りの最後の語（＝最後の行の値）を使う。
  public async getScreenSize(): Promise<ScreenSize> {
    const screenSize = this.adb('shell', 'wm', 'size')
      .toString()
      .split(' ')
      .pop();

    if (!screenSize) {
      throw new Error('Failed to get screen size');
    }

    const scale = 1;
    const [width, height] = screenSize.split('x').map(Number);
    return { width, height, scale };
  }

  public async listApps(): Promise<InstalledApp[]> {
    // only apps that have a launcher activity are returned
    // ランチャー（ホーム画面）から起動できるアクティビティを持つアプリだけを返す
    // 【補足】同じパッケージが複数行出ることがあるため indexOf による重複除去を行う。表示名は取得せずパッケージ名を流用。
    return this.adb(
      'shell',
      'cmd',
      'package',
      'query-activities',
      '-a',
      'android.intent.action.MAIN',
      '-c',
      'android.intent.category.LAUNCHER',
    )
      .toString()
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('packageName='))
      .map((line) => line.substring('packageName='.length))
      .filter((value, index, self) => self.indexOf(value) === index)
      .map((packageName) => ({
        packageName,
        appName: packageName,
      }));
  }

  private async listPackages(): Promise<string[]> {
    return this.adb('shell', 'pm', 'list', 'packages')
      .toString()
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('package:'))
      .map((line) => line.substring('package:'.length));
  }

  // 【補足】アプリ起動。locale 指定時は先にアプリ単位の言語設定（Android 13+ の set-app-locales）を試みる。
  // 起動自体は `monkey -p <pkg> -c LAUNCHER 1`（ランチャーインテントを 1 回送る）で行い、
  // アクティビティ名を知らなくても起動できるようにしている。
  public async launchApp(packageName: string, locale?: string): Promise<void> {
    validatePackageName(packageName);

    if (locale) {
      validateLocale(locale);
      try {
        this.silentAdb(
          'shell',
          'cmd',
          'locale',
          'set-app-locales',
          packageName,
          '--locales',
          locale,
        );
      } catch (error) {
        // set-app-locales requires Android 13+ (API 33), silently ignore on older versions
        // set-app-locales は Android 13 以上（API 33）が必要。それより古い版では黙って無視する
      }
    }

    try {
      this.silentAdb(
        'shell',
        'monkey',
        '-p',
        packageName,
        '-c',
        'android.intent.category.LAUNCHER',
        '1',
      );
    } catch (error) {
      throw new ActionableError(
        `Failed launching app with package name "${packageName}", please make sure it exists`,
      );
    }
  }

  // 【補足】`ps -e` から実行中のアプリプロセス名を一覧する。src 内では現在呼ばれていない。
  public async listRunningProcesses(): Promise<string[]> {
    return this.adb('shell', 'ps', '-e')
      .toString()
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('u')) // non-system processes （システム以外のプロセス。ユーザー名が u0_a123 のように u で始まる）
      .map((line) => line.split(/\s+/)[8]); // get process name （プロセス名を取り出す。ps 出力の 9 列目）
  }

  // 【補足】画面の 80% 位置 → 20% 位置へ 1000ms かけてスワイプする（'up' は下から上へ指を動かす）。
  // `>> 1` は 2 で割って切り捨てる整数演算。`x0 = x1 = centerX` は連鎖代入。
  public async swipe(direction: SwipeDirection): Promise<void> {
    const screenSize = await this.getScreenSize();
    const centerX = screenSize.width >> 1;

    let x0: number, y0: number, x1: number, y1: number;

    switch (direction) {
      case 'up':
        x0 = x1 = centerX;
        y0 = Math.floor(screenSize.height * 0.8);
        y1 = Math.floor(screenSize.height * 0.2);
        break;
      case 'down':
        x0 = x1 = centerX;
        y0 = Math.floor(screenSize.height * 0.2);
        y1 = Math.floor(screenSize.height * 0.8);
        break;
      case 'left':
        x0 = Math.floor(screenSize.width * 0.8);
        x1 = Math.floor(screenSize.width * 0.2);
        y0 = y1 = Math.floor(screenSize.height * 0.5);
        break;
      case 'right':
        x0 = Math.floor(screenSize.width * 0.2);
        x1 = Math.floor(screenSize.width * 0.8);
        y0 = y1 = Math.floor(screenSize.height * 0.5);
        break;
      default:
        throw new ActionableError(
          `Swipe direction "${direction}" is not supported`,
        );
    }

    this.adb(
      'shell',
      'input',
      'swipe',
      `${x0}`,
      `${y0}`,
      `${x1}`,
      `${y1}`,
      '1000',
    );
  }

  // 【補足】(x, y) から指定方向へスワイプする。distance 省略時は画面の 30%。終点は画面内に clamp する。
  public async swipeFromCoordinate(
    x: number,
    y: number,
    direction: SwipeDirection,
    distance?: number,
  ): Promise<void> {
    const screenSize = await this.getScreenSize();

    let x0: number, y0: number, x1: number, y1: number;

    // Use provided distance or default to 30% of screen dimension
    // 指定された距離を使い、無ければ画面寸法の 30% を既定値とする
    const defaultDistanceY = Math.floor(screenSize.height * 0.3);
    const defaultDistanceX = Math.floor(screenSize.width * 0.3);
    const swipeDistanceY = distance || defaultDistanceY;
    const swipeDistanceX = distance || defaultDistanceX;

    switch (direction) {
      case 'up':
        x0 = x1 = x;
        y0 = y;
        y1 = Math.max(0, y - swipeDistanceY);
        break;
      case 'down':
        x0 = x1 = x;
        y0 = y;
        y1 = Math.min(screenSize.height, y + swipeDistanceY);
        break;
      case 'left':
        x0 = x;
        x1 = Math.max(0, x - swipeDistanceX);
        y0 = y1 = y;
        break;
      case 'right':
        x0 = x;
        x1 = Math.min(screenSize.width, x + swipeDistanceX);
        y0 = y1 = y;
        break;
      default:
        throw new ActionableError(
          `Swipe direction "${direction}" is not supported`,
        );
    }

    this.adb(
      'shell',
      'input',
      'swipe',
      `${x0}`,
      `${y0}`,
      `${x1}`,
      `${y1}`,
      '1000',
    );
  }

  // 【補足】接続ディスプレイ数を数える（折りたたみ端末や外部ディスプレイ接続時は 2 以上になる）。
  private getDisplayCount(): number {
    return this.adb('shell', 'dumpsys', 'SurfaceFlinger', '--display-id')
      .toString()
      .split('\n')
      .filter((s) => s.startsWith('Display ')).length;
  }

  // 【補足】電源 ON の最初のディスプレイの ID を、screencap -d に渡せる形で返す。3 段階で試す:
  //   1. `cmd display get-displays`（Android 11+）の uniqueId "local:<id>" から抽出
  //   2. `dumpsys display` の DisplayViewport（type=INTERNAL かつ isActive=true）の uniqueId
  //   3. `dumpsys display` の "Display Id=N ... Display State=ON"
  // いずれも失敗したら null。
  private getFirstDisplayId(): string | null {
    try {
      // Try using cmd display get-displays (Android 11+)
      // まず cmd display get-displays（Android 11 以上）を試す
      const displays = this.adb('shell', 'cmd', 'display', 'get-displays')
        .toString()
        .split('\n')
        .filter((s) => s.startsWith('Display id '))
        // filter for state ON even though get-displays only returns turned on displays
        // get-displays は電源 ON のディスプレイしか返さないはずだが、念のため state ON で絞る
        .filter((s) => s.indexOf(', state ON,') >= 0)
        // another paranoia check
        // さらに念のための確認（uniqueId を含む行だけにする）
        .filter((s) => s.indexOf(', uniqueId ') >= 0);

      if (displays.length > 0) {
        const m = displays[0].match(/uniqueId \"([^\"]+)\"/);
        if (m !== null) {
          let displayId = m[1];
          if (displayId.startsWith('local:')) {
            displayId = displayId.substring('local:'.length);
          }

          return displayId;
        }
      }
    } catch (error) {
      // cmd display get-displays not available on this device
      // この端末では cmd display get-displays が使えない
    }

    // fallback: parse dumpsys display for display info (compatible with older Android versions)
    // フォールバック: dumpsys display の出力からディスプレイ情報を解析する（古い Android 版とも互換）
    try {
      const dumpsys = this.adb('shell', 'dumpsys', 'display').toString();

      // look for DisplayViewport entries with isActive=true and type=INTERNAL
      // isActive=true かつ type=INTERNAL（内蔵画面）の DisplayViewport エントリを探す
      const viewportMatch = dumpsys.match(
        /DisplayViewport\{type=INTERNAL[^}]*isActive=true[^}]*uniqueId='([^']+)'/,
      );
      if (viewportMatch) {
        let uniqueId = viewportMatch[1];
        if (uniqueId.startsWith('local:')) {
          uniqueId = uniqueId.substring('local:'.length);
        }

        return uniqueId;
      }

      // fallback: look for active display with state ON
      // フォールバック: 状態が ON のアクティブなディスプレイを探す
      const displayStateMatch = dumpsys.match(
        /Display Id=(\d+)[\s\S]*?Display State=ON/,
      );
      if (displayStateMatch) {
        return displayStateMatch[1];
      }
    } catch (error) {
      // dumpsys display also failed
      // dumpsys display も失敗した
    }

    return null;
  }

  // 【補足】PNG スクリーンショットを取得する。exec-out は shell と違い改行コード変換をしないため、
  // バイナリ（PNG）を壊さずに受け取れる。複数ディスプレイ時は -d で対象ディスプレイを指定する。
  public async getScreenshot(): Promise<Buffer> {
    if (this.getDisplayCount() <= 1) {
      // backward compatibility for android 10 and below, and for single display devices
      // Android 10 以下との後方互換のため、およびディスプレイが 1 つの端末向け
      return this.adb('exec-out', 'screencap', '-p');
    }

    // find the first display that is turned on, and capture that one
    // 電源 ON の最初のディスプレイを見つけて、それをキャプチャする
    const displayId = this.getFirstDisplayId();
    if (displayId === null) {
      // no idea why, but we have displayCount >= 2, yet we failed to parse
      // let's go with screencap's defaults and hope for the best
      //
      // 日本語
      // 理由は不明だが、ディスプレイ数が 2 以上なのに解析に失敗した。
      // screencap の既定動作に任せて、うまくいくことを祈る
      return this.adb('exec-out', 'screencap', '-p');
    }

    return this.adb('exec-out', 'screencap', '-p', '-d', `${displayId}`);
  }

  // 【補足】UI ツリーを再帰的にたどり、操作対象として意味のある要素だけを平坦な配列に集める。
  // 採用条件: text / content-desc / hint / resource-id のいずれかがある、またはチェック可能（checkbox 等）。
  // さらに幅・高さが 0 の（見えない）要素は除外する。子要素を先に集めるので、結果は深さ優先の後順になる。
  // `elements.push(...array)` はスプレッド構文で配列の全要素を追加する（Java の addAll 相当）。
  private collectElements(node: UiAutomatorXmlNode): ScreenElement[] {
    const elements: Array<ScreenElement> = [];

    if (node.node) {
      if (Array.isArray(node.node)) {
        for (const childNode of node.node) {
          elements.push(...this.collectElements(childNode));
        }
      } else {
        elements.push(...this.collectElements(node.node));
      }
    }

    if (
      node.text ||
      node['content-desc'] ||
      node.hint ||
      node['resource-id'] ||
      node.checkable === 'true'
    ) {
      const element: ScreenElement = {
        type: node.class || 'text',
        text: node.text,
        label: node['content-desc'] || node.hint || '',
        rect: this.getScreenElementRect(node),
      };

      if (node.focused === 'true') {
        // only provide it if it's true, otherwise don't confuse llm
        // true のときだけ設定する。false まで出すと LLM を混乱させるため
        element.focused = true;
      }

      const resourceId = node['resource-id'];
      if (resourceId !== null && resourceId !== '') {
        element.identifier = resourceId;
      }

      if (element.rect.width > 0 && element.rect.height > 0) {
        elements.push(element);
      }
    }

    return elements;
  }

  // 【補足】mobile_list_elements_on_screen の Android 実装。UIAutomator の XML を取得・解析して要素を抽出する。
  public async getElementsOnScreen(): Promise<ScreenElement[]> {
    const parsedXml = await this.getUiAutomatorXml();
    const hierarchy = parsedXml.hierarchy;
    const elements = this.collectElements(hierarchy.node);
    return elements;
  }

  public async terminateApp(packageName: string): Promise<void> {
    validatePackageName(packageName);
    this.adb('shell', 'am', 'force-stop', packageName);
  }

  // 【補足】`adb install` に InstallOptions を対応するフラグとして付ける。replace は明示的に false でない限り -r を付ける。
  // 失敗時は adb の出力（例: INSTALL_FAILED_VERSION_DOWNGRADE）を ActionableError でモデルに返す。
  public async installApp(
    path: string,
    options?: InstallOptions,
  ): Promise<void> {
    try {
      const args: string[] = ['install'];
      const opts = options || {};
      if (opts.replace !== false) {
        args.push('-r');
      }
      if (opts.grantPermissions) {
        args.push('-g');
      }
      if (opts.allowDowngrade) {
        args.push('-d');
      }
      if (opts.allowTest) {
        args.push('-t');
      }
      args.push(path);
      this.adb(...args);
    } catch (error: any) {
      const stdout = error.stdout ? error.stdout.toString() : '';
      const stderr = error.stderr ? error.stderr.toString() : '';
      const output = (stdout + stderr).trim();
      throw new ActionableError(output || error.message);
    }
  }

  public async uninstallApp(bundleId: string): Promise<void> {
    try {
      this.adb('uninstall', bundleId);
    } catch (error: any) {
      const stdout = error.stdout ? error.stdout.toString() : '';
      const stderr = error.stderr ? error.stderr.toString() : '';
      const output = (stdout + stderr).trim();
      throw new ActionableError(output || error.message);
    }
  }

  // 【補足】VIEW インテントで URL を開く。adb shell の引数は端末側のシェルで再解釈されるため、
  // URL 中の & や ; などをエスケープしてコマンドインジェクションを防ぐ。
  public async openUrl(url: string): Promise<void> {
    this.adb(
      'shell',
      'am',
      'start',
      '-a',
      'android.intent.action.VIEW',
      '-d',
      this.escapeShellText(url),
    );
  }

  private isAscii(text: string): boolean {
    return /^[\x00-\x7F]*$/.test(text);
  }

  private escapeShellText(text: string): string {
    // escape all shell special characters that could be used for injection
    // インジェクションに使われうるシェルの特殊文字をすべてエスケープする（各文字の前に \ を付ける。$& はマッチした文字）
    return text.replace(/[\\'"` \t\n\r|&;()<>{}[\]$*?]/g, '\\$&');
  }

  // 【補足】mobilenext の補助アプリ devicekit（クリップボード経由の文字入力を提供）が入っているか。
  private async isDeviceKitInstalled(): Promise<boolean> {
    const packages = await this.listPackages();
    return packages.includes('com.mobilenext.devicekit');
  }

  // 【補足】文字入力。`adb shell input text` は ASCII しか扱えないため 2 通りに分ける:
  //   - ASCII のみ: シェルエスケープして input text で送る。
  //   - 非 ASCII（日本語など）: devicekit があれば base64 でクリップボードに入れて KEYCODE_PASTE で貼り付け、
  //     最後にクリップボードを消去する。無ければ導入を促す ActionableError。
  public async sendKeys(text: string): Promise<void> {
    if (text === '') {
      // bailing early, so we don't run adb shell with empty string.
      // this happens when you prompt with a simple "submit".
      //
      // 日本語
      // 空文字で adb shell を実行しないよう、早めに抜ける。
      // 単に "submit" とだけ指示したときにこうなる。
      return;
    }

    if (this.isAscii(text)) {
      // adb shell input only supports ascii characters. and
      // some of the keys have to be escaped.
      //
      // 日本語
      // adb shell input は ASCII 文字しかサポートしない。また
      // 一部のキーはエスケープが必要。
      const _text = this.escapeShellText(text);
      this.adb('shell', 'input', 'text', _text);
    } else if (await this.isDeviceKitInstalled()) {
      // try sending over clipboard
      // クリップボード経由で送ってみる
      const base64 = Buffer.from(text).toString('base64');

      // send clipboard over and immediately paste it
      // クリップボードに送り、すぐに貼り付ける
      this.adb(
        'shell',
        'am',
        'broadcast',
        '-a',
        'devicekit.clipboard.set',
        '-e',
        'encoding',
        'base64',
        '-e',
        'text',
        base64,
        '-n',
        'com.mobilenext.devicekit/.ClipboardBroadcastReceiver',
      );
      this.adb('shell', 'input', 'keyevent', 'KEYCODE_PASTE');

      // clear clipboard when we're done
      // 終わったらクリップボードを消去する
      this.adb(
        'shell',
        'am',
        'broadcast',
        '-a',
        'devicekit.clipboard.clear',
        '-n',
        'com.mobilenext.devicekit/.ClipboardBroadcastReceiver',
      );
    } else {
      throw new ActionableError(
        'Non-ASCII text is not supported on Android, please install mobilenext devicekit, see https://github.com/mobile-next/devicekit-android',
      );
    }
  }

  // 【補足】BUTTON_MAP に無いボタン（型外の値が実行時に来た場合）は ActionableError。
  public async pressButton(button: Button) {
    if (!BUTTON_MAP[button]) {
      throw new ActionableError(`Button "${button}" is not supported`);
    }

    const mapped = BUTTON_MAP[button];
    this.adb('shell', 'input', 'keyevent', mapped);
  }

  public async tap(x: number, y: number): Promise<void> {
    this.adb('shell', 'input', 'tap', `${x}`, `${y}`);
  }

  public async longPress(
    x: number,
    y: number,
    duration: number,
  ): Promise<void> {
    // a long press is a swipe with no movement and a long duration
    // 長押しは「移動距離 0・長時間のスワイプ」として実現する
    this.adb(
      'shell',
      'input',
      'swipe',
      `${x}`,
      `${y}`,
      `${x}`,
      `${y}`,
      `${duration}`,
    );
  }

  public async doubleTap(x: number, y: number): Promise<void> {
    await this.tap(x, y);
    await new Promise((r) => setTimeout(r, 100)); // short delay （短い待ち。100ms の非同期スリープ）
    await this.tap(x, y);
  }

  // 【補足】画面の向きを固定する。user_rotation の値は 0 = 縦（portrait）、1 = 90 度回転（landscape）。
  public async setOrientation(orientation: Orientation): Promise<void> {
    const value = orientation === 'portrait' ? 0 : 1;

    // disable auto-rotation prior to setting the orientation
    // 向きを設定する前に自動回転を無効にする（有効のままだとセンサーで上書きされる）
    this.adb(
      'shell',
      'settings',
      'put',
      'system',
      'accelerometer_rotation',
      '0',
    );
    this.adb(
      'shell',
      'content',
      'insert',
      '--uri',
      'content://settings/system',
      '--bind',
      'name:s:user_rotation',
      '--bind',
      `value:i:${value}`,
    );
  }

  // 【補足】user_rotation が '0' なら縦、それ以外（1/2/3）は横とみなす。自動回転有効時の実際の向きとは異なりうる。
  public async getOrientation(): Promise<Orientation> {
    const rotation = this.adb(
      'shell',
      'settings',
      'get',
      'system',
      'user_rotation',
    )
      .toString()
      .trim();
    return rotation === '0' ? 'portrait' : 'landscape';
  }

  // 【補足】mobile_ui_dump ツール（server.ts）用に UIAutomator の生 XML 文字列を返す。
  // UI が描画途中だと "null root node" が返ることがあるため最大 10 回再試行し、
  // 出力先頭の余計な文字列を除いて "<?xml" 以降だけを返す。compressed は不要なレイアウトノードを省く指定。
  public async dumpUiHierarchy(compressed: boolean = false): Promise<string> {
    for (let tries = 0; tries < 10; tries++) {
      const args = ['exec-out', 'uiautomator', 'dump'];
      if (compressed) {
        args.push('--compressed');
      }
      args.push('/dev/tty');
      const dump = this.adb(...args).toString();
      if (dump.includes('null root node returned by UiTestAutomationBridge')) {
        continue;
      }
      const xmlStart = dump.indexOf('<?xml');
      if (xmlStart === -1) {
        continue;
      }
      return dump.substring(xmlStart);
    }
    throw new ActionableError('Failed to get UIAutomator XML dump');
  }

  // 【補足】端末 → ローカルへのファイル取得（mobile_adb_pull ツール用）。失敗は ActionableError に変換する。
  public pullFile(remotePath: string, localPath: string): void {
    try {
      this.adb('pull', remotePath, localPath);
    } catch (error: any) {
      const stdout = error.stdout ? error.stdout.toString() : '';
      const stderr = error.stderr ? error.stderr.toString() : '';
      const output = (stdout + stderr).trim();
      throw new ActionableError(output || error.message);
    }
  }

  // 【補足】ローカル → 端末へのファイル送信（mobile_adb_push ツール用）。
  public pushFile(localPath: string, remotePath: string): void {
    try {
      this.adb('push', localPath, remotePath);
    } catch (error: any) {
      const stdout = error.stdout ? error.stdout.toString() : '';
      const stderr = error.stderr ? error.stderr.toString() : '';
      const output = (stdout + stderr).trim();
      throw new ActionableError(output || error.message);
    }
  }

  // 【補足】getElementsOnScreen 用の XML 取得（dumpUiHierarchy と同様に最大 10 回再試行）。
  private async getUiAutomatorDump(): Promise<string> {
    for (let tries = 0; tries < 10; tries++) {
      const dump = this.adb(
        'exec-out',
        'uiautomator',
        'dump',
        '/dev/tty',
      ).toString();
      // note: we're not catching other errors here. maybe we should check for <?xml
      // 注意: ここでは他のエラーを捕捉していない。<?xml の有無を確認すべきかもしれない
      // （【補足】dumpUiHierarchy 側はその確認を行っている）
      if (dump.includes('null root node returned by UiTestAutomationBridge')) {
        // uncomment for debugging
        // const screenshot = await this.getScreenshot();
        // console.error("Failed to get UIAutomator XML. Here's a screenshot: " + screenshot.toString("base64"));
        // デバッグ時はコメントを外す（失敗時のスクリーンショットを base64 で出力する）
        continue;
      }

      return dump.substring(dump.indexOf('<?xml'));
    }

    throw new ActionableError('Failed to get UIAutomator XML');
  }

  // 【補足】XML 文字列をオブジェクトに変換する。ignoreAttributes: false で属性（text, bounds 等）も取り込み、
  // attributeNamePrefix: '' で属性名をそのままプロパティ名にする。
  private async getUiAutomatorXml(): Promise<UiAutomatorXml> {
    const dump = await this.getUiAutomatorDump();
    const parser = new xml.XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: '',
    });

    return parser.parse(dump) as UiAutomatorXml;
  }

  // 【補足】bounds 属性 "[left,top][right,bottom]" を { x, y, width, height } に変換する。
  // 形式が合わない場合は分割代入の各値が undefined になり、幅・高さは NaN になる
  // （collectElements の width > 0 判定で除外される）。`?.` はオプショナルチェーンで、null なら以降を評価しない。
  private getScreenElementRect(node: UiAutomatorXmlNode): ScreenElementRect {
    const bounds = String(node.bounds);

    const [, left, top, right, bottom] =
      bounds.match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/)?.map(Number) || [];
    return {
      x: left,
      y: top,
      width: right - left,
      height: bottom - top,
    };
  }
}

// 【補足】`adb devices` で接続中の端末を列挙する管理クラス。server.ts の getRobotFromDevice()
// （deviceId が Android か判定）と端末一覧ツールから使われる。
export class AndroidDeviceManager {
  // 【補足】leanback（TV 向け UI）または television 機能があれば Android TV と判定する。
  private getDeviceType(name: string): AndroidDeviceType {
    try {
      const device = new AndroidRobot(name);
      const features = device.getSystemFeatures();
      if (
        features.includes('android.software.leanback') ||
        features.includes('android.hardware.type.television')
      ) {
        return 'tv';
      }
      return 'mobile';
    } catch (error) {
      // Fallback to mobile if we cannot determine device type
      // 端末種別を判定できなければ mobile にフォールバックする
      return 'mobile';
    }
  }

  // 【補足】Android の版（例: "14"）。取得失敗時は 'unknown'。端末一覧表示用なので 5 秒で打ち切る。
  private getDeviceVersion(deviceId: string): string {
    try {
      const output = execFileSync(
        getAdbPath(),
        ['-s', deviceId, 'shell', 'getprop', 'ro.build.version.release'],
        {
          timeout: 5000,
        },
      )
        .toString()
        .trim();
      return output;
    } catch (error) {
      return 'unknown';
    }
  }

  private getDeviceName(deviceId: string): string {
    try {
      // Try getting AVD name first (for emulators)
      // まず AVD 名の取得を試す（エミュレーター向け）
      const avdName = execFileSync(
        getAdbPath(),
        ['-s', deviceId, 'shell', 'getprop', 'ro.boot.qemu.avd_name'],
        {
          timeout: 5000,
        },
      )
        .toString()
        .trim();

      if (avdName !== '') {
        // Replace underscores with spaces (e.g., "Pixel_9_Pro" -> "Pixel 9 Pro")
        // アンダースコアを空白に置き換える（例: "Pixel_9_Pro" → "Pixel 9 Pro"）
        return avdName.replace(/_/g, ' ');
      }

      // Fall back to product model
      // 製品モデル名にフォールバックする
      const output = execFileSync(
        getAdbPath(),
        ['-s', deviceId, 'shell', 'getprop', 'ro.product.model'],
        {
          timeout: 5000,
        },
      )
        .toString()
        .trim();
      return output;
    } catch (error) {
      return deviceId;
    }
  }

  // 【補足】`adb devices` の出力（"<serial>\t<state>" の行）から状態が device のものだけを取り出す。
  // adb が無い・実行できない場合は空配列を返す（エラーにはしない）。端末ごとに TV 判定の adb が走る。
  public getConnectedDevices(): AndroidDevice[] {
    try {
      const names = execFileSync(getAdbPath(), ['devices'])
        .toString()
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '')
        .filter((line) => !line.startsWith('List of devices attached'))
        .filter((line) => line.split('\t')[1]?.trim() === 'device') // Only include devices that are online and ready （オンラインで使用可能な端末だけを含める。offline / unauthorized は除外）
        .map((line) => line.split('\t')[0]);

      return names.map((name) => ({
        deviceId: name,
        deviceType: this.getDeviceType(name),
      }));
    } catch (error) {
      console.error(
        'Could not execute adb command, maybe ANDROID_HOME is not set?',
      );
      return [];
    }
  }

  // 【補足】getConnectedDevices に版と表示名を加えたもの（mobile_list_available_devices 用）。
  public getConnectedDevicesWithDetails(): Array<
    AndroidDevice & { version: string; name: string }
  > {
    try {
      const names = execFileSync(getAdbPath(), ['devices'])
        .toString()
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '')
        .filter((line) => !line.startsWith('List of devices attached'))
        .filter((line) => line.split('\t')[1]?.trim() === 'device') // Only include devices that are online and ready （オンラインで使用可能な端末だけを含める。offline / unauthorized は除外）
        .map((line) => line.split('\t')[0]);

      return names.map((deviceId) => ({
        deviceId,
        deviceType: this.getDeviceType(deviceId),
        version: this.getDeviceVersion(deviceId),
        name: this.getDeviceName(deviceId),
      }));
    } catch (error) {
      console.error(
        'Could not execute adb command, maybe ANDROID_HOME is not set?',
      );
      return [];
    }
  }
}
