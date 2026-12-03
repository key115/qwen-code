// 【補足】このファイルの役割: モデル選択ポップアップ（ModelPicker）に、埋め込み先ホストが
// 独自の DOM を差し込むための拡張ポイントの型定義。App.tsx が受け取った
// WebShellModelPickerOptions を components/ChatEditor.tsx 経由でピッカーへ渡す。
// React に依存しない「mount 関数」形式なので、ホストは任意のフレームワークで描画できる。
import type { WebShellLanguage } from './i18n';
import type { WebShellTheme } from './themeContext';

// 【補足】ヘッダー等の mount 関数に渡される文脈情報。どのコンポーザー・セッション・
// ワークスペースで開かれたか、現在のモデル、言語・テーマ、オーバーレイの描画先などを含む。
// readonly は Java の final フィールドに近い（再代入不可）。
export interface WebShellModelPickerContext {
  readonly composerId: string;
  readonly sessionId?: string;
  readonly workspaceId?: string;
  readonly workspaceCwd?: string;
  readonly daemonBaseUrl?: string;
  readonly currentModelId?: string;
  readonly language: WebShellLanguage;
  readonly theme: WebShellTheme;
  readonly overlayContainer: HTMLElement;
}

// 【補足】モデル一覧の各行用の文脈。共通文脈に加え、その行のモデル情報・選択状態・行の DOM 要素を持つ。
export interface WebShellModelPickerItemContext
  extends WebShellModelPickerContext {
  readonly model: {
    readonly id: string;
    readonly label: string;
    readonly disabled: boolean;
    readonly tooltip?: string;
  };
  readonly isSelected: boolean;
  readonly rowElement: HTMLElement;
}

/** Keep mount functions stable; create an independent view for each call. （mount 関数は同一参照を保つこと。呼び出しごとに独立したビューを作ること） */
// 【補足】mount 関数は container に描画し、以後の更新用 update と後始末用 dispose を返す。
// null/undefined を返せば「このコンテキストでは何も描画しない」意味になる。
// 関数の参照が毎回変わると Web Shell 側は再マウントが必要と判断しうるため、ホストは
// 関数をモジュールレベル等で固定しておくことが求められる。
export type WebShellModelPickerMount<TContext> = (
  container: HTMLElement,
  context: TContext,
) =>
  | {
      update(context: TContext): void;
      dispose(): void;
    }
  | null
  | undefined;

// 【補足】ホストが指定するオプション。mountHeader はピッカー上部、displayContentByModelId は
// モデル ID ごとに行の表示内容を差し替える mount 関数の辞書（Partial なので一部モデルだけ指定可）。
export interface WebShellModelPickerOptions {
  readonly mountHeader?: WebShellModelPickerMount<WebShellModelPickerContext>;
  readonly displayContentByModelId?: Readonly<
    Partial<
      Record<string, WebShellModelPickerMount<WebShellModelPickerItemContext>>
    >
  >;
}
