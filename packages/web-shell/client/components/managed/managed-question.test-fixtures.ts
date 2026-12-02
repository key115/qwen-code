import type { ManagedAgentPendingQuestionAction } from './managed-agent-provider';

// 【補足】このファイルの役割: 質問アクション（ManagedAgentPendingQuestionAction）のテスト用サンプルを返す。
// managed-question-response.test.ts、use-managed-actions.test.tsx、use-managed-chat-controller.test.tsx、
// ManagedSessionsPage.test.tsx、java-managed-agent-provider.test.ts で共有される。
// 単一選択の質問 q1 と複数選択の質問 q2 の 2 問を含む。q1 の 2 つの選択肢はラベルが同一（'Same, label'）で
// 説明だけが異なり、q2 のラベルにはカンマを含む。これにより「ラベルではなく ID で識別しているか」
// 「カンマ区切り表示で誤分割しないか」を検証できる。expiresAt は現在時刻 + 10 分で期限切れにならない。
export function pendingQuestion(): ManagedAgentPendingQuestionAction {
  return {
    kind: 'question',
    actionId: 'tool_approval_question',
    sessionId: 'session-1',
    turnId: 'turn-1',
    functionCallId: 'call-1',
    toolName: 'ask_user_question',
    inputRevision: 1,
    policyRevision: 'hosted-user-question/1',
    expiresAt: Date.now() + 600_000,
    questions: [
      {
        id: 'q1',
        prompt: 'Choose the library',
        required: true,
        multiple: false,
        allowText: true,
        options: [
          { id: 'q1o1', label: 'Same, label', description: 'First library' },
          { id: 'q1o2', label: 'Same, label', description: 'Second library' },
        ],
      },
      // 【補足】2 問目は複数選択（multiple: true）の質問。
      {
        id: 'q2',
        prompt: 'Choose the features',
        required: true,
        multiple: true,
        allowText: true,
        options: [
          { id: 'q2o1', label: 'Read, write', description: 'File access' },
          { id: 'q2o2', label: 'Search', description: 'Code lookup' },
        ],
      },
    ],
  };
}
