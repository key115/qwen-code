// 【補足】このファイルの役割: workflow-agent-details.ts のトランスクリプト（読み取り専用表示）
// ビルド用スタブ。vite.lib.config.ts の TRANSCRIPT_STUBS により、`--mode transcript` の
// ビルドでは本物の useWorkflowAgentDetails の代わりにこのモジュールが解決される。
// `/export html` に埋め込まれるトランスクリプトではサブエージェント詳細を開く UI が不要なので、
// 何もしない関数を返すだけにしてバンドルサイズ（byte budget）を節約している。
// 呼び出し元: messages/WorkflowExecutionView.tsx（ビルドモードに関係なく同じ import 文）。
export function useWorkflowAgentDetails() {
  // 【補足】本物と同じく「関数を返すフック」の形だけ合わせ、呼ばれても何もしない（no-op）。
  return () => {};
}
