// 【補足】このファイルの役割: 「目印文字列（sentinel）＋ JSON」形式でデータを文字列に埋め込む/取り出す
// 小さなシリアライザを作るユーティリティ。
// チャット履歴のメッセージ本文（ただの文字列）に構造化データを載せるために使う。
// 例: StatusMessage.tsx では `web-shell:status:v1:` という sentinel を使い、
//   serialize({ ... }) → 'web-shell:status:v1:{"..."}' のような本文を作り、
//   描画時に parse() で sentinel 付きかを判定して専用 UI で表示する。
// 他に GoalStatusMessage.tsx / McpStatusMessage.tsx / TasksStatusMessage.tsx からも使われる。

// 【補足】`<T>` はジェネリクス（Java と同様の型パラメータ）。T は埋め込むデータの型。
// ただし TypeScript の型は実行時に消えるため、parse() は「オブジェクトかどうか」しか検査せず、
// 中身が本当に T の形かは保証しない（`as T` は Java のキャストと違い実行時チェックなし）。
export function createSentinelSerializer<T>(sentinel: string) {
  return {
    serialize(data: T): string {
      return `${sentinel}${JSON.stringify(data)}`;
    },
    // 【補足】sentinel で始まらない普通のメッセージ、壊れた JSON、オブジェクト以外は null を返す。
    // 呼び出し側は null なら「通常のテキストメッセージ」として扱えばよい（例外を投げない設計）。
    parse(content: string): T | null {
      if (!content.startsWith(sentinel)) return null;
      try {
        const parsed = JSON.parse(content.slice(sentinel.length));
        if (!parsed || typeof parsed !== 'object') return null;
        return parsed as T;
      } catch {
        return null;
      }
    },
  };
}
