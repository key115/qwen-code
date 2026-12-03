import { expect, test } from '@playwright/test';
import {
  createTranscriptToolCallResultUpdate,
  createTranscriptToolCallStartUpdate,
} from '@qwen-code/acp-bridge/transcriptReplay';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: エージェントがユーザーに質問するツール ask_user_question の呼び出しと、その回答が
// 会話の表示（トランスクリプト）にどう描画されるかを確かめる Playwright E2E テスト。
// 回答済みの質問は「処理済みステップ（Processed、折りたたまれるツール呼び出し群）」に埋もれさせず、
// 質問と回答の Q&A（<dl><dt>質問</dt><dd>回答</dd></dl>）として会話中に見えるまま残すのが仕様。
// 過去イベントは @qwen-code/acp-bridge/transcriptReplay のヘルパーで、デーモンが保存済み記録から再生するのと
// 同じ形式の session_update を作り、モックデーモン（utils/mockDaemon.ts）から流す。

// 【補足】1 本の長いシナリオで次を順に検証する:
// 1. 再生された過去イベント（質問の前後に grep_search、構造化回答・旧形式回答・部分回答の 3 種の質問）を、
//    初回表示とリロード後の 2 回とも同じように描画する
// 2. ライブで届いた質問（tool_call → tool_call_update）が完了すると Q&A 表示になる
// 3. 回答待ちの質問パネル（permission_request で出る ask パネル）の折りたたみ/展開と、回答送信後の Q&A 表示
test('completed questions stay visible outside Processed after reload', async ({
  page,
}, testInfo) => {
  // 【補足】テストデータ:
  // - answer: 改行を含むコード片の回答（pre-wrap で改行が保たれるかの確認用）
  // - resultText: LLM に返すツール結果のテキスト形式。画面にはこの生テキストを出さないことを確認する
  // - legacyText: 構造化された answers を持たない旧形式の結果（rawOutput が文字列だけ）
  // - partialAnswer: 回答文中に「**B**:」を含み、テキスト解析だと質問 B の回答と誤認しうる意地悪なケース
  const answer = 'const greeting = "hello";\nconsole.log(greeting);';
  const resultText = `User has provided the following answers:\n\n**Destination**: Staging\n**Example**: ${answer}`;
  const legacyText =
    'User has provided the following answers:\n\n**Legacy**: Legacy answer';
  const partialAnswer = 'first\n**B**: embedded';
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Please confirm the destination and example code.', {
        id: 1,
      }),
      // 【補足】質問の前後に置く通常のツール呼び出し。これらは「処理済みステップ」に折りたたまれ、既定では見えない。
      toolCallEvent(
        'before',
        'grep_search',
        { pattern: 'before-question' },
        { id: 2 },
      ),
      {
        // 【補足】回答済みの質問（2 問）の開始イベントと結果イベント（id 4）。結果には構造化された answers が入る。
        id: 3,
        v: 1,
        type: 'session_update',
        data: {
          update: createTranscriptToolCallStartUpdate({
            toolName: 'ask_user_question',
            callId: 'ask',
            status: 'in_progress',
            metadata: {
              title: 'Ask user 2 questions',
              kind: 'think',
              locations: [],
            },
            args: {
              questions: [
                {
                  header: 'Destination',
                  question: 'Where should this deploy?',
                  options: [{ label: 'Staging' }, { label: 'Production' }],
                },
                {
                  header: 'Example',
                  question: 'What code should we use?',
                  options: [{ label: 'Example' }, { label: 'Other' }],
                },
              ],
            },
          }),
        },
      },
      {
        id: 4,
        v: 1,
        type: 'session_update',
        data: {
          update: createTranscriptToolCallResultUpdate({
            toolName: 'ask_user_question',
            callId: 'ask',
            success: true,
            resultDisplay: {
              type: 'ask_user_question_answers',
              text: resultText,
              answers: [
                { question: 'Where should this deploy?', answer: 'Staging' },
                { question: 'What code should we use?', answer },
              ],
            },
            message: [
              {
                functionResponse: {
                  name: 'ask_user_question',
                  response: { output: resultText },
                },
              },
            ],
          }),
        },
      },
      {
        // 【補足】旧形式: 完了済みで rawOutput に文字列だけを持つ質問。Q&A として構造化できないので、
        // 「Asked 1 question」の折りたたみボタンの中に生テキストのまま表示される。
        id: 5,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            ...createTranscriptToolCallStartUpdate({
              toolName: 'ask_user_question',
              callId: 'legacy-ask',
              status: 'completed',
              metadata: {
                title: 'Ask user 1 question',
                kind: 'think',
                locations: [],
              },
              args: {
                questions: [
                  {
                    header: 'Legacy',
                    question: 'Legacy question?',
                    options: [{ label: 'Legacy answer' }, { label: 'Other' }],
                  },
                ],
              },
            }),
            rawOutput: legacyText,
          },
        },
      },
      toolCallEvent(
        // 【補足】2 問中 1 問（A）だけ回答された質問。回答文に「**B**:」が含まれても、構造化 answers に基づいて
        // 質問 A だけを表示し、質問 B は出さないことを確認する。
        'partial-ask',
        'ask_user_question',
        {
          questions: [
            { header: 'A', question: 'Question A?' },
            { header: 'B', question: 'Question B?' },
          ],
        },
        {
          id: 6,
          rawOutput: {
            type: 'ask_user_question_answers',
            text: `User has provided the following answers:\n\n**A**: ${partialAnswer}`,
            answers: [{ question: 'Question A?', answer: partialAnswer }],
          },
        },
      ),
      toolCallEvent(
        'after',
        'grep_search',
        { pattern: 'after-question' },
        { id: 7 },
      ),
      assistantTextEvent('Confirmed. I will use those answers.', { id: 8 }),
      turnCompleteEvent('prompt-question', { id: 9 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);

  // 【補足】1 周目は初回表示、2 周目はリロード後。同じアサーションを両方で通すことで、
  // リロード（＝デーモンからの再生）でも表示が変わらないことを確かめる。
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    await expect(page.locator('[data-web-shell-root]')).toBeVisible();
    const connection = await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent(
      replayCompleteEvent({
        sessionId: connection.sessionId,
        replayedCount: scenario.events.length,
      }),
    );
    await expect(page.getByText('Loading...')).toHaveCount(0);
    const list = page.locator('[data-web-shell-message-list]');
    const question = list.getByText('Where should this deploy?', {
      exact: true,
    });
    await expect(question).toBeVisible();
    await expect(
      list.getByText('What code should we use?', { exact: true }),
    ).toBeVisible();
    await expect(list.getByText('Staging', { exact: true })).toBeVisible();
    const questionRow = list.locator('[data-transcript-tool-call-id="ask"]');
    const codeAnswer = questionRow.locator('dd').nth(1);
    await expect(codeAnswer).toHaveText(answer);
    await expect(codeAnswer).toHaveCSS('white-space', 'pre-wrap');
    // 【補足】レイアウト検証: 回答は質問より下に配置され、回答の吹き出しの右端はユーザーメッセージの吹き出しの右端と
    // 1px 以内で揃う（＝ユーザーの発言として右寄せ表示される）。
    const questionBox = await question.boundingBox();
    const answerBox = await questionRow.locator('dd').first().boundingBox();
    expect(answerBox!.y).toBeGreaterThanOrEqual(
      questionBox!.y + questionBox!.height,
    );
    const userBubble = await list
      .locator('[data-web-shell-user-bubble]')
      .boundingBox();
    const answerBubble = await questionRow
      .locator('dl')
      .locator('..')
      .boundingBox();
    expect(
      Math.abs(
        userBubble!.x +
          userBubble!.width -
          answerBubble!.x -
          answerBubble!.width,
      ),
    ).toBeLessThanOrEqual(1);
    // 【補足】前後の grep_search 2 件は「Expand steps（2 tool calls）」に折りたたまれ、生のツール結果テキストは表示されない。
    await expect(
      list.getByRole('button', { name: 'Expand steps', exact: true }),
    ).toBeVisible();
    await expect(list).not.toContainText(
      'User has provided the following answers:',
    );
    await expect(
      list.getByRole('button', { name: 'Expand steps', exact: true }),
    ).toContainText('2 tool calls');
    const partialRow = list.locator(
      '[data-transcript-tool-call-id="partial-ask"]',
    );
    await expect(partialRow.locator('dt')).toHaveText(['Question A?']);
    await expect(partialRow.locator('dd')).toHaveText([partialAnswer]);
    await expect(partialRow).not.toContainText('Question B?');
    // 【補足】旧形式の質問は「Asked 1 question」ボタン（初期は閉じた状態）として、回答吹き出しより左（エージェント側）に表示される。
    // 開くと生テキストが見え、Q&A 構造（dt）は無い。
    const legacySummary = list
      .getByRole('button')
      .filter({ hasText: 'Asked 1 question' });
    await expect(legacySummary).toHaveAttribute('aria-expanded', 'false');
    const legacyBox = await legacySummary.boundingBox();
    expect(legacyBox!.x).toBeLessThan(answerBubble!.x);
    await legacySummary.click();
    const legacyRow = list.locator(
      '[data-transcript-tool-call-id="legacy-ask"]',
    );
    await expect(legacyRow).toContainText(
      'User has provided the following answers:',
    );
    await expect(legacyRow).toContainText('Legacy answer');
    await expect(legacyRow.locator('dt')).toHaveCount(0);
    await legacySummary.click();
    await expect(legacySummary).toHaveAttribute('aria-expanded', 'false');
    // 【補足】ステップを展開・折りたたみしても、回答済み質問は常に 1 つだけ表示されたまま（重複や消失が無い）ことを確認する。
    await expect(list).not.toContainText('before-question');
    await expect(list).not.toContainText('after-question');
    await list
      .getByRole('button', { name: 'Expand steps', exact: true })
      .click();
    await expect(question).toBeVisible();
    await expect(question).toHaveCount(1);
    await list
      .getByRole('button', { name: 'Collapse steps', exact: true })
      .click();
    await expect(question).toBeVisible();
    await expect(question).toHaveCount(1);
  }
  // 【補足】ライブ（再生ではなく実行中）の質問イベント。開始時点（in_progress）では回答が無いので Q&A（dt）は出ず、
  // 同じ toolCallId の tool_call_update（completed + 構造化回答）が届くと Q&A になる。ターン完了後も表示が残ることを確認する。
  const liveQuestion = {
    sessionUpdate: 'tool_call',
    toolCallId: 'live-ask',
    toolName: 'ask_user_question',
    title: 'Ask user 1 question',
    kind: 'think',
    status: 'in_progress',
    rawInput: {
      questions: [
        {
          header: 'Confirm',
          question: 'Should I continue?',
          options: [{ label: 'Yes' }, { label: 'No' }],
        },
      ],
    },
  };
  await daemon.sendEvent(userTextEvent('One more confirmation.', { id: 10 }));
  await daemon.sendEvent({
    id: 11,
    v: 1,
    type: 'session_update',
    data: { update: liveQuestion },
  });
  const liveRow = page.locator('[data-transcript-tool-call-id="live-ask"]');
  await expect(liveRow.locator('dt')).toHaveCount(0);
  await daemon.sendEvent({
    id: 12,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        ...liveQuestion,
        sessionUpdate: 'tool_call_update',
        status: 'completed',
        rawOutput: {
          type: 'ask_user_question_answers',
          text: 'User has provided the following answers:\n\n**Confirm**: Yes',
          answers: [{ question: 'Should I continue?', answer: 'Yes' }],
        },
      },
    },
  });
  await expect(
    liveRow.getByText('Should I continue?', { exact: true }),
  ).toBeVisible();
  await expect(liveRow.getByText('Yes', { exact: true })).toBeVisible();
  await daemon.sendEvent(turnCompleteEvent('prompt-live-question', { id: 13 }));
  await expect(
    liveRow.getByText('Should I continue?', { exact: true }),
  ).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('question-message.png'),
    fullPage: true,
  });
  await daemon.sendEvent({
    // 【補足】回答待ちの質問: ツール開始（pending、準備中フェーズ）→ permission_request で質問パネルを表示させる。
    // ask_user_question はデーモンの権限要求（permission request）の仕組みで、ユーザーの回答を受け取る。
    id: 14,
    v: 1,
    type: 'session_update',
    data: {
      update: createTranscriptToolCallStartUpdate({
        toolName: 'ask_user_question',
        callId: 'pending-question',
        args: {},
        status: 'pending',
        metadata: {
          title: 'Ask user 1 question',
          kind: 'think',
          locations: [],
        },
        extra: { phase: 'preparing' },
      }),
    },
  });
  await daemon.sendEvent({
    id: 15,
    v: 1,
    type: 'permission_request',
    data: {
      requestId: 'pending-question',
      sessionId: scenario.sessionId,
      toolCall: {
        toolCallId: 'pending-question',
        title: 'Ask user 1 question',
        kind: 'think',
        rawInput: liveQuestion.rawInput,
        _meta: { toolName: 'ask_user_question' },
      },
      options: [{ optionId: 'submit', label: 'Submit', kind: 'allow_once' }],
    },
  });
  // 【補足】質問パネルの Collapse/Expand ボタンの表示文言と aria-expanded（スクリーンリーダー向けの開閉状態）を検証する。
  const panel = page.locator('[data-web-shell-ask-panel]');
  const collapse = panel.getByRole('button', { name: 'Collapse', exact: true });
  await expect(collapse).toHaveText('Collapse');
  await expect(collapse).toHaveAttribute('aria-expanded', 'true');
  await collapse.click();
  const expand = panel.getByRole('button', { name: 'Expand', exact: true });
  await expect(expand).toHaveText('Expand');
  await expect(expand).toHaveAttribute('aria-expanded', 'false');
  await expand.click();
  await expect(
    panel.getByText('Should I continue?', { exact: true }),
  ).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('question-toggle.png'),
    fullPage: true,
  });
  await daemon.sendEvent({
    // 【補足】permission_resolved（回答が送信された）→ ツール結果、の順で届くと、そのツール行が Q&A 表示になり、
    // LLM 向けの生テキスト（User has provided ...）は表示しないことを確認する。
    id: 16,
    v: 1,
    type: 'permission_resolved',
    data: {
      requestId: 'pending-question',
      outcome: { outcome: 'selected', optionId: 'submit' },
    },
  });
  const pendingResult =
    'User has provided the following answers:\n\n**Confirm**: Yes';
  await daemon.sendEvent({
    id: 17,
    v: 1,
    type: 'session_update',
    data: {
      update: createTranscriptToolCallResultUpdate({
        toolName: 'ask_user_question',
        callId: 'pending-question',
        success: true,
        resultDisplay: {
          type: 'ask_user_question_answers',
          text: pendingResult,
          answers: [{ question: 'Should I continue?', answer: 'Yes' }],
        },
        message: [
          {
            functionResponse: {
              name: 'ask_user_question',
              response: { output: pendingResult },
            },
          },
        ],
      }),
    },
  });
  const submittedRow = page.locator(
    '[data-transcript-tool-call-id="pending-question"]',
  );
  await expect(submittedRow.locator('dt')).toHaveText('Should I continue?');
  await expect(submittedRow.locator('dd')).toHaveText('Yes');
  await expect(submittedRow).not.toContainText(
    'User has provided the following answers:',
  );
});
