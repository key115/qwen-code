import {
  ActionableError,
  SwipeDirection,
  ScreenSize,
  ScreenElement,
  Orientation,
} from './robot';

// 【補足】このファイルの役割: iOS 端末/シミュレーター上で動く WebDriverAgent（WDA。Appium 系の iOS 自動操作サーバー）の
// HTTP API を叩くクライアント。W3C WebDriver プロトコル（POST /session、/actions など）で
// タップ・スワイプ・文字入力・画面サイズ取得・UI ツリー取得・スクリーンショット・画面回転を行う。
// 呼び出し元: ./ios.ts の IosRobot.wda()（実機。localhost:8100 へのポートフォワード経由）と
// ./iphone-simulator.ts（シミュレーター）。どちらも new WebDriverAgent('localhost', 8100) で生成する。
// 多くの操作は withinSession() で「セッション作成 → 操作 → セッション削除」を毎回行う（状態を持ち越さない設計）。

// 【補足】WDA の /source?format=json が返す UI ツリーの要素の矩形（論理ポイント単位）。
export interface SourceTreeElementRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

// 【補足】UI ツリーの 1 要素。children で再帰的な木構造になる。`?:` はオプショナルなプロパティ（存在しない場合 undefined）。
export interface SourceTreeElement {
  type: string;
  label?: string;
  name?: string;
  value?: string;
  rawIdentifier?: string;
  rect: SourceTreeElementRect;
  isVisible?: string; // "0" or "1" （"0" または "1" の文字列）
  children?: Array<SourceTreeElement>;
}

// 【補足】/source のレスポンス全体。WebDriver の応答は { value: ... } で包まれる。
export interface SourceTree {
  value: SourceTreeElement;
}

// 【補足】`constructor(private readonly host: string, ...)` は「パラメータプロパティ」という TypeScript の省略記法で、
// 引数宣言と同時に同名の private readonly フィールドを定義・代入する（Java ならフィールド宣言 + this.host = host に相当）。
export class WebDriverAgent {
  constructor(
    private readonly host: string,
    private readonly port: number,
  ) {}

  // 【補足】GET /status で WDA が起動済みかつ ready かを確認する。接続失敗・JSON 不正などはすべて false。
  // `json.value?.ready` の `?.` はオプショナルチェーン（value が null/undefined なら例外にせず undefined を返す）。
  public async isRunning(): Promise<boolean> {
    const url = `http://${this.host}:${this.port}/status`;
    try {
      const response = await fetch(url);
      const json = await response.json();
      return response.status === 200 && json.value?.ready === true;
    } catch (error) {
      // console.error(`Failed to connect to WebDriverAgent: ${error}`);
      // （無効化されたログ出力: WebDriverAgent への接続失敗）
      return false;
    }
  }

  // 【補足】POST /session で WebDriver セッションを作成し、sessionId を返す。HTTP エラーや応答不正は ActionableError。
  public async createSession(): Promise<string> {
    const url = `http://${this.host}:${this.port}/session`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        capabilities: { alwaysMatch: { platformName: 'iOS' } },
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new ActionableError(
        `Failed to create WebDriver session: ${response.status} ${errorText}`,
      );
    }

    const json = await response.json();
    if (!json.value || !json.value.sessionId) {
      throw new ActionableError(
        `Invalid session response: ${JSON.stringify(json)}`,
      );
    }

    return json.value.sessionId;
  }

  public async deleteSession(sessionId: string) {
    const url = `http://${this.host}:${this.port}/session/${sessionId}`;
    const response = await fetch(url, { method: 'DELETE' });
    return response.json();
  }

  // 【補足】セッションを作成して fn にセッション URL（.../session/<id>）を渡し、終わったら削除するヘルパー。
  // 【注意】try/finally ではないため、fn が例外を投げるとセッションは削除されずに残る。
  public async withinSession(fn: (url: string) => Promise<any>) {
    const sessionId = await this.createSession();
    const url = `http://${this.host}:${this.port}/session/${sessionId}`;
    const result = await fn(url);
    await this.deleteSession(sessionId);
    return result;
  }

  // 【補足】GET /wda/screen で画面サイズ（論理ポイント）と scale（Retina 倍率）を取得する。
  // 既存セッションの URL が渡されればそれを使い（swipe() 内など）、無ければ一時セッションを作って取得する。
  public async getScreenSize(sessionUrl?: string): Promise<ScreenSize> {
    if (sessionUrl) {
      const url = `${sessionUrl}/wda/screen`;
      const response = await fetch(url);
      const json = await response.json();
      return {
        width: json.value.screenSize.width,
        height: json.value.screenSize.height,
        scale: json.value.scale || 1,
      };
    } else {
      return this.withinSession(async (sessionUrlInner) => {
        const url = `${sessionUrlInner}/wda/screen`;
        const response = await fetch(url);
        const json = await response.json();
        return {
          width: json.value.screenSize.width,
          height: json.value.screenSize.height,
          scale: json.value.scale || 1,
        };
      });
    }
  }

  // 【補足】POST /wda/keys で、フォーカス中の要素へ文字列を入力する。
  public async sendKeys(keys: string) {
    await this.withinSession(async (sessionUrl) => {
      const url = `${sessionUrl}/wda/keys`;
      await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ value: [keys] }),
      });
    });
  }

  // 【補足】物理ボタン押下。ENTER だけは改行文字の入力で代用し、それ以外は _map のキー（HOME / VOLUME_UP / VOLUME_DOWN）
  // に含まれる場合のみ POST /wda/pressButton を呼ぶ。
  // 【注意: 実装との差異】_map の値（'home' 等の小文字名）は使われておらず、WDA には大文字のまま name: button が送られる。
  public async pressButton(button: string) {
    const _map = {
      HOME: 'home',
      VOLUME_UP: 'volumeup',
      VOLUME_DOWN: 'volumedown',
    };

    if (button === 'ENTER') {
      await this.sendKeys('\n');
      return;
    }

    // Type assertion to check if button is a key of _map
    // button が _map のキーかを確認する（型アサーション代わりのチェック）
    if (!(button in _map)) {
      throw new ActionableError(`Button "${button}" is not supported`);
    }

    await this.withinSession(async (sessionUrl) => {
      const url = `${sessionUrl}/wda/pressButton`;
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: button,
        }),
      });

      return response.json();
    });
  }

  // 【補足】W3C WebDriver Actions API でタップを表現する: 指（pointer, touch）を (x, y) へ移動 → 押下 → 100ms 待機 → 離す。
  public async tap(x: number, y: number) {
    await this.withinSession(async (sessionUrl) => {
      const url = `${sessionUrl}/actions`;
      await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          actions: [
            {
              type: 'pointer',
              id: 'finger1',
              parameters: { pointerType: 'touch' },
              actions: [
                { type: 'pointerMove', duration: 0, x, y },
                { type: 'pointerDown', button: 0 },
                { type: 'pause', duration: 100 },
                { type: 'pointerUp', button: 0 },
              ],
            },
          ],
        }),
      });
    });
  }

  // 【補足】ダブルタップ: 50ms 押下 → 100ms 間隔 → 50ms 押下 を 1 つのアクション列で送る。
  public async doubleTap(x: number, y: number) {
    await this.withinSession(async (sessionUrl) => {
      const url = `${sessionUrl}/actions`;
      await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          actions: [
            {
              type: 'pointer',
              id: 'finger1',
              parameters: { pointerType: 'touch' },
              actions: [
                { type: 'pointerMove', duration: 0, x, y },
                { type: 'pointerDown', button: 0 },
                { type: 'pause', duration: 50 },
                { type: 'pointerUp', button: 0 },

                { type: 'pause', duration: 100 },

                { type: 'pointerDown', button: 0 },
                { type: 'pause', duration: 50 },
                { type: 'pointerUp', button: 0 },
              ],
            },
          ],
        }),
      });
    });
  }

  // 【補足】長押し: 押下後に duration ミリ秒待ってから離す。
  public async longPress(x: number, y: number, duration: number) {
    await this.withinSession(async (sessionUrl) => {
      const url = `${sessionUrl}/actions`;
      await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          actions: [
            {
              type: 'pointer',
              id: 'finger1',
              parameters: { pointerType: 'touch' },
              actions: [
                { type: 'pointerMove', duration: 0, x, y },
                { type: 'pointerDown', button: 0 },
                { type: 'pause', duration },
                { type: 'pointerUp', button: 0 },
              ],
            },
          ],
        }),
      });
    });
  }

  // 【補足】座標が負（画面外）でなければ可視とみなす簡易判定。
  private isVisible(rect: SourceTreeElementRect): boolean {
    return rect.x >= 0 && rect.y >= 0;
  }

  // 【補足】UI ツリーを深さ優先で再帰的にたどり、操作対象になりうる要素だけを平坦なリストにする。
  // 条件: acceptedTypes に含まれる種類 / isVisible === '1' / 座標が画面内 / label・name・identifier のいずれかがある。
  // 【注意】最後の条件は `!== null` で判定しているため、プロパティが undefined（未定義）の場合も通過し、実質ほぼ常に true になる。
  // 結果は ./server.ts の mobile_list_elements_on_screen でモデルに返される。
  private filterSourceElements(
    source: SourceTreeElement,
  ): Array<ScreenElement> {
    const output: ScreenElement[] = [];

    const acceptedTypes = [
      'TextField',
      'Button',
      'Switch',
      'Icon',
      'SearchField',
      'StaticText',
      'Image',
    ];

    if (acceptedTypes.includes(source.type)) {
      if (source.isVisible === '1' && this.isVisible(source.rect)) {
        if (
          source.label !== null ||
          source.name !== null ||
          source.rawIdentifier !== null
        ) {
          output.push({
            type: source.type,
            label: source.label,
            name: source.name,
            value: source.value,
            identifier: source.rawIdentifier,
            rect: {
              x: source.rect.x,
              y: source.rect.y,
              width: source.rect.width,
              height: source.rect.height,
            },
          });
        }
      }
    }

    if (source.children) {
      for (const child of source.children) {
        output.push(...this.filterSourceElements(child));
      }
    }

    return output;
  }

  // 【補足】GET /source?format=json で画面全体の UI ツリーを取得する（セッション不要のエンドポイント）。
  // `json as SourceTree` は型アサーション（実行時の検査はしない。Java のキャストと違い失敗しても例外にならない）。
  public async getPageSource(): Promise<SourceTree> {
    const url = `http://${this.host}:${this.port}/source/?format=json`;
    const response = await fetch(url);
    const json = await response.json();
    return json as SourceTree;
  }

  public async getElementsOnScreen(): Promise<ScreenElement[]> {
    const source = await this.getPageSource();
    return this.filterSourceElements(source.value);
  }

  // 【補足】POST /session/<id>/url で URL を開く。
  // 【注意】他のメソッドと異なり Content-Type ヘッダーを付けていない。
  public async openUrl(url: string): Promise<void> {
    await this.withinSession(async (sessionUrl) => {
      await fetch(`${sessionUrl}/url`, {
        method: 'POST',
        body: JSON.stringify({ url }),
      });
    });
  }

  // 【補足】GET /screenshot の base64 PNG をデコードして Buffer（Node.js のバイト列。Java の byte[] 相当）で返す。
  public async getScreenshot(): Promise<Buffer> {
    const url = `http://${this.host}:${this.port}/screenshot`;
    const response = await fetch(url);
    const json = await response.json();
    return Buffer.from(json.value, 'base64');
  }

  // 【補足】画面中央を基準に、画面の 60% の距離を 1 秒かけてスワイプする。
  // 方向は「指の動く向き」: 'up' は下から上へ指を動かす（＝コンテンツは上にスクロールし、下の内容が見える）。
  public async swipe(direction: SwipeDirection): Promise<void> {
    await this.withinSession(async (sessionUrl) => {
      const screenSize = await this.getScreenSize(sessionUrl);
      let x0: number, y0: number, x1: number, y1: number;
      // Use 60% of the width/height for swipe distance
      // スワイプ距離には幅/高さの 60% を使う
      const verticalDistance = Math.floor(screenSize.height * 0.6);
      const horizontalDistance = Math.floor(screenSize.width * 0.6);
      const centerX = Math.floor(screenSize.width / 2);
      const centerY = Math.floor(screenSize.height / 2);

      switch (direction) {
        case 'up':
          x0 = x1 = centerX;
          y0 = centerY + Math.floor(verticalDistance / 2);
          y1 = centerY - Math.floor(verticalDistance / 2);
          break;
        case 'down':
          x0 = x1 = centerX;
          y0 = centerY - Math.floor(verticalDistance / 2);
          y1 = centerY + Math.floor(verticalDistance / 2);
          break;
        case 'left':
          y0 = y1 = centerY;
          x0 = centerX + Math.floor(horizontalDistance / 2);
          x1 = centerX - Math.floor(horizontalDistance / 2);
          break;
        case 'right':
          y0 = y1 = centerY;
          x0 = centerX - Math.floor(horizontalDistance / 2);
          x1 = centerX + Math.floor(horizontalDistance / 2);
          break;
        default:
          throw new ActionableError(
            `Swipe direction "${direction}" is not supported`,
          );
      }

      const url = `${sessionUrl}/actions`;
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          actions: [
            {
              type: 'pointer',
              id: 'finger1',
              parameters: { pointerType: 'touch' },
              actions: [
                { type: 'pointerMove', duration: 0, x: x0, y: y0 },
                { type: 'pointerDown', button: 0 },
                { type: 'pointerMove', duration: 1000, x: x1, y: y1 },
                { type: 'pointerUp', button: 0 },
              ],
            },
          ],
        }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new ActionableError(
          `WebDriver actions request failed: ${response.status} ${errorText}`,
        );
      }

      // Clear actions to ensure they complete
      // アクションを確実に完了させるため、アクション状態をクリアする
      // 【補足】DELETE /actions は押下中の入力をすべて解放する W3C WebDriver の操作（Release Actions）。
      await fetch(`${sessionUrl}/actions`, {
        method: 'DELETE',
      });
    });
  }

  // 【補足】指定座標 (x, y) から direction の向きへ distance（既定 400 ポイント）だけ 1 秒かけてスワイプする。
  // 画面外にはみ出す値でもクリップしない。
  public async swipeFromCoordinate(
    x: number,
    y: number,
    direction: SwipeDirection,
    distance: number = 400,
  ): Promise<void> {
    await this.withinSession(async (sessionUrl) => {
      // Use simple coordinates like the working swipe method
      // 動作実績のある swipe メソッドと同様に、単純な座標指定を使う
      const x0 = x;
      const y0 = y;
      let x1 = x;
      let y1 = y;

      // Calculate target position based on direction and distance
      // 向きと距離から移動先の座標を計算する
      switch (direction) {
        case 'up':
          y1 = y - distance; // Move up by specified distance （指定距離だけ上へ）
          break;
        case 'down':
          y1 = y + distance; // Move down by specified distance （指定距離だけ下へ）
          break;
        case 'left':
          x1 = x - distance; // Move left by specified distance （指定距離だけ左へ）
          break;
        case 'right':
          x1 = x + distance; // Move right by specified distance （指定距離だけ右へ）
          break;
        default:
          throw new ActionableError(
            `Swipe direction "${direction}" is not supported`,
          );
      }

      const url = `${sessionUrl}/actions`;
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          actions: [
            {
              type: 'pointer',
              id: 'finger1',
              parameters: { pointerType: 'touch' },
              actions: [
                { type: 'pointerMove', duration: 0, x: x0, y: y0 },
                { type: 'pointerDown', button: 0 },
                { type: 'pointerMove', duration: 1000, x: x1, y: y1 },
                { type: 'pointerUp', button: 0 },
              ],
            },
          ],
        }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new ActionableError(
          `WebDriver actions request failed: ${response.status} ${errorText}`,
        );
      }

      // Clear actions to ensure they complete
      // アクションを確実に完了させるため、アクション状態をクリアする
      await fetch(`${sessionUrl}/actions`, {
        method: 'DELETE',
      });
    });
  }

  // 【補足】POST /orientation で画面の向きを設定する（WDA は 'PORTRAIT' / 'LANDSCAPE' の大文字を期待する）。
  public async setOrientation(orientation: Orientation): Promise<void> {
    await this.withinSession(async (sessionUrl) => {
      const url = `${sessionUrl}/orientation`;
      await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orientation: orientation.toUpperCase(),
        }),
      });
    });
  }

  // 【補足】GET /orientation の値を小文字化して Orientation（'portrait' | 'landscape'）として返す。
  public async getOrientation(): Promise<Orientation> {
    return this.withinSession(async (sessionUrl) => {
      const url = `${sessionUrl}/orientation`;
      const response = await fetch(url);
      const json = await response.json();
      return json.value.toLowerCase() as Orientation;
    });
  }
}
