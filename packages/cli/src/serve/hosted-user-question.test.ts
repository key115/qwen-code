/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import {
  HOSTED_QUESTION_POLICY,
  hostedQuestions,
  assertHostedQuestions,
  normalizeHostedQuestionAnswers,
  hostedQuestionDecisionBytes,
} from './hosted-user-question.js';
import {
  HostedToolRecoveryRequiredError,
  HostedWorkspaceToolTurn,
} from './hosted-workspace-tool-turn.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { WORKSPACE_CAPABILITY_DIGEST } from './managed-workspace-activation.js';
import {
  HostedApprovalWaiters,
  resolveHostedAction,
  readHostedActionOptions,
  hostedLiveApprovalPoll,
  endHostedAction,
  type HostedApprovalMode,
} from './hosted-tool-approval.js';
import { findHostedApprovalContinuation } from './hosted-approval-continuation.js';
import { hostedPublicPlanActive } from './hosted-plan-mode.js';

// 【補足】このファイルの役割: hosted-user-question.ts（ask_user_question ツール）のテスト。
// ask_user_question は、モデルが作業途中でユーザーに質問し、選択肢または自由記述で回答を
// もらうためのツール。Hosted ハーネスでは質問を「アクション（Action）」として耐久ストアに記録し、
// クライアントからの回答を待ってから Turn を再開する。
// 前半（describe 'Hosted question protocol'）は純粋関数の単体テストで、質問・回答の検証と、
// 保存用バイト列（正規形 JSON）の形を確認する。
// 後半（it.each(scenarios)）は実際の ManagedSession を一時ディレクトリに作る結合寄りのテストで、
// 承認モード・ツールプロファイル・ワーカー再起動・取り消し/期限切れ・子エージェント等の組み合わせで
// 「質問 → 回答 → ツール結果」の一連の流れが正しく動くかを検証する。
// ワークスペース（実ファイルやシェル）へのアクセスは HostedWorkspaceBroker のメソッドを
// vi.spyOn でモックし、ネットワークや外部プロセス無しで動かしている。

// 【補足】テスト共通の ask_user_question 入力。ラベルが同じ選択肢を 2 つ含めているのは、
// 回答をラベル文字列でなく選択肢 ID（q1o1 / q1o2）で識別していることを確かめるため。
const input = {
  questions: [
    {
      question: 'Which features should be enabled?',
      header: 'Features',
      multiSelect: true,
      options: [
        { label: 'Read, write', description: 'First option' },
        {
          label: 'Read, write',
          description: 'Second option with the same label',
        },
      ],
    },
  ],
};

// 【補足】各テスト後に vi.spyOn で差し替えたメソッドを元に戻す（プロトタイプへのモックが次のテストへ漏れないように）。
afterEach(() => vi.restoreAllMocks());

describe('Hosted question protocol', () => {
  // 【補足】回答の正規化を検証する。
  //   - 選択肢 ID は質問定義の順（q1o1, q1o2）に並べ替えられる（クライアントの送信順に依存しない）。
  //   - 自由記述テキストは中国語・引用符・改行・制御文字を含めて一切変更されない。
  //   - hostedQuestionDecisionBytes が作る保存用 JSON（v=2、inputRevision、policyRevision 付き）が
  //     バイト単位で期待どおり。保存形式が変わると過去の決定と照合できなくなるため、文字列で固定している。
  it('preserves option identity and canonicalizes order without changing text', () => {
    const questions = hostedQuestions(input);
    assertHostedQuestions(questions);
    const answer = normalizeHostedQuestionAnswers(questions, [
      {
        questionId: 'q1',
        optionIds: ['q1o2', 'q1o1'],
        text: '中文 / "quote"\n\u000b',
      },
    ]);
    expect(answer).toEqual([
      {
        questionId: 'q1',
        optionIds: ['q1o1', 'q1o2'],
        text: '中文 / "quote"\n\u000b',
      },
    ]);
    expect(
      hostedQuestionDecisionBytes(answer, 1, HOSTED_QUESTION_POLICY).toString(),
    ).toBe(
      '{"v":2,"answers":[{"questionId":"q1","optionIds":["q1o1","q1o2"],"text":"中文 / \\"quote\\"\\n\\u000b"}],"inputRevision":1,"policyRevision":"hosted-user-question/1"}',
    );
  });

  // 【補足】不正な回答はすべて例外となり、決定が作られないことを検証する。各行の意味:
  //   空配列（未回答）/ 存在しない質問 ID / 選択肢もテキストも無い / 選択肢が空配列 /
  //   選択肢の重複 / 存在しない選択肢 ID / 空白だけのテキスト / 単独サロゲート（不正な UTF-16）/
  //   上限（8192 文字）超えのテキスト / 未知の余分なフィールド。
  // 回答はクライアント由来の信頼できない入力なので、曖昧なものは受け付けず拒否する方針。
  it.each(
    [
      [],
      [{ questionId: 'unknown', optionIds: ['q1o1'] }],
      [{ questionId: 'q1' }],
      [{ questionId: 'q1', optionIds: [] }],
      [{ questionId: 'q1', optionIds: ['q1o1', 'q1o1'] }],
      [{ questionId: 'q1', optionIds: ['unknown'] }],
      [{ questionId: 'q1', text: ' ' }],
      [{ questionId: 'q1', text: '\ud800' }],
      [{ questionId: 'q1', text: 'x'.repeat(8193) }],
      [{ questionId: 'q1', optionIds: ['q1o1'], extra: true }],
    ].map((answer, index) => ({ answer, index })),
  )(
    'rejects invalid answer $index without producing a decision',
    ({ answer }) => {
      expect(() =>
        normalizeHostedQuestionAnswers(hostedQuestions(input), answer),
      ).toThrow();
    },
  );

  // 【補足】単一選択（multiSelect: false）と各種サイズ上限を検証する。
  //   1. 単一選択の質問に「選択肢 + テキスト」の両方を送ると拒否。テキストだけなら受理。
  //   2. 4 問すべてに 8192 文字（マルチバイト）の回答 → 合計が 32 KiB を超えるので拒否。
  //   3. 質問入力全体が 16 KiB を超えると拒否。
  //   4. multiSelect が文字列 'true'（型違い）、質問文の単独サロゲート、未知フィールドも拒否。
  it('requires a single choice or custom text and bounds the aggregate bytes', () => {
    const single = hostedQuestions({
      questions: [{ ...input.questions[0], multiSelect: false }],
    });
    expect(() =>
      normalizeHostedQuestionAnswers(single, [
        { questionId: 'q1', optionIds: ['q1o1'], text: 'both' },
      ]),
    ).toThrow();
    expect(
      normalizeHostedQuestionAnswers(single, [
        { questionId: 'q1', text: 'another approach' },
      ]),
    ).toEqual([{ questionId: 'q1', text: 'another approach' }]);
    const four = hostedQuestions({
      questions: Array.from({ length: 4 }, () => input.questions[0]),
    });
    expect(() =>
      normalizeHostedQuestionAnswers(
        four,
        four.map((q) => ({ questionId: q.id, text: '文'.repeat(8192) })),
      ),
    ).toThrow('32 KiB');
    expect(() =>
      hostedQuestions({ ...input, metadata: { source: 'x'.repeat(16384) } }),
    ).toThrow('16 KiB');
    expect(() =>
      hostedQuestions({
        questions: [{ ...input.questions[0], multiSelect: 'true' }],
      }),
    ).toThrow();
    expect(() =>
      hostedQuestions({
        questions: [{ ...input.questions[0], question: '\ud800' }],
      }),
    ).toThrow();
    expect(() =>
      hostedQuestions({ questions: [{ ...input.questions[0], extra: true }] }),
    ).toThrow();
  });
});

// 【補足】結合テストのシナリオ一覧。各フィールドの意味:
//   - mode: 承認モード（yolo=全自動許可、auto、default=都度確認、auto-edit）。質問はどのモードでも
//     人の回答が必須（requiresHumanDecision）であることを確かめる。
//   - profile: ツールプロファイル（files=ファイル操作のみ、shell=シェル込み。/2, /3 は新しい版）。
//   - restart: 'none'=同じワーカーで回答 / 'waiting'=回答待ち中にワーカーが入れ替わる /
//     'decided'=回答記録後にワーカーが入れ替わる。再起動をまたいで回答が引き継がれるかを検証。
//   - planMode: 計画モード（plan mode）中でも質問ツールが使えて、モードが維持されるか。
//   - terminal: 回答前に取り消し（cancelled）／期限切れ（expired）になるケース。
//   - mixed: 質問と別ツール（write_file）を同じバッチで呼ぶ → 拒否されるべきケース。
//   - local: ワークスペースが local-process プロビジョナーの場合。回答待ちの間はマウントを解放し、
//     回答後に同じランタイムを再取得（acquire）するかを検証。
//   - child: 子エージェント（lineage 付き定義）のセッションでも質問できるか。
//   - cancelAfterAnswerAcquire: 回答後の再 acquire 直後に中断された場合の挙動。
// `...[...].flatMap(...)` はスプレッド構文で、生成した配列要素を展開してこの配列に連結している。
const scenarios: Array<{
  mode: HostedApprovalMode;
  profile: string;
  restart: string;
  planMode: boolean;
  terminal?: 'cancelled' | 'expired';
  mixed?: boolean;
  local?: boolean;
  child?: boolean;
  cancelAfterAnswerAcquire?: boolean;
}> = [
  {
    mode: 'yolo',
    profile: 'hosted-workspace-files/1',
    restart: 'none',
    planMode: false,
    local: true,
    cancelAfterAnswerAcquire: true,
  },
  ...[false, true].flatMap((child) => [
    ...['none', 'waiting', 'decided'].map((restart) => ({
      mode: 'yolo' as const,
      profile: child ? 'hosted-workspace-shell/1' : 'hosted-workspace-files/1',
      restart,
      planMode: false,
      local: true,
      child,
    })),
    ...(['cancelled', 'expired'] as const).map((terminal) => ({
      mode: 'yolo' as const,
      profile: child ? 'hosted-workspace-shell/1' : 'hosted-workspace-files/1',
      restart: 'none',
      planMode: false,
      local: true,
      child,
      terminal,
    })),
  ]),
  ...(['yolo', 'auto', 'default', 'auto-edit'] as const).map((mode) => ({
    mode,
    profile: 'hosted-workspace-files/1',
    restart: 'none',
    planMode: false,
  })),
  ...['hosted-workspace-files/1', 'hosted-workspace-shell/1'].flatMap(
    (profile) =>
      ['waiting', 'decided'].map((restart) => ({
        mode: 'yolo' as const,
        profile,
        restart,
        planMode: false,
      })),
  ),
  {
    mode: 'yolo' as const,
    profile: 'hosted-workspace-shell/1',
    restart: 'waiting',
    planMode: true,
  },
  ...['hosted-workspace-files/2', 'hosted-workspace-files/3'].map(
    (profile) => ({
      mode: 'yolo' as const,
      profile,
      restart: 'none',
      planMode: false,
    }),
  ),
  ...(['cancelled', 'expired'] as const).map((terminal) => ({
    mode: 'yolo' as const,
    profile: 'hosted-workspace-files/1',
    restart: 'none',
    planMode: false,
    terminal,
  })),
  {
    mode: 'yolo',
    profile: 'hosted-workspace-files/1',
    restart: 'none',
    planMode: false,
    mixed: true,
  },
];

it.each(scenarios)(
  'handles the original question ($mode, $profile, restart=$restart, plan=$planMode, terminal=$terminal, mixed=$mixed, local=$local, child=$child, cancelAfterAnswerAcquire=$cancelAfterAnswerAcquire)',
  // 【補足】テスト全体の流れ:
  //   1. 一時ディレクトリに ManagedSession を作り、ユーザー入力（submitInput）を登録する。
  //   2. HostedWorkspaceBroker の各メソッドをモックし、HostedWorkspaceToolTurn を作る。
  //   3. モデルが ask_user_question を呼んだ体で turn.execute() を開始する（完了は待たない）。
  //   4. セッションが await_action（回答待ち）になり、質問アクションが登録されるのを待つ。
  //   5. シナリオに応じて取り消し・期限切れ・ワーカー再起動を起こし、回答を送る。
  //   6. ツール結果に回答内容が入り、ワークスペースのツール実行（prepare/execute）が
  //      一度も呼ばれていないこと等を確認する。
  async ({
    mode,
    profile,
    restart,
    planMode,
    terminal,
    mixed,
    local,
    child,
    cancelAfterAnswerAcquire,
  }) => {
    const root = await mkdtemp(path.join(tmpdir(), 'managed-user-questions-'));
    const sessionKey = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: randomUUID(),
    };
    const promptId = randomUUID();
    const parentSessionId = randomUUID();
    const sessionOptions = {
      runtimeBaseDir: root,
      cwd: root,
      transcriptPath: path.join(root, 'transcript.jsonl'),
      sessionId: sessionKey.sessionId,
      sessionKey,
      version: 'question-test',
      activationLeaseDurationMs: 60000,
    };
    // 【補足】セッション定義・入力本文などを保存するローカルのリソースストア。publish() で
    // 内容を保存し、その参照（ref）をセッションのジャーナルに記録する。
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: root,
      sessionKey,
    });
    let session = await openManagedSession({
      ...sessionOptions,
      workerId: 'original',
      create: {
        definitionRef: await resources.publish(
          'managed-definition',
          Buffer.from(
            JSON.stringify({
              engine: 'managed',
              toolProfile: profile,
              ...(child
                ? {
                    publicChildAgentsVersion: 1,
                    lineage: {
                      depth: 1,
                      parentSessionId,
                      rootSessionId: parentSessionId,
                      parentChildRunId: 'child-run',
                    },
                  }
                : {}),
            }),
          ),
        ),
        rootSnapshotRef: await resources.publish(
          'managed-root',
          Buffer.from('{}'),
        ),
        createdBy: 'question-test',
      },
    });
    // 【補足】controller は Turn 全体の中断シグナル（AbortSignal）。取り消しシナリオや後片付けで abort する。
    // running は実行中の turn.execute() の Promise。例外も値として受け取るため .catch((error) => error) を付けている。
    const controller = new AbortController();
    let running: Promise<unknown> | undefined;
    try {
      const content = Buffer.from(
        JSON.stringify([{ type: 'text', text: 'Ask before proceeding' }]),
      );
      // 【補足】ユーザー入力を受理済みとして記録する。admissionRef には承認モード（approvalSelection）を
      // 保存しており、Turn はこれを読んで承認の要否を決める。contentDigest は本文の SHA-256 で、
      // 同じコマンド ID の再送が同じ内容か確認するために使われる。
      await session.authority.submitInput(
        {
          operation: 'submitInput',
          commandId: promptId,
          sessionKey,
          contentDigest: createHash('sha256').update(content).digest('hex'),
        },
        {
          inputId: promptId,
          turnId: promptId,
          source: 'hosted-harness',
          contentRef: await resources.publish('managed-input', content),
          admissionRef: await resources.publish(
            'managed-admission',
            Buffer.from(
              JSON.stringify({
                promptId,
                approvalSelection: {
                  mode,
                  revision: 1,
                  ...(planMode ? { planMode: true } : {}),
                },
              }),
            ),
          ),
          deadline: null,
          wakeReason: 'input',
        },
      );
      // 【補足】ここから HostedWorkspaceBroker（ワークスペース実行環境との仲介役）をプロトタイプ単位でモックする。
      // プロトタイプに spyOn すると、テスト内で new される全インスタンスに効く。
      //   - warm: ランタイムのバインディング情報を設定するだけにし、local シナリオでは provisionerKind を設定。
      //   - acquire: 呼ばれるたびにマウントのクレーム ID を払い出す。2 回目（回答後の再取得）で
      //     cancelAfterAnswerAcquire なら中断する。
      //   - releaseMount: 回答待ちの間にマウントを解放したかを数える。
      //   - prepare / execute: 実体は残したまま spy にし、「質問ツールではワークスペース実行が一切起きない」ことを確認する。
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'resolveCapabilities',
      ).mockResolvedValue();
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'capabilityDigest',
        'get',
      ).mockReturnValue(WORKSPACE_CAPABILITY_DIGEST);
      vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockImplementation(
        async function (this: HostedWorkspaceBroker) {
          this.runtime = {
            bindingId: 'original-binding',
            generation: '1',
            workspaceGeneration: '1',
          };
          this.provisionerKind = local ? 'local-process' : undefined;
        },
      );
      const claims = new WeakMap<HostedWorkspaceBroker, string>();
      let acquisitions = 0;
      const acquire = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'acquire')
        .mockImplementation(async function (this: HostedWorkspaceBroker) {
          claims.set(this, randomUUID());
          if (++acquisitions === 2 && cancelAfterAnswerAcquire)
            controller.abort();
        });
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'mountClaim',
      ).mockImplementation(function (this: HostedWorkspaceBroker) {
        return claims.get(this);
      });
      const releaseMount = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'releaseMount')
        .mockResolvedValue();
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'fileHistory',
      ).mockResolvedValue({
        ownerSessionId: sessionKey.sessionId,
        snapshots: [],
        files: {},
      });
      const prepare = vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare');
      const execute = vi.spyOn(HostedWorkspaceBroker.prototype, 'execute');
      let workspaceContext: string | undefined;
      if (cancelAfterAnswerAcquire)
        vi.spyOn(
          HostedWorkspaceBroker.prototype,
          'workspaceContext',
        ).mockResolvedValue([]);
      // 【補足】waiters は回答待ちの Turn を起こす仕組み。再起動シナリオでは wait() を
      // 「中断されるまで終わらない」実装に差し替え、ワーカーが回答前に止まった状況を再現する。
      const waiters = new HostedApprovalWaiters();
      if (restart !== 'none')
        vi.spyOn(waiters, 'wait').mockImplementation(
          async (_id, _expiry, signal) => {
            await new Promise<void>((resolve) =>
              signal.addEventListener('abort', () => resolve(), { once: true }),
            );
          },
        );
      // 【補足】HostedWorkspaceToolTurn を作るヘルパー。引数は順に、ブローカー接続先（ダミー URL）、
      // セッション、ハーネスハンドル、プロンプト ID、チャット記録の書き込み関数、... 承認設定、
      // ツールプロファイル等のオプション。extra で childDepth / foregroundOnly を上書きできる。
      // 記録書き込み関数はセッションの sink（チャット記録の出力先）へ ChatRecord を書く簡易実装。
      const makeTurn = (
        owner: ManagedSession,
        ownerWaiters: HostedApprovalWaiters,
        extra?: { childDepth?: number; foregroundOnly?: boolean },
      ) =>
        new HostedWorkspaceToolTurn(
          { baseUrl: 'http://127.0.0.1:1', token: 'test-no-network' },
          owner,
          createManagedHarnessHandle(owner),
          promptId,
          async (type, parts, model, identity) => {
            const uuid = identity?.uuid ?? randomUUID();
            await owner.sink.write({
              uuid,
              parentUuid: null,
              sessionId: sessionKey.sessionId,
              timestamp: new Date().toISOString(),
              type,
              model,
              cwd: root,
              version: 'question-test',
              daemonPromptId: promptId,
              message: { role: type === 'assistant' ? 'model' : 'user', parts },
            });
            return uuid;
          },
          () => true,
          undefined,
          undefined,
          {
            settings: {
              mode,
              timeoutMs: terminal === 'expired' ? 1000 : 60000,
            },
            waiters: ownerWaiters,
          },
          {
            profile,
            publicPlanMode: planMode,
            ...(cancelAfterAnswerAcquire
              ? {
                  context: {
                    read: () => workspaceContext,
                    write: (value: string) => {
                      workspaceContext = value;
                    },
                    invalidate: () => {
                      workspaceContext = undefined;
                    },
                  },
                }
              : {}),
            ...(child ? { childDepth: 1 } : {}),
            ...extra,
          },
        );
      await createManagedHarnessHandle(session).ensureRunnable();
      // 【補足】通常のセッションでは、子エージェントとして動く Turn（childDepth: 1）や前面専用
      // （foregroundOnly）の Turn に ask_user_question が広告されないことを確認する。
      // 実装（hosted-workspace-tool-turn.ts の questionsAdmitted()）では、子からの質問は
      // 「公開子エージェント（lineage 付き定義）かつ local-process プロビジョナー」の場合だけ許可される。
      // child シナリオはまさにその許可ケースなので、この否定チェックをスキップしている。
      if (!planMode && !child) {
        for (const extra of [{ childDepth: 1 }, { foregroundOnly: true }])
          expect(
            (
              await makeTurn(session, waiters, extra).declarations(
                controller.signal,
              )
            ).map((tool) => tool.name),
          ).not.toContain('ask_user_question');
      }
      // 【補足】classifier は権限分類器（ツール呼び出しを自動許可してよいか判定する仕組み）のモック。
      // 質問は常に人が答えるべきものなので、最後まで呼ばれないことを確認する。
      const turn = makeTurn(session, waiters);
      const classifier = vi.fn();
      turn.setPermissionClassifier(classifier);
      expect(
        (await turn.declarations(controller.signal)).map((tool) => tool.name),
      ).toContain('ask_user_question');
      const call = {
        name: 'ask_user_question',
        callId: 'question-call',
        args: input,
        isClientInitiated: false,
        prompt_id: promptId,
      };
      const calls = mixed
        ? [
            call,
            {
              ...call,
              name: 'write_file',
              callId: 'mixed-write',
              args: { file_path: 'must-not-exist', content: 'No effects' },
            },
          ]
        : [call];
      running = turn
        .execute(
          calls,
          calls.map((call) => ({
            functionCall: {
              id: call.callId,
              name: call.name,
              args: call.args,
            },
          })),
          'model',
          controller.signal,
        )
        .catch((error) => error);
      // 【補足】mixed: 質問と write_file を同時に呼ぶと「must be the only call」で拒否され、
      // アクションの登録もワークスペースの取得・実行も一切起きないことを確認して終了する。
      if (mixed) {
        expect(JSON.stringify(await running)).toContain(
          'must be the only call',
        );
        expect(
          session.authority
            .eventsInSequenceRange(1, session.authority.committedSequence)
            .some((event) => event.kind === 'action.changed'),
        ).toBe(false);
        expect(HostedWorkspaceBroker.prototype.acquire).not.toHaveBeenCalled();
        expect(prepare).not.toHaveBeenCalled();
        expect(execute).not.toHaveBeenCalled();
        return;
      }
      // 【補足】vi.waitFor は条件が成立するまで再試行する。セッションの実行許可（harnessRunAuthorization）の
      // チェックポイントが await_action（アクション待ち）になったら、その requestId を質問アクションの ID として取る。
      let actionId = '';
      await vi.waitFor(
        async () => {
          const auth = await session.authority.harnessRunAuthorization();
          expect(auth).toMatchObject({
            status: 'runnable',
            checkpoint: { continuation: { phase: 'await_action' } },
          });
          if (auth.status === 'runnable')
            actionId = auth.checkpoint.approval!.requestId;
        },
        { timeout: 15000 },
      );
      const action = session.authority.action(actionId)!;
      if (local) {
        // The mount release follows the same async authority path as the
        // authorization wait above, so it needs that wait's budget rather
        // than vi.waitFor's 1000ms default (#16552).
        // マウントの解放は上の実行許可の待機と同じ非同期の権威（authority）経路をたどるので、
        // vi.waitFor の既定 1000ms ではなく、その待機と同じ時間枠が必要（#16552）。
        // 【補足】local の場合、回答待ちの間にマウントを解放し、後片付け義務（hosted.cleanup が owed）を
        // ジャーナルに残す。保存された継続（continuation）にランタイム情報（local-process）が入っていることも確認。
        await vi.waitFor(() => expect(releaseMount).toHaveBeenCalledOnce(), {
          timeout: 15000,
        });
        expect(acquire).toHaveBeenCalledTimes(1);
        const saved = await findHostedApprovalContinuation(session, promptId);
        expect(saved?.plan.runtime).toMatchObject({
          provisionerKind: 'local-process',
        });
        expect(
          session.authority
            .eventsInSequenceRange(1, session.authority.committedSequence)
            .some(
              (event) =>
                event.kind === 'hosted.cleanup' &&
                event.payload['state'] === 'owed',
            ),
        ).toBe(true);
      }
      // 【補足】アクションのオプションを読み、「人の判断が必須」「質問ポリシー版数」になっていることを確認。
      // その後 hostedLiveApprovalPoll を一度実行しても、yolo 設定でも自動許可されず requested のままであることを確かめる。
      const options = await readHostedActionOptions(session, action);
      expect(options).toMatchObject({
        v: 4,
        requiresHumanDecision: true,
        policyRevision: HOSTED_QUESTION_POLICY,
      });
      expect(action.kind).toBe('question');
      await hostedLiveApprovalPoll(
        session,
        waiters,
        options,
        async () => ({ mode: 'yolo', timeoutMs: 60000 }),
        controller.signal,
      )();
      expect(session.authority.action(actionId)?.state).toBe('requested');
      expect(classifier).not.toHaveBeenCalled();
      // 【補足】正しい回答本文。選択肢を逆順（q1o2, q1o1）で送り、正規化で並べ替えられることも兼ねて検証する。
      // 直後の resolveHostedAction では、ツール承認用の { optionId: 'allow' } 形式を送ると 400（不正リクエスト）になることを確認。
      const body = {
        answers: [
          {
            questionId: 'q1',
            optionIds: ['q1o2', 'q1o1'],
            text: 'Custom, with comma',
          },
        ],
        inputRevision: 1,
        policyRevision: HOSTED_QUESTION_POLICY,
      };
      expect(
        (
          await resolveHostedAction(session, waiters, actionId, {
            optionId: 'allow',
            inputRevision: 1,
            policyRevision: HOSTED_QUESTION_POLICY,
          })
        ).status,
      ).toBe(400);
      // 【補足】terminal: 取り消しなら中断して AbortError、期限切れ（timeoutMs: 1000）なら正常終了を待つ。
      // どちらもアクションは終端状態で決定が無く、その後の回答は 409（競合）で拒否され、
      // ツール結果に回答文が含まれないことを確認する。
      if (terminal) {
        if (terminal === 'cancelled') controller.abort();
        const result = await running;
        if (terminal === 'cancelled')
          expect(result).toMatchObject({ name: 'AbortError' });
        else expect(result).not.toBeInstanceOf(Error);
        expect(session.authority.action(actionId)?.state).toBe(terminal);
        expect(session.authority.action(actionId)?.decisionRef).toBeNull();
        expect(
          (await resolveHostedAction(session, waiters, actionId, body)).status,
        ).toBe(409);
        expect(JSON.stringify(result)).not.toContain(
          'User provided the following answers',
        );
        expect(prepare).not.toHaveBeenCalled();
        expect(execute).not.toHaveBeenCalled();
        if (local) expect(acquire).toHaveBeenCalledTimes(1);
        return;
      }
      // 【補足】restart: 'decided' なら、別の waiters で先に回答を記録しておく（旧ワーカーが受け取った想定）。
      // その後セッションを閉じて中断し、新しいワーカー（workerId: 'replacement'）でセッションを開き直す。
      // 再オープン後もアクション状態（requested / decided）がジャーナルから復元されていることを確認する。
      if (restart === 'decided')
        expect(
          (
            await resolveHostedAction(
              session,
              new HostedApprovalWaiters(),
              actionId,
              body,
            )
          ).status,
        ).toBe(200);
      if (restart !== 'none') {
        await session.close();
        controller.abort();
        await running;
        session = await openManagedSession({
          ...sessionOptions,
          workerId: 'replacement',
        });
        expect(session.authority.action(actionId)?.state).toBe(
          restart === 'waiting' ? 'requested' : 'decided',
        );
      }
      // 【補足】回答の冪等性を検証する:
      //   - 回答を送ると 200。
      //   - 選択肢の順序だけ違う同じ回答の再送も 200（正規化後に同一なので冪等）。
      //   - 内容が異なる回答は 409（既に別の決定が記録済み）。
      expect(
        (await resolveHostedAction(session, waiters, actionId, body)).status,
      ).toBe(200);
      expect(
        (
          await resolveHostedAction(session, waiters, actionId, {
            ...body,
            answers: [{ ...body.answers[0], optionIds: ['q1o1', 'q1o2'] }],
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await resolveHostedAction(session, waiters, actionId, {
            ...body,
            answers: [{ questionId: 'q1', optionIds: ['q1o1'] }],
          })
        ).status,
      ).toBe(409);
      // 【補足】再起動なしなら元の Turn の完了を待つ。再起動ありなら、保存された継続（continuation）を探し、
      // 耐久待機を解消して継続を引き取り（adopt）、resumeSavedNativeBatch で新しい Turn から再開する。
      let result;
      if (restart === 'none') result = await running;
      else {
        const saved = await findHostedApprovalContinuation(session, promptId);
        expect(saved?.plan.actionId).toBe(actionId);
        const harness = createManagedHarnessHandle(session);
        await harness.resolveDurableWait();
        await harness.adoptPreparedContinuation(promptId);
        result = await makeTurn(
          session,
          new HostedApprovalWaiters(),
        ).resumeSavedNativeBatch(saved!, 1, new AbortController().signal);
      }
      // 【補足】回答後の再 acquire 直後に中断されたケース: 回答は decided のまま残り、結果は
      // 復旧要求エラー（HostedToolRecoveryRequiredError）ではなく中断理由そのものになることを確認する。
      if (cancelAfterAnswerAcquire) {
        expect(acquire).toHaveBeenCalledTimes(2);
        expect(acquire).toHaveBeenLastCalledWith({
          runtimeBindingId: 'original-binding',
          generation: '1',
        });
        expect(session.authority.action(actionId)?.state).toBe('decided');
        expect(result).not.toBeInstanceOf(HostedToolRecoveryRequiredError);
        expect(result).toBe(controller.signal.reason);
        expect(prepare).not.toHaveBeenCalled();
        expect(execute).not.toHaveBeenCalled();
        return;
      }
      // 【補足】正常系の最終確認:
      //   - local なら同じランタイム（original-binding, generation 1）を再取得している。
      //   - ツール結果に選択肢ラベルと自由記述が含まれる。
      //   - ワークスペースの prepare/execute は呼ばれず、tool_result 記録は 1 件だけ。
      //   - 継続は消費済みで残っていない。計画モードは維持されている。
      //   - 決定済みのアクションに後から endHostedAction(cancelled) しても decided のまま（決定が勝つ）。
      expect(result).not.toBeInstanceOf(Error);
      if (local) {
        expect(acquire).toHaveBeenLastCalledWith({
          runtimeBindingId: 'original-binding',
          generation: '1',
        });
        expect(acquire).toHaveBeenCalledTimes(2);
      }
      expect(JSON.stringify(result)).toContain('Selected q1o2: Read, write');
      expect(JSON.stringify(result)).toContain('Custom, with comma');
      expect(prepare).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(
        (await session.sink.project()).filter(
          (item) => item.type === 'tool_result',
        ),
      ).toHaveLength(1);
      expect(
        await findHostedApprovalContinuation(session, promptId),
      ).toBeUndefined();
      if (planMode)
        expect(await hostedPublicPlanActive(session, promptId)).toBe(true);
      await endHostedAction(session, actionId, 'cancelled');
      expect(session.authority.action(actionId)?.state).toBe('decided');
    } finally {
      // 【補足】後片付け: 実行中の Turn を中断して完了を待ち、セッションを閉じて一時ディレクトリを消す。
      controller.abort();
      if (running) await running;
      await session.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  45000,
);
