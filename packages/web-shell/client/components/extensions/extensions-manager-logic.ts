// 【補足】このファイルの役割: 拡張機能（extensions）管理画面のための、React に依存しない純粋関数。
// ExtensionsManagerPage.tsx から呼ばれ、一覧の再取得後に選択状態を維持するか判定したり、
// 検索ボックスの文字列で一覧を絞り込んだりする。単体テストは extensions-manager-logic.test.ts。
// DaemonExtensionSummary はデーモン（qwen serve）が返す拡張機能 1 件分の概要（SDK の型）。
import type { DaemonExtensionSummary } from '@qwen-code/sdk/daemon';

// 【補足】現在選択中の拡張機能名が、新しい一覧にもまだ存在すればその名前を返し、無ければ null を返す。
// アンインストール等で消えた拡張機能を選択したままにしないため。ExtensionsManagerPage.tsx の
// 一覧再読み込み処理から呼ばれる。

export function preserveSelectedExtensionName(
  name: string | null,
  extensions: readonly DaemonExtensionSummary[],
): string | null {
  return name && extensions.some((extension) => extension.name === name)
    ? name
    : null;
}

// 【補足】検索文字列で拡張機能一覧を絞り込む（名前・表示名・説明の大文字小文字を無視した部分一致）。
// 空文字なら全件のコピーを返す。ジェネリクス `<T extends DaemonExtensionSummary>` により、
// 呼び出し側がより詳しい型の配列を渡せばその型のまま返る（Java の境界付き型パラメータと同様）。
// `(value): value is string` は型ガード（type guard）で、filter 後の配列を string[] に絞り込む。
export function filterExtensions<T extends DaemonExtensionSummary>(
  extensions: readonly T[],
  query: string,
): T[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...extensions];
  return extensions.filter((extension) =>
    [extension.name, extension.displayName, extension.description]
      .filter((value): value is string => Boolean(value))
      .some((value) => value.toLowerCase().includes(normalized)),
  );
}
