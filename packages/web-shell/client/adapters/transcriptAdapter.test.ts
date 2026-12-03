import { describe, expect, it } from 'vitest';
import type {
  DaemonTranscriptBlock,
  DaemonTranscriptState,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  extractPendingPermission,
  isAskUserPermissionBlock,
} from './transcriptAdapter';
import { isAskUserPermission } from '../utils/askUserPermission';

// 【補足】このファイルの役割: transcriptAdapter.ts のテスト。
// daemon のトランスクリプト（会話ログのブロック列）から「未解決の権限確認要求」を取り出して
// UI の確認ダイアログ用データ（PermissionRequest）に変換する extractPendingPermission() と、
// その軽量版の判定関数 isAskUserPermissionBlock() を検証する。
// 権限ダイアログはユーザーが「このツール実行を許可するか」を判断する画面なので、
//   - モデルが作った入力を省略・改ざんせず正確に見せること
//   - 制御文字などで表示を偽装されないこと
//   - 内部メタデータを本文として誤表示しないこと
// が重要であり、それらを中心にテストしている。

// 【補足】ブロック配列から最小限の DaemonTranscriptState を組み立てるテスト用ヘルパー。
// extractPendingPermission() 自体はブロック配列しか見ないが、実際の呼び出し側と同じく
// state.blocks を渡す形にそろえるために使っている。各インデックス類は空で十分。
function state(blocks: DaemonTranscriptBlock[]): DaemonTranscriptState {
  return {
    blocks,
    blockIndexById: Object.fromEntries(
      blocks.map((block, index) => [block.id, index]),
    ),
    activeAssistantBlockByParent: {},
    activeThoughtBlockByParent: {},
    toolBlockByCallId: {},
    trimmedToolNotificationByCallId: {},
    permissionBlockByRequestId: {},
    toolProgress: {},
    nextOrdinal: blocks.length,
    now: Date.now(),
    maxBlocks: 1000,
    awaitingResync: false,
    resyncRequiredCount: 0,
  };
}

describe('extractPendingPermission', () => {
  // 【補足】toolCall 部分だけを差し替えられる、汎用（generic プレビュー）の未解決権限ブロックを作るヘルパー。
  // title は '{}' にしてあり、「本文が無いとき title にフォールバックした」ことが見分けられるようにしている。
  const genericPermission = (
    toolCall: Record<string, unknown>,
  ): DaemonTranscriptBlock => ({
    id: 'permission-input',
    kind: 'permission',
    requestId: 'request-input',
    sessionId: 'session-input',
    title: '{}',
    options: [],
    toolCall,
    preview: { kind: 'generic' },
    createdAt: 1,
    updatedAt: 1,
  });

  // 【補足】ツールが説明用の content を持たない場合、入力パラメータそのものを JSON で本文に表示する。
  // 入力の置き場所は rawInput / input / args のどれでも受け付ける（送信元の形式差の吸収）。
  // テストデータの工夫:
  //   - 絵文字 3980 個の長い文字列と末尾の 'END  ' → 途中で切り詰められず「完全に」表示されること
  //   - \u202e（右から左への書き換え制御）・\u0085（C1 制御文字）・\u{e0001}（タグ文字）
  //     → 見えない文字がそのまま出ず \uXXXX にエスケープされること（表示偽装の防止）
  //   - それでも JSON.parse すれば元の入力と一致すること（エスケープが情報を壊さない）
  //   - rawInput には元のオブジェクトが同一参照のまま入ること
  it.each(['rawInput', 'input', 'args'])(
    'shows complete literal %s when a generic tool has no content',
    (field) => {
      const input = {
        content:
          '  ' + '😀'.repeat(3980) + '\n"quote"\u202e\u0085\u{e0001} END  ',
      };
      const permission = extractPendingPermission([
        genericPermission({ [field]: input }),
      ]);
      expect(permission?.contentIsInput).toBe(true);
      const block = permission?.content[0];
      expect(block?.type).toBe('text');
      const text = block?.type === 'text' ? block.text! : '';
      expect(JSON.parse(text)).toEqual(input);
      expect(text).not.toMatch(/[\u0085\p{Cf}]/u);
      expect(text).toContain('END  ');
      expect(permission?.rawInput).toBe(input);
    },
  );

  // 【補足】入力が空オブジェクトなら '{}' を入力として出さず、タイトルにフォールバックする
  // （ここでは title がたまたま '{}' なので content は '{}' だが、contentIsInput が付かない点で区別する）。
  it('does not surface an empty parameter object as the approval body', () => {
    const permission = extractPendingPermission([
      genericPermission({ rawInput: {} }),
    ]);
    expect(permission?.content).toEqual([{ type: 'text', text: '{}' }]);
    expect(permission?.contentIsInput).toBeUndefined();
  });

  // 【補足】タイトルと入力プレビューが同じ文字列でも「重複だから」と本文を省略しないことを確認する。
  it('does not hide a parameter preview identical to the title', () => {
    const input = { key: 'value' };
    const text = JSON.stringify(input, null, 2);
    expect(
      extractPendingPermission([
        { ...genericPermission({ rawInput: input }), title: text },
      ]),
    ).toMatchObject({
      title: text,
      content: [{ type: 'text', text }],
      contentIsInput: true,
    });
  });

  // 【補足】ツールが明示的な説明テキストや diff を content に持つ場合はそれを優先し、
  // 入力パラメータ（privateParameter）は本文に一切出さないことを確認する。
  // テキストの場合は { type: 'content', content: { type: 'text' } } の入れ子が平らな text ブロックに変換される。
  it('preserves explicit content and diff previews', () => {
    for (const content of [
      [
        {
          type: 'content',
          content: { type: 'text', text: 'Explicit explanation' },
        },
      ],
      [{ type: 'diff', path: 'file.ts', oldText: '', newText: 'new content' }],
    ]) {
      const permission = extractPendingPermission([
        genericPermission({
          rawInput: { privateParameter: 'not a preview' },
          content,
        }),
      ]);
      expect(permission?.contentIsInput).toBeUndefined();
      expect(permission?.content).toEqual(
        content[0].type === 'diff'
          ? content
          : [{ type: 'text', text: 'Explicit explanation' }],
      );
      expect(JSON.stringify(permission?.content)).not.toContain(
        'privateParameter',
      );
    }
  });

  // 【補足】diff のパスや本文に含まれる制御文字（ここでは \u202e）も、表示前にエスケープされることを確認する。
  // ファイル名を逆向き表示にして別のファイルに見せかける、といった偽装を防ぐため。
  it('escapes control characters in diff previews', () => {
    const permission = extractPendingPermission([
      genericPermission({
        content: [
          {
            type: 'diff',
            path: 'safe\u202e.txt',
            oldText: 'old\u202e',
            newText: 'new\u202e',
          },
        ],
      }),
    ]);

    expect(permission?.content).toEqual([
      {
        type: 'diff',
        path: 'safe\\u202e.txt',
        oldText: 'old\\u202e',
        newText: 'new\\u202e',
      },
    ]);
  });

  // 【補足】rawInput 等が無い toolCall の場合、toolCallId・status・_meta といった管理用メタデータを
  // 「入力パラメータ」と誤解して本文に表示しないことを確認する（タイトルにフォールバックする）。
  it('does not turn toolCall metadata into a parameter preview', () => {
    const permission = extractPendingPermission([
      genericPermission({
        toolCallId: 'call',
        status: 'pending',
        _meta: { toolName: 'mcp__sample__write' },
      }),
    ]);
    expect(permission?.content).toEqual([{ type: 'text', text: '{}' }]);
    expect(permission?.contentIsInput).toBeUndefined();
  });

  // 【補足】AskUserQuestion（モデルがユーザーに質問するツール）の権限要求を変換したとき、
  // 選択肢の id/label/kind と、質問 UI が使う rawInput.questions が正しく取り出されることを確認する。
  // 中国語のデータは多言語文字列がそのまま保持されることの確認も兼ねている。
  // 【補足】`as DaemonTranscriptBlock` は TS の型アサーション（Java のキャストに近いが実行時検査はしない）。
  it('extracts pending AskUserQuestion options and raw input', () => {
    const permission = {
      id: 'perm-1',
      kind: 'permission',
      requestId: 'request-1',
      sessionId: 'session-1',
      title: 'Ask user 1 question',
      options: [
        {
          optionId: 'proceed_once',
          label: 'Submit',
          raw: { kind: 'allow_once', name: 'Submit' },
        },
        {
          optionId: 'cancel',
          label: 'Cancel',
          raw: { kind: 'reject_once', name: 'Cancel' },
        },
      ],
      toolCall: {
        rawInput: {
          questions: [
            {
              header: '姓名',
              question: '请问学生姓名是什么？',
              options: [{ label: '张三', description: '示例姓名' }],
            },
          ],
        },
      },
      preview: { kind: 'generic' },
      createdAt: 1,
      updatedAt: 1,
    } as DaemonTranscriptBlock;

    expect(extractPendingPermission(state([permission]).blocks)).toMatchObject({
      id: 'request-1',
      sessionId: 'session-1',
      title: 'Ask user 1 question',
      options: [
        { id: 'proceed_once', label: 'Submit', kind: 'allow_once' },
        { id: 'cancel', label: 'Cancel', kind: 'reject_once' },
      ],
      rawInput: {
        questions: [
          {
            header: '姓名',
            question: '请问学生姓名是什么？',
            options: [{ label: '张三', description: '示例姓名' }],
          },
        ],
      },
    });
  });

  // 【補足】以下 2 つと末尾の 1 つは toolCallId の取り出し順の確認:
  // toolCall.toolCallId → 無ければ toolCall.id → どちらも無ければ undefined。
  // toolCallId は権限ダイアログと、トランスクリプト上の対応するツール呼び出し表示を結び付けるのに使う。
  it('extracts toolCallId from toolCall.toolCallId', () => {
    const permission = {
      id: 'perm-tc1',
      kind: 'permission',
      sessionId: 'session-1',
      requestId: 'request-tc1',
      resolved: undefined,
      title: 'Bash: ls',
      options: [{ optionId: 'allow', label: 'Allow', raw: {} }],
      toolCall: { toolCallId: 'call-abc', rawInput: {} },
      preview: { kind: 'generic' },
      createdAt: 1,
      updatedAt: 1,
      clientReceivedAt: 1,
    } as DaemonTranscriptBlock;

    const result = extractPendingPermission(state([permission]).blocks);
    expect(result?.toolCallId).toBe('call-abc');
  });

  it('falls back to toolCall.id when toolCallId is absent', () => {
    const permission = {
      id: 'perm-tc2',
      kind: 'permission',
      sessionId: 'session-1',
      requestId: 'request-tc2',
      resolved: undefined,
      title: 'Bash: pwd',
      options: [{ optionId: 'allow', label: 'Allow', raw: {} }],
      toolCall: { id: 'call-xyz', rawInput: {} },
      preview: { kind: 'generic' },
      createdAt: 1,
      updatedAt: 1,
      clientReceivedAt: 1,
    } as DaemonTranscriptBlock;

    const result = extractPendingPermission(state([permission]).blocks);
    expect(result?.toolCallId).toBe('call-xyz');
  });

  // 【補足】ツール名はタイトル（'Agent: ...'）や kind（'other'）からではなく、_meta.toolName から取ることを確認する。
  it('extracts the canonical toolName from toolCall._meta', () => {
    const permission = {
      id: 'perm-agent',
      kind: 'permission',
      sessionId: 'session-1',
      requestId: 'request-agent',
      resolved: undefined,
      title: 'Agent: probe agent kind',
      options: [{ optionId: 'allow', label: 'Allow', raw: {} }],
      toolCall: {
        toolCallId: 'call-agent',
        kind: 'other',
        _meta: { toolName: 'agent' },
        rawInput: {},
      },
      preview: { kind: 'generic' },
      createdAt: 1,
      updatedAt: 1,
      clientReceivedAt: 1,
    } as DaemonTranscriptBlock;

    const result = extractPendingPermission(state([permission]).blocks);
    expect(result?.toolName).toBe('agent');
  });

  // 【補足】プランモード終了（exit_plan_mode）の承認要求では、content のテキスト（計画本文）が本文になり、
  // _meta.qwenTodoApproval から planId / sourceCallId が todoPlan として取り出されることを確認する。
  // UI はこれを使って「どの TODO 計画の承認か」を表示する【推測】。
  it('extracts the plan body from exit-plan permission content', () => {
    const permission = {
      id: 'perm-plan',
      kind: 'permission',
      sessionId: 'session-1',
      requestId: 'request-plan',
      title: 'Plan:',
      options: [{ optionId: 'allow', label: 'Allow', raw: {} }],
      toolCall: {
        toolCallId: 'call-plan',
        kind: 'switch_mode',
        _meta: {
          toolName: 'exit_plan_mode',
          qwenTodoApproval: {
            planId: 'plan-1',
            sourceCallId: 'todo-call-1',
          },
        },
        content: [
          {
            type: 'content',
            content: { type: 'text', text: '1. Prepare\n2. Ship' },
          },
        ],
        rawInput: { plan: '1. Prepare\n2. Ship' },
      },
      preview: { kind: 'generic' },
      createdAt: 1,
      updatedAt: 1,
    } as DaemonTranscriptBlock;

    expect(extractPendingPermission(state([permission]).blocks)).toMatchObject({
      toolKind: 'switch_mode',
      toolName: 'exit_plan_mode',
      todoPlan: { planId: 'plan-1', sourceCallId: 'todo-call-1' },
      content: [{ type: 'text', text: '1. Prepare\n2. Ship' }],
    });
  });

  it('leaves toolName undefined when _meta is absent', () => {
    const permission = {
      id: 'perm-no-meta',
      kind: 'permission',
      sessionId: 'session-1',
      requestId: 'request-no-meta',
      resolved: undefined,
      title: 'Bash: ls',
      options: [{ optionId: 'allow', label: 'Allow', raw: {} }],
      toolCall: { toolCallId: 'call-bash', rawInput: {} },
      preview: { kind: 'generic' },
      createdAt: 1,
      updatedAt: 1,
      clientReceivedAt: 1,
    } as DaemonTranscriptBlock;

    const result = extractPendingPermission(state([permission]).blocks);
    expect(result?.toolName).toBeUndefined();
  });

  it('returns undefined toolCallId when toolCall has neither field', () => {
    const permission = {
      id: 'perm-tc3',
      kind: 'permission',
      sessionId: 'session-1',
      requestId: 'request-tc3',
      resolved: undefined,
      title: 'Read: file',
      options: [{ optionId: 'allow', label: 'Allow', raw: {} }],
      toolCall: { rawInput: {} },
      preview: { kind: 'generic' },
      createdAt: 1,
      updatedAt: 1,
      clientReceivedAt: 1,
    } as DaemonTranscriptBlock;

    const result = extractPendingPermission(state([permission]).blocks);
    expect(result?.toolCallId).toBeUndefined();
  });
});

// 【補足】isAskUserPermissionBlock() は「ユーザーへの質問ツールの権限要求か」を、本文の組み立てを省いて
// 安く判定する関数。毎レンダー呼ばれるため軽量版が存在する。ここでは結果が正式な経路
// isAskUserPermission(extractPendingPermission(...)) と常に一致することを検証する（2 つの実装のずれ防止）。
describe('isAskUserPermissionBlock', () => {
  const permissionBlock = (
    toolCall: Record<string, unknown>,
    resolved?: unknown,
  ): DaemonTranscriptBlock =>
    ({
      id: 'perm-classify',
      kind: 'permission',
      requestId: 'req-classify',
      sessionId: 'session-classify',
      title: 'permission',
      resolved,
      options: [],
      toolCall,
      preview: { kind: 'generic' },
      createdAt: 1,
      updatedAt: 1,
    }) as DaemonTranscriptBlock;

  // 【補足】テーブル駆動テスト。各行は [toolCall の形, 質問ツールと判定されるべきか]:
  //   - questions を rawInput / input / args のどこに持っていても質問扱い
  //   - _meta.toolName が ask_user_question なら質問、別のツール名なら questions があっても質問ではない
  //   - 空入力や exit_plan_mode は質問ではない
  // `%j` はテスト名に値を JSON で埋め込む vitest の書式指定。
  it.each([
    [{ rawInput: { questions: [{ question: 'Q?' }] } }, true],
    [{ input: { questions: [{ question: 'Q?' }] } }, true],
    [{ args: { questions: [{ question: 'Q?' }] } }, true],
    [
      {
        rawInput: { questions: [{ question: 'Q?' }] },
        _meta: { toolName: 'ask_user_question' },
      },
      true,
    ],
    [{ rawInput: {} }, false],
    [
      {
        rawInput: { questions: [{ question: 'Q?' }] },
        _meta: { toolName: 'some_other_tool' },
      },
      false,
    ],
    [
      {
        kind: 'switch_mode',
        _meta: { toolName: 'exit_plan_mode' },
        rawInput: {},
      },
      false,
    ],
  ] as Array<[Record<string, unknown>, boolean]>)(
    'classifies %j as question=%s and matches the canonical extraction',
    (toolCall, expected) => {
      const block = permissionBlock(toolCall);
      expect(isAskUserPermissionBlock(block)).toBe(expected);
      expect(isAskUserPermissionBlock(block)).toBe(
        isAskUserPermission(extractPendingPermission([block])),
      );
    },
  );

  // 【補足】すでに回答済み（resolved）の要求は、質問であっても false。正式な経路でも
  // extractPendingPermission() が null を返すので一致する。
  it('returns false for a resolved permission, like the canonical extraction', () => {
    const block = permissionBlock(
      { rawInput: { questions: [{ question: 'Q?' }] } },
      { outcome: 'selected' },
    );
    expect(isAskUserPermissionBlock(block)).toBe(false);
    expect(isAskUserPermission(extractPendingPermission([block]))).toBe(false);
  });
});
