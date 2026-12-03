/** Narrow agent-tool adapter over the same-process Cua Driver TypeScript SDK. （同一プロセスの Cua Driver TypeScript SDK の上に被せる、範囲を絞ったエージェント用ツールアダプター） */

// 【補足】このファイルの役割: native_tools.py の TypeScript 版。CuaDriver の機能のうち
// 観察・クリック・文字入力・キー押下の 4 つだけを、MCP のツール結果形式（{ content, isError }）で返す。
// claude_agent.ts の nativeServer() から使われる。
// 操作系は必ず操作後に再観察し、エラー／タイムアウト時は例外にせず「結果不明」の注意文を先頭に付けて返す
// （再試行による二重実行を防ぐため）。

import {
  ActionTarget,
  ClickButton,
  ClickInput,
  CuaDriver,
  GetDesktopStateInput,
  PressKeyInput,
  ToolResult,
  TypeTextInput,
} from '@qwen-code/cua-sdk';

// 【補足】判別可能なユニオン型（discriminated union）: type フィールドの値でテキストか画像かを区別する。
// Java ならインターフェース＋実装クラス 2 つで表すところを、型だけで表現している。
type McpContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export type NativeToolResult = {
  content: McpContent[];
  isError?: boolean;
};

export class NativeDesktopTools {
  // 【補足】フィールド初期化子でドライバとプライマリディスプレイ全体を指す操作対象を作る。
  // コンストラクタ引数の `private readonly timeoutMs` は「引数宣言と同時にフィールド定義」する
  // TypeScript のパラメータプロパティ構文（Java のようにフィールドを別途書かなくてよい）。
  readonly driver = CuaDriver.create(undefined);
  readonly desktopTarget = new ActionTarget.Desktop({ displayId: 'primary' });

  constructor(private readonly timeoutMs = 30_000) {}

  async close(): Promise<void> {
    try {
      await this.driver.shutdown();
    } finally {
      // Generated UniFFI bindings expose deterministic handle release
      // separately from asynchronous runtime shutdown.
      // 自動生成された UniFFI バインディングは、ネイティブハンドルの確定的な解放（uniffiDestroy）を
      // 非同期のランタイム停止（shutdown）とは別に提供している。
      // 【補足】UniFFI は Rust のライブラリを他言語から呼ぶためのバインディング生成ツール。
      // 呼ばないと Rust 側のオブジェクトが GC 任せになり、解放が遅れる。型定義に無いメソッドのため
      // `as unknown as {...}` で型を付け替えて呼んでいる。
      (this.driver as unknown as { uniffiDestroy(): void }).uniffiDestroy();
    }
  }

  async observe(): Promise<NativeToolResult> {
    const result = await this.bounded(
      this.driver.getDesktopState(GetDesktopStateInput.new({})),
      'get_desktop_state'
    );
    return this.content(result);
  }

  async click(x: number, y: number): Promise<NativeToolResult> {
    return await this.mutateThenObserve(() =>
      this.driver.click(
        ClickInput.new({
          x,
          y,
          target: this.desktopTarget,
          button: ClickButton.Left,
          count: 1,
        })
      )
    );
  }

  async typeText(text: string): Promise<NativeToolResult> {
    return await this.mutateThenObserve(() =>
      this.driver.typeText(
        TypeTextInput.new({
          text,
          target: this.desktopTarget,
        })
      )
    );
  }

  async pressKey(key: string): Promise<NativeToolResult> {
    return await this.mutateThenObserve(() =>
      this.driver.pressKey(
        PressKeyInput.new({
          key,
          target: this.desktopTarget,
        })
      )
    );
  }

  // 【補足】状態を変える操作の共通処理:
  //   1. 操作をタイムアウト付きで実行。
  //   2. 結果がエラー、または例外なら「結果不明。観察で確認するまで再試行するな」という注意文を用意。
  //   3. 必ず再観察し、注意文があれば content の先頭に追加（unshift）して返す。
  private async mutateThenObserve(operation: () => Promise<ToolResult>): Promise<NativeToolResult> {
    let unknownDetail: string | undefined;
    try {
      const result = await this.bounded(operation(), 'desktop action');
      if (result.isError) {
        unknownDetail =
          `Action reported an error and its outcome may be unknown (${result.text}). ` +
          'A fresh observation follows. Do not retry until the observation proves ' +
          'the action did not land.';
      }
    } catch (error) {
      unknownDetail =
        `Action outcome is unknown (${String(error)}). A fresh observation follows. ` +
        'Do not retry until the observation proves the action did not land.';
    }

    const observation = await this.observe();
    if (unknownDetail) {
      observation.content.unshift({ type: 'text', text: unknownDetail });
    }
    return observation;
  }

  // 【補足】Promise.race で「本来の処理」と「timeoutMs 後に reject する Promise」を競争させ、
  // 先に決着した方を採用する（簡易タイムアウト）。finally でタイマーを必ず解除し、
  // 処理が先に終わってもタイマーがイベントループを生かし続けないようにする。
  // 注意: タイムアウトしても元の処理自体はキャンセルされない。
  private async bounded<T>(operation: Promise<T>, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${label} timed out`)), this.timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  // 【補足】SDK の ToolResult を MCP 形式に変換する（テキスト 1 件＋画像を base64 で並べる）。
  // `'image' as const` は型を string ではなくリテラル型 'image' に固定し、McpContent に適合させるため。
  private content(result: ToolResult): NativeToolResult {
    return {
      content: [
        { type: 'text', text: result.text },
        ...result.images.map((image) => ({
          type: 'image' as const,
          data: image.dataBase64,
          mimeType: image.mimeType,
        })),
      ],
      isError: result.isError,
    };
  }
}
