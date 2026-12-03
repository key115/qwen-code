import { describe, expect, it } from 'vitest';
import type {
  Admission,
  ChatCapabilities,
  ComposerSubmit,
  QuestionAnswer,
} from '../chat-core/contract.js';
import { regionsToCapabilities } from '../chat-core/capabilities.js';
import {
  createDaemonChatController,
  type DaemonChatControllerDeps,
  type DaemonDecisionSettlement,
  type DaemonPromptSettlement,
} from './chat-controller.js';

// 【補足】このファイルの役割: ./chat-controller.ts の createDaemonChatController() を検証する。
// これは daemon（qwen serve）用のチャットコントローラーで、UI からの操作（送信 submit、中断 cancel、
// ツール承認 respondApproval、質問回答 respondQuestion）を ./chat-intents.ts の意図エンジンに記録し、
// daemon からのイベント（ターン終了 = prompt settlement、承認適用 = decision settlement、
// 承認リクエストの有効性 = approval currency）を証拠として各操作に結び付ける。
// 中心の不変条件は「POST が受理された（admission）だけでは確立（established）としない」こと。
// 実際の通信はせず、harness() が依存（deps）をすべて偽物に差し替えて、POST の応答とイベントの
// 到着順序をテストから自由に制御する。呼び出し元は ./useDaemonChatController.ts。

// 【補足】外から resolve/reject できる Promise（Deferred パターン）。POST の応答待ち状態を作るのに使う。
function deferredAdmission() {
  let resolve!: (admission: Admission) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<Admission>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// 【補足】送信内容（入力欄の値）。中身はテストの関心外なので固定値。
const input: ComposerSubmit = { text: 'hello' };

// 【補足】テストハーネス: コントローラーに渡す依存（deps）を偽物で組み立て、操作用の関数群を返す。
// - submitPrompt/cancelPrompt/submitPermission/submitQuestionAnswers は Deferred を作って配列に積むだけ
//   （＝POST が応答待ちのまま止まる）。テストは admitSubmit/resolveCancel 等で好きな時点に応答させる。
// - submitPrompt の onAdmitted(promptId) は「daemon がこの送信に promptId を割り当てた」ことを通知する
//   コールバック。後で届くターン終了イベントは promptId で送信と対応付けられる。
// - subscribe* で登録されたリスナーを保持し、emitPrompt/emitDecision/emitCurrency で daemon イベントを模擬する。
// - overrides で任意の deps を差し替えられる（getter 付きのプロパティもそのまま生かす）。
function harness(overrides?: Partial<DaemonChatControllerDeps>) {
  let promptListener: ((e: DaemonPromptSettlement) => void) | undefined;
  let decisionListener: ((e: DaemonDecisionSettlement) => void) | undefined;
  let currencyListener:
    | ((requestId: string, live: boolean) => void)
    | undefined;
  const submitTransports: Array<{
    onAdmitted: (promptId: string) => void;
    deferred: ReturnType<typeof deferredAdmission>;
  }> = [];
  const cancelTransports: Array<ReturnType<typeof deferredAdmission>> = [];
  const permissionTransports: Array<ReturnType<typeof deferredAdmission>> = [];
  const questionTransports: Array<ReturnType<typeof deferredAdmission>> = [];
  const permissionCalls: Array<{ requestId: string; optionId: string }> = [];
  const questionCalls: Array<{
    requestId: string;
    answers: readonly QuestionAnswer[];
  }> = [];

  const deps: DaemonChatControllerDeps = {
    sessionId: 's1',
    storageKey: 'daemon:s1',
    messages: [],
    transcriptState: 'ready',
    statusFacts: { queueLength: 0, goalActive: false },
    capabilities: regionsToCapabilities(['contextUsage']),
    pendingApprovals: [],
    pendingQuestions: [],
    submitPrompt: (_input, onAdmitted) => {
      const deferred = deferredAdmission();
      submitTransports.push({ onAdmitted, deferred });
      return deferred.promise;
    },
    cancelPrompt: () => {
      const deferred = deferredAdmission();
      cancelTransports.push(deferred);
      return deferred.promise;
    },
    submitPermission: (requestId, optionId) => {
      permissionCalls.push({ requestId, optionId });
      const deferred = deferredAdmission();
      permissionTransports.push(deferred);
      return deferred.promise;
    },
    submitQuestionAnswers: (requestId, answers) => {
      questionCalls.push({ requestId, answers });
      const deferred = deferredAdmission();
      questionTransports.push(deferred);
      return deferred.promise;
    },
    subscribePromptSettlement: (listener) => {
      promptListener = listener;
      return () => {
        promptListener = undefined;
      };
    },
    subscribeDecisionSettlement: (listener) => {
      decisionListener = listener;
      return () => {
        decisionListener = undefined;
      };
    },
    subscribeApprovalCurrency: (listener) => {
      currencyListener = listener;
      return () => {
        currencyListener = undefined;
      };
    },
  };
  // Apply overrides preserving property descriptors so a getter-backed fact
  // stays live (object spread would flatten it to a snapshot value).
  // プロパティ記述子（property descriptor）を保ったまま上書きを適用し、getter で提供される値が
  // 常に最新を返すようにする（オブジェクトのスプレッド構文だと、その時点の値に平坦化されてしまう）。
  if (overrides) {
    Object.defineProperties(deps, Object.getOwnPropertyDescriptors(overrides));
  }

  const controller = createDaemonChatController(deps);
  // 【補足】応答待ちの POST を古い順に 1 つ取り出す。無ければテストの書き間違いなので例外にする。
  const shift = (
    queue: Array<ReturnType<typeof deferredAdmission>>,
    label: string,
  ) => {
    const next = queue.shift();
    if (!next) throw new Error(`no ${label} transport in flight`);
    return next;
  };
  return {
    controller,
    deps,
    // 【補足】admitSubmit: promptId を割り当てて即座に POST を応答させる。
    // startSubmit: promptId だけ割り当て、応答はテスト側で後から行う（Deferred を返す）。
    // holdSubmit: promptId の割り当ても応答も行わず、生の送信情報を返す（順序を細かく制御する用）。
    admitSubmit(promptId: string, admission: Admission = 'accepted') {
      const next = submitTransports.shift();
      if (!next) throw new Error('no submit transport in flight');
      next.onAdmitted(promptId);
      next.deferred.resolve(admission);
    },
    startSubmit(promptId: string) {
      const next = submitTransports.shift();
      if (!next) throw new Error('no submit transport in flight');
      next.onAdmitted(promptId);
      return next.deferred;
    },
    holdSubmit() {
      const next = submitTransports.shift();
      if (!next) throw new Error('no submit transport in flight');
      return next;
    },
    emitPrompt(event: DaemonPromptSettlement) {
      promptListener?.(event);
    },
    emitDecision(event: DaemonDecisionSettlement) {
      decisionListener?.(event);
    },
    emitCurrency(requestId: string, live: boolean) {
      currencyListener?.(requestId, live);
    },
    resolveCancel: (admission: Admission = 'accepted') =>
      shift(cancelTransports, 'cancel').resolve(admission),
    resolvePermission: (admission: Admission = 'accepted') =>
      shift(permissionTransports, 'permission').resolve(admission),
    resolvePermissionIfPending: (admission: Admission = 'accepted') => {
      permissionTransports.shift()?.resolve(admission);
    },
    resolveQuestion: (admission: Admission = 'accepted') =>
      shift(questionTransports, 'question').resolve(admission),
    rejectCancel: () =>
      shift(cancelTransports, 'cancel').reject(new Error('x')),
    rejectPermission: () =>
      shift(permissionTransports, 'permission').reject(new Error('x')),
    rejectQuestion: () =>
      shift(questionTransports, 'question').reject(new Error('x')),
    hasPromptListener: () => promptListener !== undefined,
    hasDecisionListener: () => decisionListener !== undefined,
    hasCurrencyListener: () => currencyListener !== undefined,
    permissionCalls,
    questionCalls,
  };
}

// 【補足】操作行（operations）から送信行や種類別の行を取り出す小さなヘルパー。
// `ReturnType<typeof harness>['controller']` は「harness の戻り値型の controller プロパティの型」を
// 型レベルで取り出す書き方（Java には無い、型から型を計算する機能）。
const submitOp = (controller: ReturnType<typeof harness>['controller']) =>
  controller.operations.find((op) => op.kind === 'submit');
const opsOf = (
  controller: ReturnType<typeof harness>['controller'],
  kind: string,
) => controller.operations.filter((op) => op.kind === kind);

// 【補足】受理（admission）と確立（establishment）の区別に関する基本動作。
describe('daemon controller: admission is not establishment', () => {
  // 【補足】送信 POST が受理されても 'unsettled'・phase 'running'。ターン完了イベントで established・idle になる。
  it('a resolved submit transport stays unsettled until the turn settles', async () => {
    const h = harness();
    const pending = h.controller.submit(input);
    h.admitSubmit('p1');
    const result = await pending;
    expect(result.admission).toBe('accepted');
    expect(result.outcome).toBe('unsettled');
    expect(h.controller.phase).toBe('running');
    h.emitPrompt({ promptId: 'p1', outcome: 'completed' });
    expect(submitOp(h.controller)?.state).toBe('established');
    expect(h.controller.phase).toBe('idle');
  });

  // 【補足】ターンが失敗で終わったら送信行も failed になり、phase は idle に戻る。
  it('a failed turn terminalizes the submit as failed', async () => {
    const h = harness();
    const pending = h.controller.submit(input);
    h.admitSubmit('p1');
    await pending;
    h.emitPrompt({ promptId: 'p1', outcome: 'failed' });
    expect(submitOp(h.controller)?.state).toBe('failed');
    expect(h.controller.phase).toBe('idle');
  });

  // 【補足】受理されなかった送信は行を作らず、後で同じ promptId のイベントが来ても何も起きない。
  it('a rejected submit is not tracked and settles nothing', async () => {
    const h = harness();
    const pending = h.controller.submit(input);
    h.admitSubmit('p1', 'rejected');
    const result = await pending;
    expect(result.admission).toBe('rejected');
    expect(result.outcome).toBeUndefined();
    expect(h.controller.operations).toHaveLength(0);
    h.emitPrompt({ promptId: 'p1', outcome: 'completed' });
    expect(h.controller.operations).toHaveLength(0);
  });
});

// 【補足】ターン終了イベントは promptId で送信試行に対応付けられる。別の試行に影響しないことの確認。
describe('daemon controller: witness correlation by prompt id', () => {
  // 【補足】失敗した試行 pA への遅れた完了イベントで、再試行 pB を確立させてはならない。
  it('a late event for a finished attempt cannot establish a retry on the same target', async () => {
    const h = harness();
    const a = h.controller.submit(input);
    h.admitSubmit('pA');
    await a;
    h.emitPrompt({ promptId: 'pA', outcome: 'failed' });
    expect(submitOp(h.controller)?.state).toBe('failed');

    const b = h.controller.submit(input);
    h.admitSubmit('pB');
    await b;
    expect(submitOp(h.controller)?.state).toBe('running');

    h.emitPrompt({ promptId: 'pA', outcome: 'completed' });
    expect(submitOp(h.controller)?.state).toBe('running');
    expect(h.controller.phase).toBe('running');

    h.emitPrompt({ promptId: 'pB', outcome: 'completed' });
    expect(submitOp(h.controller)?.state).toBe('established');
  });

  // 【補足】pB の完了が pA より先に届いても、pB だけが確立し pA は running のまま。
  it('out-of-order events keep their effect on the attempt they name', async () => {
    const h = harness();
    const a = h.controller.submit(input);
    h.admitSubmit('pA');
    await a;
    const b = h.controller.submit(input);
    h.admitSubmit('pB');
    await b;
    const [idA, idB] = opsOf(h.controller, 'submit').map((op) => op.id);
    h.emitPrompt({ promptId: 'pB', outcome: 'completed' });
    const afterB = opsOf(h.controller, 'submit');
    expect(afterB.find((op) => op.id === idB)?.state).toBe('established');
    expect(afterB.find((op) => op.id === idA)?.state).toBe('running');
    h.emitPrompt({ promptId: 'pA', outcome: 'failed' });
    expect(h.controller.phase).toBe('idle');
  });

  // 【補足】POST 応答前にターン完了が届いた場合、受理判明まで submitting のままで、判明時に確立する。
  it('evidence delivered while the POST is in flight is applied once admission resolves', async () => {
    const h = harness();
    const pending = h.controller.submit(input);
    const deferred = h.startSubmit('pF');
    h.emitPrompt({ promptId: 'pF', outcome: 'completed' });
    expect(h.controller.phase).toBe('submitting');
    deferred.resolve('accepted');
    const result = await pending;
    expect(result.outcome).toBe('established');
    expect(submitOp(h.controller)?.state).toBe('established');
    expect(h.controller.phase).toBe('idle');
  });

  // 【補足】自分が送っていない prompt（他のクライアント等）のイベントは保持しない。後で同じ id が
  // 割り当てられても、その古いイベントで確立させない。
  it('a terminal event for a prompt we never dispatched cannot certify a later attempt', async () => {
    const h = harness();
    h.emitPrompt({ promptId: 'pX', outcome: 'completed' });
    expect(h.controller.operations).toHaveLength(0);
    expect(h.controller.phase).toBe('idle');
    const pending = h.controller.submit(input);
    h.admitSubmit('pX');
    const result = await pending;
    expect(result.outcome).toBe('unsettled');
    expect(submitOp(h.controller)?.state).toBe('running');
  });

  // 【補足】重複・再送されたイベントで確立済みの状態が覆らないこと。
  it('a duplicate terminal event does not re-settle an established attempt', async () => {
    const h = harness();
    const pending = h.controller.submit(input);
    h.admitSubmit('p1');
    await pending;
    h.emitPrompt({ promptId: 'p1', outcome: 'completed' });
    h.emitPrompt({ promptId: 'p1', outcome: 'failed' });
    expect(submitOp(h.controller)?.state).toBe('established');
  });
});

// 【補足】中断（cancel）は「現在実行中のターン（キューの先頭）」を対象にする。
describe('daemon controller: cancel targets the active turn', () => {
  // 【補足】中断 POST が受理されても cancelling 表示を続け、ターンが cancelled で終わってから idle・確立になる。
  it('a resolved cancel stays cancelling until the turn settles cancelled', async () => {
    const h = harness();
    const submit = h.controller.submit(input);
    h.admitSubmit('p1');
    await submit;
    const cancel = h.controller.cancel();
    h.resolveCancel();
    const result = await cancel;
    expect(result.admission).toBe('accepted');
    expect(result.outcome).toBe('unsettled');
    expect(h.controller.phase).toBe('cancelling');
    h.emitPrompt({ promptId: 'p1', outcome: 'cancelled' });
    expect(h.controller.phase).toBe('idle');
    expect(opsOf(h.controller, 'cancel')[0]?.state).toBe('established');
  });

  // 【補足】ターン終了後の中断は確立せず、cancelling 表示に固まらない（latch しない）こと。
  it('a cancel after the turn already settled does not certify and does not latch', async () => {
    const h = harness();
    const submit = h.controller.submit(input);
    h.admitSubmit('p1');
    await submit;
    h.emitPrompt({ promptId: 'p1', outcome: 'completed' });
    const cancel = h.controller.cancel();
    h.resolveCancel();
    const result = await cancel;
    expect(result.outcome).not.toBe('established');
    expect(h.controller.phase).not.toBe('cancelling');
    expect(h.controller.phase).toBe('idle');
  });

  // 【補足】送信が複数キューにあるとき、中断の対象は先頭（FIFO の head）の実行中ターン A。
  it('a cancel binds the active (FIFO-head) turn, not a queued prompt', async () => {
    const h = harness();
    const a = h.controller.submit(input);
    h.admitSubmit('pA');
    await a;
    const b = h.controller.submit(input);
    h.admitSubmit('pB');
    await b;
    const cancel = h.controller.cancel();
    h.resolveCancel();
    await cancel;
    // The active turn A is cancelled; the cancel must settle on A's event, not
    // wait for the unrelated queued prompt B to complete.
    // 実行中のターン A が中断される。中断は A のイベントで確定すべきで、無関係なキュー内の
    // B の完了を待ってはならない。
    h.emitPrompt({ promptId: 'pA', outcome: 'cancelled' });
    expect(opsOf(h.controller, 'cancel')[0]?.state).toBe('established');
    expect(h.controller.phase).not.toBe('cancelling');
  });

  it('a rejected cancel in flight does not strand the submit it overlaps', async () => {
    const h = harness();
    const pending = h.controller.submit(input);
    const deferred = h.startSubmit('p1');
    // The cancel is dispatched against the live turn p1, then the turn's
    // terminal event arrives while both POSTs are in flight, then the cancel
    // resolves rejected. Binding that rejected cancel would prune p1's
    // retained in-flight witness and strand the submit.
    // 中断は実行中のターン p1 に対して送られ、両方の POST が応答待ちの間にターン終了イベントが届き、
    // その後中断が rejected で応答する。拒否された中断を対応付けてしまうと、p1 の保留中の証拠が
    // 削除され、送信が宙に浮いてしまう（確立できなくなる）。
    const cancel = h.controller.cancel();
    h.emitPrompt({ promptId: 'p1', outcome: 'completed' });
    h.resolveCancel('rejected');
    await cancel;
    deferred.resolve('accepted');
    const result = await pending;
    expect(result.outcome).toBe('established');
    expect(submitOp(h.controller)?.state).toBe('established');
    expect(h.controller.phase).toBe('idle');
  });
});

// 【補足】ツール実行の承認（approval）と質問（question）への回答。承認は「リクエストが有効（live）か」
// が重要で、置き換えられた（superseded）リクエストへの回答は確立しない。
describe('daemon controller: approvals and questions', () => {
  // 【補足】有効な r1 への回答は、POST 受理後も unsettled で、「適用された」イベントで確立する。
  it('a decision applied to a live request establishes', async () => {
    const h = harness();
    h.emitCurrency('r1', true);
    const pending = h.controller.respondApproval('r1', 'allow');
    // The transport receives the request and option the surface chose.
    // トランスポートには、画面で選ばれたリクエストと選択肢がそのまま渡される。
    expect(h.permissionCalls).toEqual([{ requestId: 'r1', optionId: 'allow' }]);
    h.resolvePermission();
    const result = await pending;
    expect(result.outcome).toBe('unsettled');
    h.emitDecision({ requestId: 'r1', applied: true });
    expect(opsOf(h.controller, 'approval')[0]?.state).toBe('established');
  });

  // 【補足】無効化済み r1 への回答は、適用イベントが来ても failed になる（UI に成功と表示しない）。
  it('a decision on a superseded request never establishes', async () => {
    const h = harness();
    h.emitCurrency('r1', true);
    h.emitCurrency('r1', false);
    const pending = h.controller.respondApproval('r1', 'allow');
    h.resolvePermission();
    await pending;
    h.emitDecision({ requestId: 'r1', applied: true });
    expect(opsOf(h.controller, 'approval')[0]?.state).toBe('failed');
    expect(h.controller.phase).toBe('idle');
  });

  // 【補足】証拠が来なければ、受理済みでも unsettled のまま。
  it('an accepted decision without evidence stays unsettled', async () => {
    const h = harness();
    h.emitCurrency('r1', true);
    const pending = h.controller.respondApproval('r1', 'allow');
    h.resolvePermission();
    const result = await pending;
    expect(result.outcome).toBe('unsettled');
    expect(opsOf(h.controller, 'approval')[0]?.state).toBe('unsettled');
  });

  // 【補足】適用失敗（applied: false）後の再試行は、前回の失敗判定を引き継がず、自分の証拠で確立する。
  it('a retry after a failed decision earns its own evidence', async () => {
    const h = harness();
    h.emitCurrency('r1', true);
    const first = h.controller.respondApproval('r1', 'allow');
    h.resolvePermission();
    await first;
    h.emitDecision({ requestId: 'r1', applied: false });
    expect(opsOf(h.controller, 'approval')[0]?.state).toBe('failed');

    const retry = h.controller.respondApproval('r1', 'allow');
    h.resolvePermission();
    const retryResult = await retry;
    // The retry must not inherit the previous attempt's failed verdict.
    // 再試行は前回の試行の失敗判定を引き継いではならない。
    expect(retryResult.outcome).toBe('unsettled');
    h.emitDecision({ requestId: 'r1', applied: true });
    const approvals = opsOf(h.controller, 'approval');
    expect(approvals[approvals.length - 1]?.state).toBe('established');
  });

  // 【補足】拒否された回答は行を残さず、その後の正常な回答と証拠の対応付けを乱さない。
  it('a rejected decision dispatch does not corrupt the correlation', async () => {
    const h = harness();
    h.emitCurrency('r1', true);
    const rejected = h.controller.respondApproval('r1', 'allow');
    h.resolvePermission('rejected');
    const rejectedResult = await rejected;
    expect(rejectedResult.admission).toBe('rejected');
    expect(opsOf(h.controller, 'approval')).toHaveLength(0);

    const accepted = h.controller.respondApproval('r1', 'allow');
    h.resolvePermission();
    await accepted;
    h.emitDecision({ requestId: 'r1', applied: true });
    expect(opsOf(h.controller, 'approval')[0]?.state).toBe('established');
  });

  // 【補足】同じリクエストへの回答が進行中なら、2 回目（deny）は送信せず rejected を返す（二重回答の防止）。
  it('a second decision dispatch while one is live is refused', async () => {
    const h = harness();
    h.emitCurrency('r1', true);
    const first = h.controller.respondApproval('r1', 'allow');
    h.resolvePermission();
    await first;
    const secondPromise = h.controller.respondApproval('r1', 'deny');
    // If the second dispatch were not refused it would create a transport;
    // resolve it so the case fails on the row count, not a hang.
    // 2 回目の送信が拒否されなかった場合はトランスポートが作られてしまう。テストが永久に待つ
    // （ハング）のではなく行数の検査で失敗するよう、あれば応答させておく。
    h.resolvePermissionIfPending();
    const second = await secondPromise;
    expect(second.admission).toBe('rejected');
    expect(opsOf(h.controller, 'approval')).toHaveLength(1);
    h.emitDecision({ requestId: 'r1', applied: true });
    expect(opsOf(h.controller, 'approval')[0]?.state).toBe('established');
  });

  // 【補足】質問への回答も承認と同様に、適用イベントで確立する。
  it('a question answer applied to its request establishes', async () => {
    const h = harness();
    const answers: readonly QuestionAnswer[] = [
      { questionId: 'q1', value: 'yes' },
    ];
    const pending = h.controller.respondQuestion('q1', answers);
    // The transport receives the request and the exact answers chosen.
    // トランスポートには、リクエストと選ばれた回答がそのまま渡される。
    expect(h.questionCalls).toEqual([{ requestId: 'q1', answers }]);
    h.resolveQuestion();
    await pending;
    h.emitDecision({ requestId: 'q1', applied: true });
    expect(opsOf(h.controller, 'question')[0]?.state).toBe('established');
  });
});

// 【補足】deps の値（メッセージ、状態、機能など）をそのまま公開すること、購読の解放などのライフサイクル。
describe('daemon controller: pass-through facts and lifecycle', () => {
  // 【補足】識別子やプロバイダー由来の値を加工せずそのまま公開すること（capabilities は同一参照）。
  // modelSelection は deps に無いので undefined。
  it('exposes identity and provider facts without re-deriving them', () => {
    const capabilities: ChatCapabilities = regionsToCapabilities([
      'modelSelection',
      'sessionOps',
    ]);
    const h = harness({
      transcriptState: 'loading',
      statusFacts: { queueLength: 2, goalActive: true },
      capabilities,
    });
    expect(h.controller.kind).toBe('daemon');
    expect(h.controller.sessionId).toBe('s1');
    expect(h.controller.storageKey).toBe('daemon:s1');
    expect(h.controller.transcriptState).toBe('loading');
    expect(h.controller.statusFacts).toEqual({
      queueLength: 2,
      goalActive: true,
    });
    expect(h.controller.capabilities).toBe(capabilities);
    expect(h.controller.modelSelection).toBeUndefined();
  });

  // 【補足】コントローラーは値をコピーして保持せず、毎回 deps から読む。getter の値が変われば即反映される。
  it('reads fact fields live so a getter-backed deps stays current', () => {
    let queueLength = 0;
    const h = harness({
      get statusFacts() {
        return { queueLength, goalActive: false };
      },
    });
    expect(h.controller.statusFacts.queueLength).toBe(0);
    queueLength = 3;
    expect(h.controller.statusFacts.queueLength).toBe(3);
  });

  // 【補足】進行中の操作が無ければ、deps.settledPhase（'failed'）がそのまま phase になる。
  it('reports the settled failed phase when no operation holds it open', () => {
    const h = harness({ settledPhase: 'failed' });
    expect(h.controller.operations).toHaveLength(0);
    expect(h.controller.phase).toBe('failed');
  });

  // 【補足】deps.responding（daemon 側で応答中）なら、このクライアントが送信していなくても running。
  // 中断中は cancelling を優先表示する。送信行が無い状態での中断は行を作らず（受理でも unknown でも
  // operations は空）、unknown の結果は outcome 'failed' として返すだけ。responding が false になれば idle。
  it('reports running while deps.responding is true, prioritizes cancelling over responding, and avoids fabricating failed cancel operations', async () => {
    let responding = true;
    let resolveCancel!: (value: Admission) => void;
    const cancelPromise = new Promise<Admission>((resolve) => {
      resolveCancel = resolve;
    });
    let cancelCalls = 0;
    const h = harness({
      get responding() {
        return responding;
      },
      cancelPrompt: () => {
        cancelCalls += 1;
        return cancelCalls === 1 ? cancelPromise : Promise.resolve('unknown');
      },
    });
    expect(h.controller.phase).toBe('running');

    const pendingCancel = h.controller.cancel();
    expect(h.controller.phase).toBe('cancelling');

    resolveCancel('accepted');
    const acceptedResult = await pendingCancel;
    expect(acceptedResult.admission).toBe('accepted');
    expect(acceptedResult.outcome).toBe('unsettled');
    expect(h.controller.operations).toEqual([]);
    expect(h.controller.phase).toBe('running');

    const unknownResult = await h.controller.cancel();
    expect(unknownResult.admission).toBe('unknown');
    expect(unknownResult.outcome).toBe('failed');
    expect(h.controller.operations).toEqual([]);
    expect(h.controller.phase).toBe('running');

    responding = false;
    expect(h.controller.phase).toBe('idle');
  });

  // 【補足】deps.signal（AbortSignal）が中断されたら 3 種類のイベント購読をすべて解除する。
  // コンポーネントのアンマウント時などに購読が残り、メモリリークや古い状態更新が起きるのを防ぐ。
  it('releases all three evidence subscriptions when the signal aborts', () => {
    const abort = new AbortController();
    const h = harness({ signal: abort.signal });
    expect(h.hasPromptListener()).toBe(true);
    expect(h.hasDecisionListener()).toBe(true);
    expect(h.hasCurrencyListener()).toBe(true);
    abort.abort();
    expect(h.hasPromptListener()).toBe(false);
    expect(h.hasDecisionListener()).toBe(false);
    expect(h.hasCurrencyListener()).toBe(false);
  });

  // 【補足】最初から中断済みの signal なら、購読しても即座に解除する。
  it('releases subscriptions when constructed with an already-aborted signal', () => {
    const h = harness({ signal: AbortSignal.abort() });
    expect(h.hasPromptListener()).toBe(false);
    expect(h.hasDecisionListener()).toBe(false);
    expect(h.hasCurrencyListener()).toBe(false);
  });

  // 【補足】各フィールドを取り違えずに公開すること、loadOlder（過去履歴の読み込み）を deps の this を保ったまま
  // 呼べること（this が失われると sentinel を読めず 'bound' にならない）を確認する。
  it('passes through each fact field distinctly and binds loadOlder', async () => {
    const messages = [{ id: 'm1' }] as unknown as Parameters<
      typeof createDaemonChatController
    >[0]['messages'];
    const pendingApprovals = [{ id: 'a1', status: 'pending' as const }];
    const pendingQuestions = [{ id: 'q1' }];
    const approvalSelection = {
      mode: 'default',
      availableModes: ['default'],
      select: async () => ({
        admission: 'accepted' as const,
        target: { sessionId: 's1' },
      }),
    };
    const contextUsage = {
      usageKnown: true,
      compress: async () => ({
        admission: 'accepted' as const,
        target: { sessionId: 's1' },
      }),
    };
    const sessionOps = {
      rename: async () => ({
        admission: 'accepted' as const,
        target: { sessionId: 's1' },
      }),
    };
    const h = harness({
      messages,
      pendingApprovals,
      pendingQuestions,
      approvalSelection,
      contextUsage,
      sessionOps,
      // Reads a sentinel off `this`, so it only resolves 'bound' when the
      // controller keeps the deps binding.
      // `this` から目印（sentinel）を読むので、コントローラーが deps への束縛（binding）を保っている
      // 場合にだけ 'bound' に解決される。
      loadOlder(this: { loadOlderSentinel?: string }) {
        return Promise.resolve(this.loadOlderSentinel);
      },
      loadOlderSentinel: 'bound',
    } as unknown as Partial<DaemonChatControllerDeps>);
    expect(h.controller.messages).toBe(messages);
    expect(h.controller.pendingApprovals).toBe(pendingApprovals);
    expect(h.controller.pendingQuestions).toBe(pendingQuestions);
    expect(h.controller.approvalSelection).toBe(approvalSelection);
    expect(h.controller.contextUsage).toBe(contextUsage);
    expect(h.controller.sessionOps).toBe(sessionOps);
    await expect(h.controller.loadOlder?.()).resolves.toBe('bound');
    const without = harness();
    expect(without.controller.loadOlder).toBeUndefined();
  });
});

// 【補足】POST 応答待ち中のイベント到着や、送信・中断・承認が競合する順序での対応付けを検証する。
// 実運用ではネットワーク遅延により、SSE イベントと POST の応答がどちらの順でも届きうるため。
describe('daemon controller: in-flight and racing correlation', () => {
  // 【補足】1 回目の回答 POST が応答待ちの間でも、2 回目は拒否される。
  it('a second decision dispatch while the first POST is in flight is refused', async () => {
    const h = harness();
    h.emitCurrency('r1', true);
    const first = h.controller.respondApproval('r1', 'allow');
    // The dispatch records the pending row before the POST resolves, so the
    // refusal is decided by the live (pending) attempt itself.
    // 送信処理は POST の応答前に pending 行を記録するので、拒否の判断はその進行中（pending）の
    // 試行自体に基づいて行われる。
    expect(opsOf(h.controller, 'approval')[0]?.state).toBe('pending');
    const second = await h.controller.respondApproval('r1', 'deny');
    expect(second.admission).toBe('rejected');
    h.resolvePermission();
    await first;
    expect(opsOf(h.controller, 'approval')).toHaveLength(1);
    h.emitDecision({ requestId: 'r1', applied: true });
    expect(opsOf(h.controller, 'approval')[0]?.state).toBe('established');
  });

  // 【補足】再試行の POST 中に届いた適用イベントは、前回（失敗済み）ではなく再試行の方を確立する。
  it('decision evidence during a retry POST settles the retry, not the previous attempt', async () => {
    const h = harness();
    h.emitCurrency('r1', true);
    const first = h.controller.respondApproval('r1', 'allow');
    h.resolvePermission();
    await first;
    h.emitDecision({ requestId: 'r1', applied: false });
    const retry = h.controller.respondApproval('r1', 'allow');
    h.emitDecision({ requestId: 'r1', applied: true });
    h.resolvePermission();
    const retryResult = await retry;
    expect(retryResult.outcome).toBe('established');
    expect(
      opsOf(h.controller, 'approval').some((o) => o.state === 'established'),
    ).toBe(true);
  });

  // 【補足】適用イベントで確立した後、遅れて届いた/再送された失敗イベントでは覆らない。
  it('a decision settles the active attempt and a late duplicate is a no-op', async () => {
    const h = harness();
    h.emitCurrency('r1', true);
    const first = h.controller.respondApproval('r1', 'allow');
    h.resolvePermission();
    await first;
    h.emitDecision({ requestId: 'r1', applied: true });
    expect(opsOf(h.controller, 'approval')[0]?.state).toBe('established');
    // A late/replayed event for the now-terminal attempt cannot re-settle it.
    // 既に終了した試行に対する遅延・再送イベントは、それを確定し直せない。
    h.emitDecision({ requestId: 'r1', applied: false });
    expect(opsOf(h.controller, 'approval')[0]?.state).toBe('established');
  });

  // 【補足】拒否された回答の POST 中に届いた証拠は破棄され、次の試行の確立に流用されない。
  it('a rejected decision dispatch leaves no evidence for the next attempt', async () => {
    const h = harness();
    h.emitCurrency('r1', true);
    const first = h.controller.respondApproval('r1', 'allow');
    h.emitDecision({ requestId: 'r1', applied: true });
    h.resolvePermission('rejected');
    await first;
    const retry = h.controller.respondApproval('r1', 'allow');
    h.resolvePermission();
    const retryResult = await retry;
    expect(retryResult.outcome).toBe('unsettled');
  });

  // 【補足】有効性は証拠が届いた時点で固定される。有効な間に適用イベントが来れば、その後無効化されても確立する。
  it('currency is frozen at evidence time: live then superseded still establishes', async () => {
    const h = harness();
    h.emitCurrency('r1', true);
    const pending = h.controller.respondApproval('r1', 'allow');
    h.emitDecision({ requestId: 'r1', applied: true });
    h.emitCurrency('r1', false);
    h.resolvePermission();
    await pending;
    expect(opsOf(h.controller, 'approval')[0]?.state).toBe('established');
  });

  // 【補足】無効な間に届いた証拠は、後でリクエストが有効に戻っても確立に使えない。
  it('evidence produced while superseded cannot certify even if live again at bind', async () => {
    const h = harness();
    h.emitCurrency('r1', true);
    h.emitCurrency('r1', false);
    const pending = h.controller.respondApproval('r1', 'allow');
    h.emitDecision({ requestId: 'r1', applied: true });
    h.emitCurrency('r1', true);
    h.resolvePermission();
    await pending;
    // Single delivery while superseded: never established, and given the
    // failed terminal exit so it does not leak a permanent non-terminal row.
    // 置き換え中に 1 回だけ配信された: 決して確立せず、終了状態 failed を与えて、
    // 永久に終わらない行が残る（リークする）のを防ぐ。
    expect(opsOf(h.controller, 'approval')[0]?.state).toBe('failed');
  });

  // 【補足】承認の POST 中に届いた適用イベントも、受理判明時に反映して確立する。
  it('decision evidence delivered during the POST is applied once admission resolves', async () => {
    const h = harness();
    h.emitCurrency('r1', true);
    const pending = h.controller.respondApproval('r1', 'allow');
    h.emitDecision({ requestId: 'r1', applied: true });
    h.resolvePermission();
    const result = await pending;
    expect(result.outcome).toBe('established');
  });

  // 【補足】試行が無いときの適用イベント（孤立イベント）は何も作らず、後の試行にも流用されない。
  it('an orphan decision creates nothing and cannot certify a later attempt', async () => {
    const h = harness();
    // Same request id the later attempt will use: an orphan event with no
    // active attempt must not be retained to certify it.
    // 後の試行が使うのと同じリクエスト id: 対応する試行が無い孤立イベントを保持して、
    // 後の試行の確立に使ってはならない。
    h.emitDecision({ requestId: 'r1', applied: true });
    expect(h.controller.operations).toHaveLength(0);
    h.emitCurrency('r1', true);
    const pending = h.controller.respondApproval('r1', 'allow');
    h.resolvePermission();
    const result = await pending;
    expect(result.outcome).toBe('unsettled');
  });

  // 【補足】送信 POST 中に中断が受理され、その後送信が rejected になった場合（順序 1）、中断は failed で終わる。
  it('a cancel bound before its submit rejects is terminalized (order 1)', async () => {
    const h = harness();
    const submit = h.controller.submit(input);
    const deferred = h.startSubmit('p1');
    const cancel = h.controller.cancel();
    h.resolveCancel();
    await cancel;
    deferred.resolve('rejected');
    await submit;
    expect(opsOf(h.controller, 'cancel')[0]?.state).toBe('failed');
    expect(h.controller.phase).toBe('idle');
  });

  // 【補足】送信が先に rejected、その後中断が受理された場合（順序 2）も、中断は failed で終わる。
  it('a cancel whose submit rejected first takes the failed exit (order 2)', async () => {
    const h = harness();
    const submit = h.controller.submit(input);
    const deferred = h.startSubmit('p1');
    const cancel = h.controller.cancel();
    deferred.resolve('rejected');
    await submit;
    h.resolveCancel();
    await cancel;
    expect(opsOf(h.controller, 'cancel')[0]?.state).toBe('failed');
    expect(h.controller.phase).toBe('idle');
  });

  // 【補足】中断の応答前に次の送信 pB が始まり送信行が置き換わっても、中断は pA の cancelled で確立する。
  it('a cancel still settles when a later submit supersedes its target rows', async () => {
    const h = harness();
    const a = h.controller.submit(input);
    h.admitSubmit('pA');
    await a;
    const cancel = h.controller.cancel();
    h.emitPrompt({ promptId: 'pA', outcome: 'cancelled' });
    const b = h.controller.submit(input);
    h.admitSubmit('pB');
    await b;
    h.emitPrompt({ promptId: 'pB', outcome: 'completed' });
    h.resolveCancel();
    await cancel;
    expect(opsOf(h.controller, 'cancel')[0]?.state).toBe('established');
    expect(h.controller.phase).not.toBe('cancelling');
  });

  // 【補足】送信 pA の POST が応答待ちのまま中断・次の送信・2 回目の中断が進んでも、最後に pA の受理が
  // 届けば、保留していた cancelled イベントで pA は確立する。
  it('a submit in flight whose cancel row is superseded still settles', async () => {
    const h = harness();
    const a = h.controller.submit(input);
    const deferredA = h.startSubmit('pA');
    const cancel = h.controller.cancel();
    h.resolveCancel();
    await cancel;
    h.emitPrompt({ promptId: 'pA', outcome: 'cancelled' });
    // The first cancel settled on its own turn's terminal event.
    // 1 回目の中断は、自分の対象ターンの終了イベントで確定した。
    expect(opsOf(h.controller, 'cancel')[0]?.state).toBe('established');
    const b = h.controller.submit(input);
    h.admitSubmit('pB');
    await b;
    const cancel2 = h.controller.cancel();
    h.resolveCancel();
    await cancel2;
    h.emitPrompt({ promptId: 'pB', outcome: 'cancelled' });
    expect(opsOf(h.controller, 'cancel')[0]?.state).toBe('established');
    deferredA.resolve('accepted');
    const resultA = await a;
    expect(resultA.outcome).toBe('established');
    expect(h.controller.phase).not.toBe('running');
  });

  // 【補足】promptId の割り当て（onAdmitted）より前に終了イベントが届いた場合も送信は確立し、
  // その終わったターンを中断の対象にしない。
  it('a terminal event before onAdmitted settles the submit and is not a cancel target', async () => {
    const h = harness();
    const pending = h.controller.submit(input);
    const t = h.holdSubmit();
    h.emitPrompt({ promptId: 'pE', outcome: 'completed' });
    t.onAdmitted('pE');
    t.deferred.resolve('accepted');
    const result = await pending;
    expect(result.outcome).toBe('established');
    expect(h.controller.phase).toBe('idle');
    // A live turn behind the finished one: the cancel must target the live
    // turn, not bind the dead finished prompt at the queue head.
    // 終わったターンの後ろに実行中のターンがある: 中断は実行中のターンを対象にすべきで、
    // キュー先頭に残った終了済みの prompt に結び付けてはならない。
    const live = h.controller.submit(input);
    h.admitSubmit('pL');
    await live;
    const cancel = h.controller.cancel();
    h.resolveCancel();
    await cancel;
    h.emitPrompt({ promptId: 'pL', outcome: 'cancelled' });
    expect(opsOf(h.controller, 'cancel')[0]?.state).toBe('established');
  });

  // 【補足】中断する前にターンが自然に completed で終わったら、中断は失敗扱い（中断の効果は起きていない）。
  it('a cancel whose target turn completes on its own is failed, not established', async () => {
    const h = harness();
    const submit = h.controller.submit(input);
    h.admitSubmit('p1');
    await submit;
    const cancel = h.controller.cancel();
    h.emitPrompt({ promptId: 'p1', outcome: 'completed' });
    h.resolveCancel();
    await cancel;
    expect(opsOf(h.controller, 'cancel')[0]?.state).toBe('failed');
  });

  // 【補足】受理されなかった送信は中断対象にならず、中断は確立しない。
  it('a rejected submit leaves no live cancel target', async () => {
    const h = harness();
    const submit = h.controller.submit(input);
    h.admitSubmit('p1', 'rejected');
    await submit;
    const cancel = h.controller.cancel();
    h.resolveCancel();
    const result = await cancel;
    expect(result.outcome).not.toBe('established');
    expect(h.controller.phase).toBe('idle');
    h.emitPrompt({ promptId: 'p1', outcome: 'cancelled' });
    expect(opsOf(h.controller, 'cancel')[0]?.state).not.toBe('established');
  });

  // 【補足】承認 POST が例外で失敗しても行は終了状態になり（固まらない）、再度回答でき、その回答は確立できる。
  it('a thrown permission POST gives the approval an exit and stays answerable', async () => {
    const h = harness();
    h.emitCurrency('r1', true);
    const first = h.controller.respondApproval('r1', 'allow');
    h.rejectPermission();
    await first;
    const second = h.controller.respondApproval('r1', 'deny');
    h.resolvePermission();
    const result = await second;
    expect(result.admission).toBe('accepted');
    // The retry is not just admitted: it can still be certified.
    // 再試行は受理されるだけでなく、確立もまだ可能である。
    h.emitDecision({ requestId: 'r1', applied: true });
    expect(opsOf(h.controller, 'approval')[0]?.state).toBe('established');
  });

  // 【補足】中断 POST が例外でも、ターン終了後に cancelling のまま固まらない。
  it('a thrown cancel does not latch cancelling after the turn terminal', async () => {
    const h = harness();
    const submit = h.controller.submit(input);
    h.admitSubmit('p1');
    await submit;
    const cancel = h.controller.cancel();
    h.rejectCancel();
    await cancel;
    h.emitPrompt({ promptId: 'p1', outcome: 'completed' });
    expect(h.controller.phase).not.toBe('cancelling');
  });

  // 【補足】onAdmitted でターンが確認された後に送信 POST が例外になった場合、送信行は abandon されるが、
  // そのターンは daemon 上で動いているので中断の対象として残る。
  it('a thrown submit after admission keeps the confirmed turn cancellable', async () => {
    const h = harness();
    const submit = h.controller.submit(input);
    const t = h.holdSubmit();
    t.onAdmitted('p1');
    t.deferred.reject(new Error('x'));
    await submit;
    // The submit row takes the abandon exit (client cannot confirm admission),
    // but onAdmitted confirmed the turn, so it stays a live cancel target.
    // 送信行は abandon の終了経路を取る（クライアントは受理を確認できない）が、onAdmitted が
    // ターンを確認済みなので、実行中の中断対象として残る。
    expect(h.controller.phase).not.toBe('running');
    const cancel = h.controller.cancel();
    h.resolveCancel();
    await cancel;
    h.emitPrompt({ promptId: 'p1', outcome: 'cancelled' });
    expect(opsOf(h.controller, 'cancel')[0]?.state).toBe('established');
    expect(h.controller.phase).not.toBe('cancelling');
  });

  // 【補足】拒否された送信に対する重なった 2 つの中断は、どちらも failed で終わる。
  it('two overlapping cancels on a rejected prompt both terminalize', async () => {
    const h = harness();
    const submit = h.controller.submit(input);
    const deferred = h.startSubmit('p1');
    const cancel1 = h.controller.cancel();
    const cancel2 = h.controller.cancel();
    deferred.resolve('rejected');
    await submit;
    h.resolveCancel();
    const r1 = await cancel1;
    h.resolveCancel();
    const r2 = await cancel2;
    expect(r1.outcome).toBe('failed');
    expect(r2.outcome).toBe('failed');
    expect(h.controller.phase).not.toBe('cancelling');
  });

  // 【補足】質問回答の POST が例外でも、再回答でき確立できる。
  it('a thrown question POST gives the question an exit and stays answerable', async () => {
    const h = harness();
    const first = h.controller.respondQuestion('q1', [
      { questionId: 'q1', value: 'a' },
    ]);
    h.rejectQuestion();
    await first;
    const second = h.controller.respondQuestion('q1', [
      { questionId: 'q1', value: 'b' },
    ]);
    h.resolveQuestion();
    const result = await second;
    expect(result.admission).toBe('accepted');
    h.emitDecision({ requestId: 'q1', applied: true });
    expect(opsOf(h.controller, 'question')[0]?.state).toBe('established');
  });

  // 【補足】同じ質問への回答が進行中なら、2 回目は拒否される。
  it('a second question dispatch while one is live is refused', async () => {
    const h = harness();
    const first = h.controller.respondQuestion('q1', [
      { questionId: 'q1', value: 'a' },
    ]);
    const second = await h.controller.respondQuestion('q1', [
      { questionId: 'q1', value: 'b' },
    ]);
    expect(second.admission).toBe('rejected');
    h.resolveQuestion();
    await first;
    expect(opsOf(h.controller, 'question')).toHaveLength(1);
  });

  // 【補足】コントローラー作成時点で既に有効な承認リクエスト（liveApprovalRequestIds）を初期値として登録する。
  // 画面の再描画などでコントローラーが作り直されても、有効性の情報を失わないため。
  it('seeds approval currency for requests live at construction', async () => {
    const h = harness({
      liveApprovalRequestIds: ['r1'],
      pendingApprovals: [{ id: 'r1', status: 'pending' }],
    });
    const pending = h.controller.respondApproval('r1', 'allow');
    h.resolvePermission();
    await pending;
    h.emitDecision({ requestId: 'r1', applied: true });
    expect(opsOf(h.controller, 'approval')[0]?.state).toBe('established');
  });

  it('seeds from the live-id list, not pendingApprovals membership', async () => {
    // A superseded approval stays listed in pendingApprovals until confirmed;
    // it is not in liveApprovalRequestIds, so it must not be seeded live.
    // 置き換えられた承認は確認されるまで pendingApprovals に残るが、liveApprovalRequestIds には
    // 含まれないので、有効として初期登録してはならない。
    const h = harness({
      liveApprovalRequestIds: [],
      pendingApprovals: [{ id: 'r2', status: 'superseded' }],
    });
    const pending = h.controller.respondApproval('r2', 'allow');
    h.resolvePermission();
    await pending;
    h.emitDecision({ requestId: 'r2', applied: true });
    expect(opsOf(h.controller, 'approval')[0]?.state).toBe('failed');
  });

  // 【補足】r1 の適用イベントは r1 だけを確立し、r2 は unsettled のまま。
  it('a decision for one request does not settle another', async () => {
    const h = harness();
    h.emitCurrency('r1', true);
    h.emitCurrency('r2', true);
    const a = h.controller.respondApproval('r1', 'allow');
    h.resolvePermission();
    await a;
    const b = h.controller.respondApproval('r2', 'allow');
    h.resolvePermission();
    await b;
    h.emitDecision({ requestId: 'r1', applied: true });
    const ops = opsOf(h.controller, 'approval');
    expect(ops.find((o) => o.target.requestId === 'r1')?.state).toBe(
      'established',
    );
    expect(ops.find((o) => o.target.requestId === 'r2')?.state).toBe(
      'unsettled',
    );
  });

  // 【補足】完了したターン pA は中断キューから取り除かれ、次の中断は pB を対象にする。
  it('a finished prompt is evicted from the cancel queue', async () => {
    const h = harness();
    const a = h.controller.submit(input);
    h.admitSubmit('pA');
    await a;
    h.emitPrompt({ promptId: 'pA', outcome: 'completed' });
    const b = h.controller.submit(input);
    h.admitSubmit('pB');
    await b;
    const cancel = h.controller.cancel();
    h.resolveCancel();
    await cancel;
    h.emitPrompt({ promptId: 'pB', outcome: 'cancelled' });
    expect(opsOf(h.controller, 'cancel')[0]?.state).toBe('established');
  });

  // 【補足】履歴ページングの 4 つのフラグを deps から毎回読み、取り違えないこと。
  // 二重ループで「i 番目だけ true」の組み合わせを全通り試し、各フラグが正しいプロパティに対応することを確認する。
  it('projects live history pagination facts from deps', () => {
    const flags = {
      hasOlderHistory: false,
      loadingOlderHistory: false,
      historyCapacityReached: false,
      historyPaginationError: false,
    };
    const h = harness({
      get hasOlderHistory() {
        return flags.hasOlderHistory;
      },
      get loadingOlderHistory() {
        return flags.loadingOlderHistory;
      },
      get historyCapacityReached() {
        return flags.historyCapacityReached;
      },
      get historyPaginationError() {
        return flags.historyPaginationError;
      },
    });
    expect([
      h.controller.hasOlderHistory,
      h.controller.loadingOlderHistory,
      h.controller.historyCapacityReached,
      h.controller.historyPaginationError,
    ]).toEqual([false, false, false, false]);
    const keys = [
      'hasOlderHistory',
      'loadingOlderHistory',
      'historyCapacityReached',
      'historyPaginationError',
    ] as const;
    for (let i = 0; i < keys.length; i++) {
      for (let j = 0; j < keys.length; j++) {
        flags[keys[j]] = i === j;
      }
      expect([
        h.controller.hasOlderHistory,
        h.controller.loadingOlderHistory,
        h.controller.historyCapacityReached,
        h.controller.historyPaginationError,
      ]).toEqual(keys.map((_, j) => i === j));
    }
  });

  // 【補足】activeTurnId は送信キュー（FIFO）の先頭ターン。中断結果の target.turnId には「中断を送った時点」の
  // 先頭ターンが記録され、確定時点の先頭ではないことを確認する。
  it('tracks activeTurnId along the FIFO prompt queue and stamps it on cancel results', async () => {
    const h = harness();
    expect(h.controller.activeTurnId).toBeUndefined();
    const s1 = h.controller.submit(input);
    h.admitSubmit('p1');
    await s1;
    expect(h.controller.activeTurnId).toBe('p1');
    // Queueing p2 behind p1 keeps p1 as the active cancel target.
    // p1 の後ろに p2 を積んでも、中断対象は p1 のまま。
    const s2 = h.controller.submit(input);
    h.admitSubmit('p2');
    await s2;
    expect(h.controller.activeTurnId).toBe('p1');
    // Emit p1's terminal settlement while cancel1 is still in flight so the
    // queue head advances to p2 before cancel1 settles: the returned target
    // must still carry the dispatch-time subject ('p1'), not the settle-time
    // head ('p2') (pins R2-3 against a settle-time queue read).
    // cancel1 の応答待ち中に p1 の終了を発行し、cancel1 の確定前にキュー先頭を p2 に進める。
    // 返される target は確定時点の先頭（'p2'）ではなく、送信時点の対象（'p1'）を保っていなければ
    // ならない（確定時にキューを読む実装への退行を防ぐ R2-3 の固定テスト）。
    const cancel1 = h.controller.cancel();
    h.emitPrompt({ promptId: 'p1', outcome: 'completed' });
    expect(h.controller.activeTurnId).toBe('p2');
    h.resolveCancel('unknown');
    const res1 = await cancel1;
    expect(res1.admission).toBe('unknown');
    expect(res1.target.turnId).toBe('p1');
    const cancel2 = h.controller.cancel();
    h.resolveCancel('rejected');
    const res2 = await cancel2;
    expect(res2.admission).toBe('rejected');
    expect(res2.target.turnId).toBe('p2');
    h.emitPrompt({ promptId: 'p2', outcome: 'completed' });
    expect(h.controller.activeTurnId).toBeUndefined();
    const idleCancel = h.controller.cancel();
    h.resolveCancel('rejected');
    const resIdle = await idleCancel;
    expect(resIdle.target.turnId).toBeUndefined();
  });

  // 【補足】作り直したコントローラーは livePromptIds（実行中の prompt 一覧）で FIFO を復元する。
  // 重複と空文字を除去しないと、1 回の終了イベントで p1 が消えきらず先頭に残り続けてしまう。
  it('seeds and deduplicates livePromptIds so a re-created controller keeps its FIFO head without latching settled prompts', () => {
    const h = harness({ livePromptIds: ['p1', 'p1', '', 'p2'] });
    expect(h.controller.activeTurnId).toBe('p1');
    h.emitPrompt({ promptId: 'p1', outcome: 'completed' });
    // Deduplication ensures one terminal event clears p1 instead of leaving a
    // duplicate p1 latched at the FIFO head.
    // 重複除去により、1 回の終了イベントで p1 が消える。重複した p1 が FIFO 先頭に残り続けることはない。
    expect(h.controller.activeTurnId).toBe('p2');
    h.emitPrompt({ promptId: 'p2', outcome: 'completed' });
    expect(h.controller.activeTurnId).toBeUndefined();
  });
});
