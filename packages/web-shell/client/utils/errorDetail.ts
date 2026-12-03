// 【補足】このファイルの役割: API 呼び出しで投げられたエラー（形が不定の unknown）から、
// ユーザーに見せる一番具体的なメッセージを取り出す。
// 主な呼び出し元: components/skills/SkillInstallDialog.tsx、
// components/managed/use-managed-mcp-management.ts、components/channels/*.tsx など。
// 優先順位:
// 1. error.body.data.details（サーバーが付けた詳細メッセージ）
// 2. error.body.error（サーバーのエラー文字列）
// 3. Error インスタンスの message
// 4. どれもなければ String(error)
// TypeScript では catch した値は unknown なので、`as { body?: unknown }` で 1 段ずつ
// 型を仮定しつつ typeof チェックで安全に掘り下げている。
export function extractErrorDetail(error: unknown): string {
  if (error && typeof error === 'object') {
    const body = (error as { body?: unknown }).body;
    if (body && typeof body === 'object') {
      const data = (body as { data?: unknown }).data;
      if (data && typeof data === 'object') {
        const details = (data as { details?: unknown }).details;
        if (typeof details === 'string' && details) return details;
      }
      const bodyError = (body as { error?: unknown }).error;
      if (typeof bodyError === 'string' && bodyError) return bodyError;
    }
    if (error instanceof Error && error.message) return error.message;
  }
  return String(error);
}
