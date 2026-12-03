/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - チャット UI の提供者（実際には WebViewProvider）を「エディタータブ版」と「サイドバー（ビュー）版」に
//   分けて記録し、拡張終了時にまとめて破棄（dispose）する。
// - packages/vscode-ide-companion/src/extension.ts の activate() で
//   `new ChatProviderRegistry(() => new WebViewProvider(...))` として生成される。
// - 権限確認の保留チェックや差分（diff）表示の抑止判定など、「開いているすべてのチャット画面」を
//   調べたい処理は getPermissionAwareProviders() で両方の一覧を受け取る。

// 【補足】dispose() を持つことだけを要求する構造的型。TypeScript は構造的型付けなので、
// Java のように implements を宣言しなくても dispose() さえあればこの型として扱える。
type DisposableProvider = {
  dispose(): void;
};

/**
 * Tracks chat providers by host type while exposing a combined list for flows
 * like permission handling and diff suppression.
 *
 * 日本語
 * チャットプロバイダーをホストの種類（エディタータブ / サイドバービュー）ごとに管理しつつ、
 * 権限確認の処理や差分表示の抑止といった処理向けに、両方をまとめた一覧も提供する。
 * 【補足】`<T extends DisposableProvider>` は境界付きジェネリクス（Java の `<T extends X>` と同じ）。
 */
export class ChatProviderRegistry<T extends DisposableProvider> {
  private editorProviders: T[] = [];
  private viewProviders: T[] = [];

  // 【補足】`private readonly createProvider` はパラメータプロパティ。引数をそのまま private フィールドとして
  // 保持する TypeScript の省略記法（Java ならフィールド宣言＋代入が必要）。新しいプロバイダーを作るファクトリ関数。
  constructor(private readonly createProvider: () => T) {}

  // 【補足】引数を省略するとデフォルト引数 `this.createProvider()` で新規作成して登録する。
  // extension.ts の createWebViewProvider()（チャットをエディタータブで開くとき）から呼ばれる。

  createEditorProvider(provider: T = this.createProvider()): T {
    this.editorProviders.push(provider);
    return provider;
  }

  // 【補足】サイドバー版用。chatViewRegistration.ts 経由で、VS Code がビューを初めて表示したときに呼ばれる。
  createViewProvider(provider: T = this.createProvider()): T {
    this.viewProviders.push(provider);
    return provider;
  }

  // 【補足】スプレッド構文 `[...arr]` でコピーを返し、呼び出し側が内部配列を書き換えられないようにしている。
  getEditorProviders(): T[] {
    return [...this.editorProviders];
  }

  // 【補足】エディタータブ版とサイドバー版の両方。権限確認の保留状態など「全画面」を対象にする判定で使う。
  getPermissionAwareProviders(): T[] {
    return [...this.editorProviders, ...this.viewProviders];
  }

  disposeAll(): void {
    for (const provider of this.getPermissionAwareProviders()) {
      provider.dispose();
    }
    this.editorProviders = [];
    this.viewProviders = [];
  }
}
