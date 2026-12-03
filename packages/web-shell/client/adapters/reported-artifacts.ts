// 【補足】このファイルの役割: スラッシュコマンドの実行結果メッセージに付いたメタデータ（_meta）から、
// 「このコマンドが作った成果物（artifact）」の一覧を安全に取り出す。
// 呼び出し元: hooks/useReportedArtifactRegistration.ts（取り出した成果物をセッションに登録する）。
// daemon から来る値は信用できない外部入力なので、形・パスを厳しく検査し、不正なものは黙って捨てる。
import type { DaemonSessionArtifactInput } from '@qwen-code/sdk/daemon';

/**
 * 【補足】meta.source === 'slash_command' かつ meta.sessionArtifacts が配列のときだけ処理する。
 * 各要素について次の条件を全部満たすものだけを返す（1 つでも外れれば除外）:
 *   1. storage が 'workspace'、kind が 'file' か 'html'
 *   2. title / workspacePath が空でない文字列
 *   3. workspacePath が絶対パス（`/`, `\`, `C:` 始まり）でなく、`..` を含まない
 *      → ワークスペース外のファイルを指させない（パストラバーサル対策）
 *   4. url / managedId を持たない（外部 URL や管理対象成果物はこの経路では受け付けない）
 * mimeType・sizeBytes は型が正しいときだけ付与する。
 * 【補足】flatMap で「除外 = []、採用 = [値]」を返すのは、filter + map を 1 回で行う TS/JS の定番イディオム。
 */
export function readReportedArtifacts(
  meta: Record<string, unknown> | undefined,
): DaemonSessionArtifactInput[] {
  if (
    meta?.['source'] !== 'slash_command' ||
    !Array.isArray(meta['sessionArtifacts'])
  ) {
    return [];
  }
  return meta['sessionArtifacts'].flatMap((value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
    const artifact = value as Record<string, unknown>;
    const { title, workspacePath, kind, storage, mimeType, sizeBytes } =
      artifact;
    if (
      storage !== 'workspace' ||
      (kind !== 'file' && kind !== 'html') ||
      typeof title !== 'string' ||
      !title ||
      typeof workspacePath !== 'string' ||
      !workspacePath ||
      /^(?:[\\/]|[a-z]:)/i.test(workspacePath) ||
      workspacePath.split(/[\\/]/).includes('..') ||
      artifact['url'] !== undefined ||
      artifact['managedId'] !== undefined
    )
      return [];
    return [
      {
        title,
        workspacePath,
        kind,
        storage,
        ...(typeof mimeType === 'string' ? { mimeType } : {}),
        ...(typeof sizeBytes === 'number' &&
        Number.isSafeInteger(sizeBytes) &&
        sizeBytes >= 0
          ? { sizeBytes }
          : {}),
      },
    ];
  });
}
