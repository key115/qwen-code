import { describe, expect, it } from 'vitest';
import type { Message } from '../../adapters/types';
import { isExitPlanApprovalRequest } from '../../utils/todos';
import type { ManagedAgentPendingAction } from './managed-agent-provider';
import { managedEventsToMessages } from './managed-session-messages';
import {
  findManagedApprovalTool,
  toManagedPermissionRequest,
} from './managed-approval';

// 【補足】このファイルの役割: マネージドエージェントの保留中アクション（ツール実行の承認待ち）を、
// 共通の承認カード UI が受け取る PermissionRequest 形式へ変換する toManagedPermissionRequest() と、
// 対応するトランスクリプト上のツール行を探す findManagedApprovalTool()（managed-approval.ts、
// chat-controller.ts から呼ばれる）を検証する。
// 要点は (1) 正しいターン・正しい呼び出しのツール行に紐付けること、(2) 承認者が読む本文に
// 不可視の書式制御文字を素通しさせないこと（表示を偽装した危険なコマンド承認の防止）、
// (3) プラン承認（exit_plan_mode）を専用のプランカードとして識別できること。

// 【補足】基本となる保留中アクション: turn-2 の call-1 による write_file の承認要求。
// options の allow / deny は安定 ID として allow_once / reject_once に対応付けられ、later は種別なしのまま。
const action: ManagedAgentPendingAction = {
  actionId: 'tool_approval_1',
  sessionId: 's1',
  turnId: 'turn-2',
  functionCallId: 'call-1',
  toolName: 'write_file',
  inputRevision: 1,
  policyRevision: 'hosted-tool-approval/1',
  expiresAt: 600_000,
  options: [
    { id: 'allow', label: 'Allow' },
    { id: 'deny', label: 'Deny' },
    { id: 'later', label: 'Later' },
  ],
};

// 【補足】指定ターンの保留中ツール行（tool_group メッセージ）を作るヘルパー。
// callId は `<turnId>:<callId>` 形式で、content にターン ID を入れてどのターンの行が選ばれたか判別できるようにしている。
function toolGroup(turnId: string, callId: string): Message {
  return {
    id: `managed:s1:${turnId}:1`,
    role: 'tool_group',
    tools: [
      {
        callId: `${turnId}:${callId}`,
        toolName: 'write_file',
        status: 'pending',
        args: { file_path: 'notes.md', content: turnId },
      },
    ],
  } as Message;
}

describe('Managed approval presentation', () => {
  // 【補足】exit_plan_mode の承認を、サーバー提供の inputPreview（JSON 文字列）からでも、
  // トランスクリプトのツール行からでも、共通プランカード用の要求として識別できることを検証する
  // （rawInput に plan、本文にプラン文字列、toolKind が switch_mode、isExitPlanApprovalRequest が true）。
  it.each(['preview', 'transcript'] as const)(
    'identifies a public plan approval from its %s for the shared plan card',
    (source) => {
      const plan = '# Plan\n1. Read files\n2. Make changes after approval';
      const text = JSON.stringify({
        toolName: 'exit_plan_mode',
        input: { plan },
      });
      const messages: Message[] =
        source === 'transcript'
          ? [
              {
                id: 'managed:s1:turn-2:1',
                role: 'tool_group',
                tools: [
                  {
                    callId: 'turn-2:call-1',
                    toolName: 'exit_plan_mode',
                    status: 'pending',
                    args: { plan },
                  },
                ],
              } as Message,
            ]
          : [];
      const request = toManagedPermissionRequest(
        {
          ...action,
          toolName: 'exit_plan_mode',
          inputPreview: { text, truncated: false, byteLength: text.length },
        },
        messages,
      );

      expect(request.rawInput).toEqual({ plan });
      expect(request.content).toEqual([{ type: 'text', text: plan }]);
      expect(isExitPlanApprovalRequest(request)).toBe(true);
      expect(request.toolKind).toBe('switch_mode');
    },
  );

  // 【補足】トランスクリプト再読み込みでツール行が無くなっても、永続化された inputPreview から
  // 完全なプランを復元できること、選択肢の種別対応（deny → reject_once）も保たれることを検証する。
  it('recovers a complete public plan from its durable preview after transcript refresh', () => {
    const plan = '# Plan\n1. Read files\n2. Make changes after approval';
    const text = JSON.stringify({
      toolName: 'exit_plan_mode',
      input: { plan },
    });
    const request = toManagedPermissionRequest(
      {
        ...action,
        toolName: 'exit_plan_mode',
        inputPreview: { text, truncated: false, byteLength: text.length },
      },
      [],
    );
    expect(request.rawInput).toEqual({ plan });
    expect(request.options[0]?.id).toBe('allow');
    expect(request.options[1]?.kind).toBe('reject_once');
  });
  // 【補足】inputPreview が切り詰め済み（truncated: true）の場合、途中で切れた JSON を無理に解析せず、
  // 文字列をそのまま本文に使い、rawInput は付けない（不完全な入力を承認対象データにしない）ことを検証する。
  it('uses the exact Action preview without parsing a truncated JSON prefix', () => {
    const text = ' {"toolName":"write_file","input":{"content":"<b>😀';
    const request = toManagedPermissionRequest(
      { ...action, inputPreview: { text, truncated: true, byteLength: 9000 } },
      [],
    );
    expect(request.content).toEqual([{ type: 'text', text }]);
    expect(request.contentIsInput).toBe(true);
    expect(request).not.toHaveProperty('rawInput');
  });

  // 【補足】inputPreview 由来の本文でも、不可視の書式制御文字が \uXXXX 形式にエスケープされることを検証する。
  it('renders the preview without invisible format characters', () => {
    // U+202E RIGHT-TO-LEFT OVERRIDE would otherwise reach the card verbatim
    // and reorder the command the approver reads.
    //
    // 日本語
    // そうしないと U+202E（RIGHT-TO-LEFT OVERRIDE: 右から左への上書き）がそのままカードに届き、
    // 承認者が読むコマンドの表示順を並べ替えてしまう。
    const request = toManagedPermissionRequest(
      {
        ...action,
        inputPreview: {
          text: '{"command":"ls\u202egpj"}',
          truncated: false,
          byteLength: 21,
        },
      },
      [],
    );
    expect(request.content).toEqual([
      { type: 'text', text: '{"command":"ls\\u202egpj"}' },
    ]);
  });

  // 【補足】トランスクリプトのツール引数由来の本文で、U+202E / U+2066 がエスケープされ、
  // 制御文字・行/段落区切り・書式文字（\p{Cf}）が本文に一切残らないことを検証する。
  it('renders matched transcript arguments without invisible format characters', () => {
    // The tool.args branch wins whenever the Harness supplied input, so it is
    // the text an approver normally reads. JSON.stringify escapes only C0, the
    // quote and the backslash, so U+202E RIGHT-TO-LEFT OVERRIDE and U+2066
    // LEFT-TO-RIGHT ISOLATE would otherwise reach the card verbatim and
    // visually reorder the command being approved.
    //
    // 日本語
    // ハーネス（Harness: エージェント実行基盤）が入力を提供していれば常に tool.args の分岐が優先されるので、
    // 承認者が普段読むのはこのテキストである。JSON.stringify がエスケープするのは C0 制御文字・
    // 引用符・バックスラッシュだけなので、U+202E（RIGHT-TO-LEFT OVERRIDE）や U+2066
    // （LEFT-TO-RIGHT ISOLATE）はそのままカードに届き、承認対象のコマンドの見た目の順序を入れ替えてしまう。
    const args = { command: 'ls\u202egpj\u2066' };
    const messages = [
      {
        id: 'managed:s1:turn-2:1',
        role: 'tool_group',
        tools: [
          {
            callId: 'turn-2:call-1',
            toolName: 'run_shell_command',
            status: 'pending',
            args,
          },
        ],
      } as Message,
    ];
    const request = toManagedPermissionRequest(
      { ...action, toolName: 'run_shell_command' },
      messages,
    );
    const block = request.content[0];
    expect(block?.type).toBe('text');
    const text = block?.text ?? '';
    expect(text).toBe('{\n  "command": "ls\\u202egpj\\u2066"\n}');
    expect(text).not.toMatch(/[\u007f-\u009f\u2028\u2029\p{Cf}]/u);
    // rawInput is data for the tool call rather than display text, so it keeps
    // the identical unescaped object the approver authorized.
    // rawInput は表示用テキストではなくツール呼び出しのデータなので、承認者が許可した
    // エスケープ前の同一オブジェクトを保持する（toBe で参照の同一性まで確認している）。
    expect(request.rawInput).toBe(args);
  });

  // 【補足】対応するツール行が見つかれば、inputPreview（'fallback'）よりもツール行の引数を優先することを検証する。
  it('prefers matched transcript arguments over the Action preview', () => {
    const request = toManagedPermissionRequest(
      {
        ...action,
        inputPreview: { text: 'fallback', truncated: false, byteLength: 8 },
      },
      [toolGroup('turn-2', 'call-1')],
    );
    expect(request.rawInput).toEqual({
      file_path: 'notes.md',
      content: 'turn-2',
    });
    expect(request.content).not.toEqual([{ type: 'text', text: 'fallback' }]);
  });

  // 【補足】同じツールの呼び出しが 2 つある場合、functionCallId で正しい行（item_0 / item_1）に紐付き、
  // それぞれ自分の inputPreview を本文に使う（取り違えない）ことを検証する。
  // managedEventsToMessages（managed-session-messages.ts）で tool_started イベントから実際の行を作っている。
  it('keeps previews separate for different calls to the same tool', () => {
    // Two rows for one tool with no Harness input, so the matching rule has to
    // pick the row and the Action preview still supplies the rendered text.
    // 1 つのツールに対しハーネス入力の無い行が 2 つあるので、照合ルールが行を選び、
    // 表示テキストは引き続きアクションの inputPreview が供給する。
    const messages = managedEventsToMessages(
      ['call-0', 'call-1'].map((toolCallId, index) => ({
        id: 20 + index,
        at: 20 + index,
        type: 'tool_started' as const,
        sessionId: 's1',
        turnId: 'turn-2',
        data: { itemId: `item_${index}`, toolCallId, toolName: 'write_file' },
      })),
      '[truncated]',
    );
    const requests = ['first', 'second'].map((text, index) =>
      toManagedPermissionRequest(
        {
          ...action,
          actionId: `approval-${index}`,
          functionCallId: `call-${index}`,
          inputPreview: { text, truncated: false, byteLength: text.length },
        },
        messages,
      ),
    );
    expect(
      requests.map(({ toolCallId, content }) => ({ toolCallId, content })),
    ).toEqual([
      {
        toolCallId: 'turn-2:item_0',
        content: [{ type: 'text', text: 'first' }],
      },
      {
        toolCallId: 'turn-2:item_1',
        content: [{ type: 'text', text: 'second' }],
      },
    ]);
  });

  // 【補足】turn-1 と turn-2 に同じ call-1 があっても、アクションの turnId（turn-2）の行に紐付くこと、
  // および変換結果の全体形（整形 JSON の本文、contentIsInput、選択肢の kind 付与）を検証する。
  it('attaches the approval to its tool call in the Action Turn', () => {
    const messages = [
      toolGroup('turn-1', 'call-1'),
      toolGroup('turn-2', 'call-1'),
    ];
    expect(toManagedPermissionRequest(action, messages)).toEqual({
      id: 'tool_approval_1',
      sessionId: 's1',
      toolCallId: 'turn-2:call-1',
      toolName: 'write_file',
      title: 'write_file',
      content: [
        {
          type: 'text',
          text: '{\n  "file_path": "notes.md",\n  "content": "turn-2"\n}',
        },
      ],
      contentIsInput: true,
      rawInput: { file_path: 'notes.md', content: 'turn-2' },
      options: [
        { id: 'allow', label: 'Allow', kind: 'allow_once' },
        { id: 'deny', label: 'Deny', kind: 'reject_once' },
        { id: 'later', label: 'Later' },
      ],
    });
  });

  // 【補足】turnId が無い（未確定の）アクションでは、一致する呼び出しのうち最新の行を選ぶこと、
  // 行が無ければ undefined を返すことを検証する。分割代入の `turnId: _turnId, ...unresolved` は
  // turnId だけを取り除いた残りのオブジェクトを作る書き方（_ 始まりは未使用変数の慣習）。
  it('falls back to the latest matching call when the Turn is unresolved', () => {
    const { turnId: _turnId, ...unresolved } = action;
    const messages = [
      toolGroup('turn-1', 'call-1'),
      toolGroup('turn-2', 'call-1'),
    ];
    expect(findManagedApprovalTool(messages, unresolved)?.callId).toBe(
      'turn-2:call-1',
    );
    expect(findManagedApprovalTool([], unresolved)).toBeUndefined();
  });

  // 【補足】ツール行がまだトランスクリプトに届いていなくても承認カードは出せること
  // （turnId があれば toolCallId を合成、無ければ toolCallId も rawInput も付けない）を検証する。
  it('still presents an approval whose tool has not reached the transcript', () => {
    expect(toManagedPermissionRequest(action, [])).toMatchObject({
      toolCallId: 'turn-2:call-1',
      title: 'write_file',
    });
    const { turnId: _turnId, ...unresolved } = action;
    const request = toManagedPermissionRequest(unresolved, []);
    expect(request).not.toHaveProperty('toolCallId');
    expect(request).not.toHaveProperty('rawInput');
  });

  // 【補足】Java サーバーのイベントでは行 ID が itemId 基準（turn-2:item_tool_1）になるが、
  // data.toolCallId（call-1）経由で正しく照合できることを検証する。
  it('matches a row keyed by a Java itemId through its tool call ID', () => {
    const messages = managedEventsToMessages(
      [
        {
          id: 7,
          at: 7,
          type: 'tool_started',
          sessionId: 's1',
          turnId: 'turn-2',
          data: {
            itemId: 'item_tool_1',
            toolCallId: 'call-1',
            toolName: 'write_file',
            input: { file_path: 'notes.md', content: 'turn-2' },
          },
        },
      ],
      '[truncated]',
    );
    const request = toManagedPermissionRequest(action, messages);
    expect(request.toolCallId).toBe('turn-2:item_tool_1');
    expect(request.rawInput).toEqual({
      file_path: 'notes.md',
      content: 'turn-2',
    });
  });

  // 【補足】tool_requested イベントにハーネスが付けた title（'Write notes.md'）が、承認カードのタイトルに
  // 引き継がれることを検証する。
  it('carries the Harness call title into the approval description', () => {
    const messages = managedEventsToMessages(
      [
        {
          id: 8,
          at: 8,
          type: 'tool_requested',
          sessionId: 's1',
          turnId: 'turn-2',
          data: {
            itemId: 'item_tool_1',
            toolCallId: 'call-1',
            toolName: 'write_file',
            title: 'Write notes.md',
            input: { file_path: 'notes.md', content: 'turn-2' },
          },
        },
      ],
      '[truncated]',
    );
    expect(toManagedPermissionRequest(action, messages).title).toBe(
      'Write notes.md',
    );
  });

  // 【補足】後続ターン（turn-3）に同じ call-1 がある場合でも、アクションのターン（turn-2）の行を選ぶことを、
  // toolGroup 形式と itemId 形式の両方で検証する。
  it('ignores a call with the same ID in a later Turn', () => {
    // Call IDs restart per Turn, so the later Turn's call must not win.
    // 呼び出し ID はターンごとに振り直されるので、後のターンの呼び出しが選ばれてはならない。
    const messages = [
      toolGroup('turn-2', 'call-1'),
      toolGroup('turn-3', 'call-1'),
    ];
    expect(findManagedApprovalTool(messages, action)?.callId).toBe(
      'turn-2:call-1',
    );
    const itemRows = managedEventsToMessages(
      ['turn-2', 'turn-3'].map((turnId, index) => ({
        id: 10 + index,
        at: 10 + index,
        type: 'tool_started' as const,
        sessionId: 's1',
        turnId,
        data: {
          itemId: `item_tool_${turnId}`,
          toolCallId: 'call-1',
          toolName: 'write_file',
          input: { file_path: 'notes.md', content: turnId },
        },
      })),
      '[truncated]',
    );
    expect(toManagedPermissionRequest(action, itemRows).rawInput).toEqual({
      file_path: 'notes.md',
      content: 'turn-2',
    });
  });
});
