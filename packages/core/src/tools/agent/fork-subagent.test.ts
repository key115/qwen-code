/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import { describe, expect, it } from 'vitest';
import { ToolNames } from '../tool-names.js';
import {
  buildForkExecutionAllowlist,
  buildForkedMessages,
  FORK_PLACEHOLDER_RESULT,
  normalizeForkTurns,
  resolveForkExecutionAllowedTools,
  selectForkHistory,
  validateForkToolList,
} from './fork-subagent.js';
import {
  content,
  fnCall,
  fnResponse,
  modelText,
  userText,
} from '../../test-utils/model-fixtures.js';

// 【補足】このファイルの役割: fork-subagent.ts の純粋関数（副作用のない関数）群のユニットテスト。
// フォーク（fork）とは、親エージェントの会話履歴を引き継いだ子エージェントを起動する仕組みで、
// 呼び出し元は packages/core/src/tools/agent/agent.ts（AgentTool）や
// packages/core/src/agents/background-agent-resume.ts。ここでは次を検証する:
//   - フォークが実行できるツールの許可リスト（allowlist）の作り方
//   - ツール一覧の書式検証（ワイルドカードの扱い）
//   - 親の履歴から何ターン分を子へ渡すか（selectForkHistory）
//   - 子に渡す最初のメッセージ組み立て（兄弟フォークの指示を漏らさないこと）
// 会話データは @google/genai の Content 型（role と parts を持つメッセージ）で、
// test-utils/model-fixtures.ts のヘルパー（userText, modelText, fnCall 等）で簡潔に作っている。
describe('buildForkExecutionAllowlist', () => {
  // 【補足】親モデルに「宣言（advertise）」されているツール。TOOL_SEARCH / TOOL_CALL は
  // 遅延ロードされるツール（MCP 等）へ到達するための橋渡し（bridge）ツール。
  const advertisedTools = [
    ToolNames.READ_FILE,
    ToolNames.TOOL_SEARCH,
    ToolNames.TOOL_CALL,
  ];

  // 【補足】明示的な空配列（全拒否）を渡したとき、橋渡しツールを勝手に追加して
  // 権限を広げてしまわないことを検証する。
  it('preserves an explicit empty deny-all list', () => {
    expect(
      buildForkExecutionAllowlist([], [ToolNames.READ_FILE], advertisedTools),
    ).toEqual([]);
  });

  // 【補足】1 件以上の明示指定がある場合は、親に宣言されている tool_search / tool_call が
  // 自動で追加されること（無いと遅延ロードツールに到達できない）を検証する。
  it('keeps both bridge tools for a non-empty explicit request', () => {
    expect(
      buildForkExecutionAllowlist(
        [ToolNames.READ_FILE],
        [ToolNames.READ_FILE],
        advertisedTools,
      ),
    ).toEqual([
      ToolNames.READ_FILE,
      ToolNames.TOOL_SEARCH,
      ToolNames.TOOL_CALL,
    ]);
  });
});

// 【補足】display_image（画像をユーザー画面に表示するツール）はメインセッション専用。
// フォークにはプロンプトキャッシュを揃えるため宣言だけは見せるが、実行は禁止する。
// その「実行可能ツール」の計算が正しいかを検証する。戻り値 undefined は「制限なし」、[] は「全拒否」。
describe('resolveForkExecutionAllowedTools', () => {
  const parentTools = [
    ToolNames.READ_FILE,
    ToolNames.DISPLAY_IMAGE,
    ToolNames.EDIT,
  ];

  // 【補足】display_image が宣言されていなければ何も除く必要がないので、「制限なし」のまま。
  it('preserves unrestricted execution when display_image is not advertised', () => {
    expect(
      resolveForkExecutionAllowedTools([ToolNames.READ_FILE], undefined),
    ).toBeUndefined();
  });

  // 【補足】明示リストから display_image だけが取り除かれ、他（GLOB など）は残ること。
  it('filters display_image from an explicit allowlist', () => {
    expect(
      resolveForkExecutionAllowedTools(parentTools, [
        ...parentTools,
        ToolNames.GLOB,
      ]),
    ).toEqual([ToolNames.READ_FILE, ToolNames.EDIT, ToolNames.GLOB]);
  });

  // 【補足】モデルが fork_tools パラメータで display_image を明示的に要求しても再有効化できないこと。
  it('cannot re-enable display_image through fork_tools', () => {
    expect(
      resolveForkExecutionAllowedTools(parentTools, [
        ToolNames.DISPLAY_IMAGE,
        ToolNames.READ_FILE,
      ]),
    ).toEqual([ToolNames.READ_FILE]);
  });

  // 【補足】「制限なし から display_image を除く」は有限リストで表せないため、
  // 安全側（fail closed）に倒して全拒否 [] になること。undefined を返すと display_image を含め
  // 何でも実行できてしまう、という事故を防ぐテスト。
  it('fails closed when display_image is advertised without an allowlist', () => {
    expect(resolveForkExecutionAllowedTools(parentTools, undefined)).toEqual(
      [],
    );
  });
});

// 【補足】フォークのツール一覧（インライン指定やプロファイルの tools）の書式検証。
// 問題なければ undefined、問題があればエラーメッセージ文字列を返す関数。
describe('validateForkToolList', () => {
  // 【補足】空配列（全拒否）、通常名、全 MCP ツール（mcp__*）、特定 MCP サーバーの接頭辞指定が有効であること。
  it('accepts the inline fork tool contract, including deny-all', () => {
    expect(validateForkToolList([])).toBeUndefined();
    expect(
      validateForkToolList(['read_file', 'mcp__*', 'mcp__github__read_*']),
    ).toBeUndefined();
  });

  // 【補足】null（配列でない）・前後空白付きの名前・裸の "*"（全許可）・途中に * がある形を拒否すること。
  it.each([
    { tools: null, expected: /array of non-empty tool names/ },
    { tools: [' read_file'], expected: /array of non-empty tool names/ },
    { tools: ['*'], expected: /does not accept/ },
    { tools: ['mcp__github__*__read'], expected: /wildcard entries/ },
  ])('rejects an invalid tool list $tools', ({ tools, expected }) => {
    expect(validateForkToolList(tools)).toMatch(expected);
  });
});

// 【補足】selectForkHistory(history, turns) は親の会話履歴から、直近 turns 個の「本物のユーザーターン」
// 以降だけを切り出して子フォークへ渡す関数。'all' なら全履歴。
// 「本物のユーザーターン」に数えないもの: 起動時の <system-reminder> だけのメッセージ、
// ツール結果（functionResponse）、履歴圧縮（compaction）後の要約メッセージ、空のメッセージ。
// これを誤ると、子に渡す文脈が多すぎ（トークン浪費）たり少なすぎ（タスクの意図が伝わらない）たりする。
describe('selectForkHistory', () => {
  // 【補足】以下はテスト用の会話部品。startup は起動時に挿入される合成（synthetic）メッセージ、
  // toolCall / toolResult は call-1 という ID で対になったツール呼び出しとその結果。
  const startup: Content = userText(
    '<system-reminder>\nstartup\n</system-reminder>',
  );
  const firstUser: Content = userText('first question');
  const firstModel: Content = modelText('first answer');
  const toolCall: Content = content(
    'model',
    fnCall('read_file', { path: 'a.ts' }, 'call-1'),
  );
  const toolResult: Content = content(
    'user',
    fnResponse('read_file', { output: 'file contents' }, 'call-1'),
  );
  const secondUser: Content = userText('second question');
  const secondModel: Content = modelText('second answer');

  // 【補足】normalizeForkTurns: 未指定は 'all'、文字列 '3' は数値 3 に変換されること。
  it('defaults to all and normalizes explicit values', () => {
    expect(normalizeForkTurns(undefined)).toBe('all');
    expect(normalizeForkTurns('all')).toBe('all');
    expect(normalizeForkTurns('3')).toBe(3);
  });

  it('preserves all history when no bounded window is requested', () => {
    expect(selectForkHistory([startup, firstUser, firstModel], 'all')).toEqual([
      startup,
      firstUser,
      firstModel,
    ]);
  });

  // 【補足】ツール結果は role が 'user' だが「ユーザーの発言」ではない。turns=1 のとき、
  // ツール結果を 1 ターンと数えずに、最後の本物のユーザー発言（secondUser）以降を返すこと。
  it('counts real user turns rather than tool responses', () => {
    expect(
      selectForkHistory(
        [
          startup,
          firstUser,
          toolCall,
          toolResult,
          firstModel,
          secondUser,
          secondModel,
        ],
        1,
      ),
    ).toEqual([secondUser, secondModel]);
  });

  // 【補足】要求ターン数（3）より実際のターンが少なければ、ある分すべて返す（ただし起動用の合成メッセージは除く）。
  it('keeps all available context when fewer turns exist than requested', () => {
    expect(selectForkHistory([startup, firstUser, firstModel], 3)).toEqual([
      firstUser,
      firstModel,
    ]);
  });

  // 【補足】合成メッセージしかなければ空配列を返す。
  it('returns empty when no real user turns exist after the synthetic prefix', () => {
    expect(selectForkHistory([startup], 1)).toEqual([]);
  });

  // 【補足】履歴圧縮（chat compression）後は「要約」＋「了解しました」の 2 メッセージが先頭に入る。
  // 数値指定のときは、この要約ペアをターンとして数えず、子にも引き継がないこと。
  it('does not count or inherit a compacted-history prefix for a numeric window', () => {
    const compactedSummary: Content = userText(
      'Resume the prior task from this summary.',
    );
    const compactedAck: Content = modelText(
      'Got it. Thanks for the additional context!',
    );

    expect(
      selectForkHistory(
        [startup, compactedSummary, compactedAck, firstUser, firstModel],
        3,
      ),
    ).toEqual([firstUser, firstModel]);
  });

  // 【補足】会話の途中で挿入される <system-reminder> だけのメッセージ（ツール変更通知など）は
  // ユーザーターンとして数えないこと。
  it('does not count pure reminders as user turns', () => {
    const reminder: Content = userText(
      '<system-reminder>\nchanged tools\n</system-reminder>',
    );

    expect(
      selectForkHistory(
        [startup, firstUser, firstModel, reminder, secondUser, secondModel],
        1,
      ),
    ).toEqual([secondUser, secondModel]);
  });

  // 【補足】parts が空のユーザーメッセージはターンとして数えない。そのため turns=1 でも
  // 1 つ前の本物のターン（firstUser）まで遡り、空メッセージとその応答も含めて返す。
  it('does not count empty user content as a real turn', () => {
    const emptyUser: Content = { role: 'user', parts: [] };
    const emptyAck: Content = modelText('ignored empty input');

    expect(
      selectForkHistory(
        [startup, firstUser, firstModel, emptyUser, emptyAck],
        1,
      ),
    ).toEqual([firstUser, firstModel, emptyUser, emptyAck]);
  });

  // 【補足】ツール結果とリマインダー文が 1 メッセージに混在していてもターンとは数えないこと。
  // toolResult.parts! の `!` は非 null アサーション（undefined でないと開発者が保証する TypeScript 構文）。
  it('does not count a tool response mixed with a pure reminder', () => {
    const mixedToolResponse: Content = content('user', ...toolResult.parts!, {
      text: '<system-reminder>\nchanged tools\n</system-reminder>',
    });

    expect(
      selectForkHistory(
        [startup, firstUser, toolCall, mixedToolResponse, firstModel],
        1,
      ),
    ).toEqual([firstUser, toolCall, mixedToolResponse, firstModel]);
  });

  // 【補足】返される履歴は深いコピー（deep copy）であること。ツール結果の中に入れ子になった
  // 画像データが「値は等しい（toEqual）が同一オブジェクトではない（not.toBe）」ことを確認する。
  // 参照を共有すると、子フォークが履歴を書き換えたときに親の履歴まで壊れてしまうため。
  it('does not share nested mutable parts with the parent history', () => {
    const nestedImage = {
      inlineData: { mimeType: 'image/png', data: 'c2hvdA==' },
    };
    const toolResultWithImage: Content = content('user', {
      functionResponse: {
        id: 'call-1',
        name: 'read_file',
        response: { output: 'captured' },
        parts: [nestedImage],
      },
    });

    const inherited = selectForkHistory(
      [startup, firstUser, toolCall, toolResultWithImage, firstModel],
      'all',
    );
    const inheritedNestedImage =
      inherited[3]?.parts?.[0]?.functionResponse?.parts?.[0];

    expect(inheritedNestedImage).toEqual(nestedImage);
    expect(inheritedNestedImage).not.toBe(nestedImage);
  });
});

describe('buildForkedMessages', () => {
  // A model launching several forks in one response: the last model message
  // carries one functionCall per sibling fork, each with its own directive in
  // `args.prompt`.
  //
  // 日本語
  // モデルが 1 回の応答で複数のフォークを起動する場面。最後のモデルメッセージには
  // 兄弟フォークごとに 1 つずつ functionCall が入り、それぞれ `args.prompt` に固有の指示（directive）を持つ。
  // 【補足】buildForkedMessages(自分の指示, 起動メッセージ) は、子フォークの履歴の先頭に置く
  // [モデルメッセージ, ツール結果メッセージ] の 2 件を作る。LLM API は functionCall と
  // functionResponse が ID で対になっていることを要求するため、ダミー応答で対を完成させる。
  const launch: Content = content(
    'model',
    { text: 'Launching two forks.' },
    fnCall(
      'agent',
      {
        subagent_type: 'fork',
        prompt: 'ALPHA_DIRECTIVE',
        description: 'task a',
      },
      'call-a',
    ),
    fnCall(
      'agent',
      {
        subagent_type: 'fork',
        prompt: 'BETA_DIRECTIVE',
        description: 'task b',
      },
      'call-b',
    ),
  );

  it('does not leak sibling fork directives into the forked history', () => {
    const messages = buildForkedMessages('ALPHA_DIRECTIVE', launch);

    // Fork A must not see fork B's directive anywhere in its seed history.
    // フォーク A の初期履歴のどこにも、フォーク B の指示が含まれていてはならない。
    // 【補足】漏れると A が B の仕事まで始めてしまい、作業が重複・衝突する恐れがある。
    expect(JSON.stringify(messages)).not.toContain('BETA_DIRECTIVE');

    // The replayed model message carries no directive text at all — the fork's
    // own directive is delivered separately, so no `args.prompt` should survive.
    // 再現したモデルメッセージには指示文を一切含めない。フォーク自身の指示は別途届けるので、
    // `args.prompt` は残っていてはならない。
    const [assistant] = messages;
    expect(JSON.stringify(assistant)).not.toContain('ALPHA_DIRECTIVE');
  });

  it('preserves function-call pairing and delivers the own directive once', () => {
    const [assistant, toolResult] = buildForkedMessages(
      'ALPHA_DIRECTIVE',
      launch,
    );

    // Non-functionCall parts pass through unchanged.
    // functionCall 以外の part（テキストなど）はそのまま引き継がれる。
    expect(assistant.parts?.[0]?.text).toBe('Launching two forks.');

    // Both calls are retained by id + name so the API can pair the responses.
    // API が応答と対応付けられるよう、両方の呼び出しを id と name 付きで残す。
    const calls = assistant.parts
      ?.filter((part) => part.functionCall)
      .map((part) => part.functionCall);
    expect(calls?.map((call) => call?.id)).toEqual(['call-a', 'call-b']);
    expect(calls?.map((call) => call?.name)).toEqual(['agent', 'agent']);

    // Every retained call has a matching placeholder response.
    // 残した呼び出しすべてに、対応するダミー（placeholder）応答がある。
    const responses = toolResult.parts
      ?.filter((part) => part.functionResponse)
      .map((part) => part.functionResponse);
    expect(responses?.map((response) => response?.id)).toEqual([
      'call-a',
      'call-b',
    ]);
    expect(
      responses?.every(
        (response) =>
          response?.response?.['output'] === FORK_PLACEHOLDER_RESULT,
      ),
    ).toBe(true);

    // The fork's own directive is still delivered, exactly once, via the text.
    // フォーク自身の指示は、テキスト part を通じてちょうど 1 回だけ届けられる（"Directive: ..." の形）。
    const directiveText =
      toolResult.parts?.find((part) => typeof part.text === 'string')?.text ??
      '';
    expect(directiveText).toContain('Directive: ALPHA_DIRECTIVE');
  });
});
