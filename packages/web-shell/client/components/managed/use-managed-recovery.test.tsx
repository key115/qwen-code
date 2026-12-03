// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedSessionRecovery,
} from './managed-agent-provider';
import { useManagedRecovery } from './use-managed-recovery';

// 【補足】このファイルの役割: use-managed-recovery.ts の useManagedRecovery フック
// （中断されたターンの「リカバリー（復旧）状態」を recovery API からポーリングし、送信可否を決める。
// ManagedSessionsPage.tsx から利用）を検証するテスト。
// 1 行目の `@vitest-environment jsdom` は DOM 付き環境で実行させる指定（visibilityState などを使うため）。
// vi.useFakeTimers() で setTimeout を偽の時計に置き換え、advanceTimersByTimeAsync で
// 時間を進めることで、5 秒ごとのポーリングや 30 秒上限のバックオフを実時間を待たずに検証する。
// 主な検証観点:
// - ポーリングの開始・停止条件（interactive、ready、終了済みセッション）とバックオフ間隔
// - 読み取り失敗時も送信制限を維持すること、失敗表示が後の成功で消えること
// - 複数レプリカ構成で起きる一時的な「証跡なし（recovery_evidence_unavailable）」判定を
//   2 回連続で観測するまで採用しない「保留（hold）」の挙動と、その間の送信ゲート（canSend）

describe('useManagedRecovery', () => {
  let root: Root;
  let provider: ManagedAgentProvider;
  let summary: ManagedAgentSessionSummary;
  let current: ReturnType<typeof useManagedRecovery>;
  let refresh: ReturnType<typeof vi.fn>;
  let interactive: boolean;
  // 【補足】基本となる判定: 入力の確定待ち（awaiting_evidence / input_unsettled）で、
  // 次のターンはまだ送信不可（nextTurnAllowed: false）。
  const blocked: ManagedSessionRecovery = {
    state: 'awaiting_evidence',
    reasonCode: 'input_unsettled',
    turnId: 't1',
    nextTurnAllowed: false,
    actions: { recheck: true, cancel: false, continueInNewSession: true },
  };
  // 【補足】フックを呼んで戻り値を current に保存するだけの検証用コンポーネント。
  function Probe() {
    current = useManagedRecovery(
      provider,
      'client',
      summary,
      interactive,
      refresh,
    );
    return null;
  }
  const render = () =>
    act(async () => {
      root.render(<Probe />);
    });
  // 【補足】tick は基本ポーリング間隔（5 秒）ぶん、advance は任意の ms ぶん偽の時計を進める。
  // act() で包むので、進めた結果のタイマー処理と状態更新まで反映される。
  const tick = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
  const advance = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };
  // 【補足】既定ではターン t1 が failed で blocked 判定を持つセッション。provider.recovery の
  // query は blocked を、recheck は recovering を返すモック（recheck はこのファイルでは未使用）。
  beforeEach(() => {
    vi.useFakeTimers();
    interactive = true;
    summary = {
      sessionId: 's1',
      title: '',
      activeTurnId: 't1',
      phase: 'failed',
      createdAt: 1,
      admittedAt: 1,
      updatedAt: 2,
      runtimeReady: true,
      runtimeState: 'ready',
      capabilities: { canSend: false, canCancel: false },
      recovery: blocked,
    };
    refresh = vi.fn();
    provider = {
      storageKey: 'tenant:actor',
      recovery: {
        query: vi.fn().mockResolvedValue(blocked),
        recheck: vi.fn().mockResolvedValue({ ...blocked, state: 'recovering' }),
      },
    } as unknown as ManagedAgentProvider;
    root = createRoot(document.createElement('div'));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // 【補足】描画直後に 1 回読み取り、以後 5 秒ごとに読み取ること、読み取った新しい状態
  // （recovering）が value に反映されること、interactive を false にするとポーリングが止まることを確認する。
  it('polls every five seconds while visible and stops when inactive', async () => {
    await render();
    expect(provider.recovery!.query).toHaveBeenCalledTimes(1);
    await tick();
    expect(provider.recovery!.query).toHaveBeenCalledTimes(2);
    vi.mocked(provider.recovery!.query).mockResolvedValue({
      ...blocked,
      state: 'recovering',
    });
    await tick();
    expect(current.value?.state).toBe('recovering');
    interactive = false;
    await render();
    const count = vi.mocked(provider.recovery!.query).mock.calls.length;
    await tick();
    expect(provider.recovery!.query).toHaveBeenCalledTimes(count);
  });

  // 【補足】初回の読み取りが失敗しても、summary 由来の制限（nextTurnAllowed: false）を維持して
  // エラーを表示すること（失敗を「送信可」と誤解しない）。その後 ready が読めたら採用し、
  // 状態が変わったので summary の再取得（refresh）を 1 回行うことを確認する。
  it('keeps restrictions after unreadable evidence and refreshes summary on affirmative settlement', async () => {
    vi.mocked(provider.recovery!.query).mockRejectedValueOnce(
      new Error('unreadable'),
    );
    await render();
    expect(current.value?.nextTurnAllowed).toBe(false);
    expect(current.error).toContain('unreadable');
    vi.mocked(provider.recovery!.query).mockResolvedValue({
      ...blocked,
      state: 'ready',
      nextTurnAllowed: true,
    });
    await tick();
    expect(current.value?.state).toBe('ready');
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  // 【補足】判定が変わらない場合でも、次の読み取りが成功したらエラー表示を消すことを確認する。
  it('clears a failed read once a later read confirms the same verdict', async () => {
    vi.mocked(provider.recovery!.query).mockRejectedValueOnce(
      new Error('unreadable'),
    );
    await render();
    expect(current.error).toContain('unreadable');
    // The verdict is unchanged, so only the failure has to go: a latched
    // refusal would report a stale error for the rest of the Session.
    // （訳: 判定は変わっていないので、消すべきは失敗表示だけ。失敗を保持し続けると、
    // セッションの残りの間ずっと古いエラーを表示してしまう。）
    await tick();
    expect(current.value?.state).toBe('awaiting_evidence');
    expect(current.error).toBeUndefined();
  });

  // 【補足】API が別ターン（old）の判定を返した場合は採用せず（送信不可のまま）、
  // summary が古い可能性があるので再取得（refresh）だけ行うことを確認する。
  it('does not install stale evidence for a different Turn', async () => {
    vi.mocked(provider.recovery!.query).mockResolvedValue({
      ...blocked,
      turnId: 'old',
      state: 'ready',
      nextTurnAllowed: true,
    });
    await render();
    expect(current.value?.nextTurnAllowed).toBe(false);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  // 【補足】以降のテスト用の判定。ready は送信可能、miss は「証跡が取得できない」ため運用者対応が
  // 必要という判定で、複数レプリカ構成では誤って返ることがあるため、フックは 2 回連続で観測するまで保留する。
  const ready: ManagedSessionRecovery = {
    ...blocked,
    state: 'ready',
    reasonCode: 'ready',
    turnId: 't1',
    nextTurnAllowed: true,
    actions: { recheck: false, cancel: false, continueInNewSession: false },
  };
  const miss: ManagedSessionRecovery = {
    ...blocked,
    state: 'operator_required',
    reasonCode: 'recovery_evidence_unavailable',
    turnId: 't1',
  };

  // 【補足】ready が確認済みの状態で summary が miss（かつ canSend: false）に変わっても、
  // 確認の読み取りが ready を返す（miss を否定する）なら ready を保持し、送信ゲートも
  // 信頼した読み取り時の値（canSend: true）を維持することを確認する。
  it('keeps a confirmed ready verdict when a summary miss is contradicted', async () => {
    summary.recovery = ready;
    summary.capabilities = { canSend: true, canCancel: false };
    // The confirming read reaches a replica that holds the attachment.
    // （訳: 確認の読み取りは attachment を保持しているレプリカに届く、という想定。）
    vi.mocked(provider.recovery!.query).mockResolvedValue({ ...ready });
    await render();
    expect(current.value?.state).toBe('ready');
    summary = {
      ...summary,
      capabilities: { canSend: false, canCancel: false },
      recovery: { ...miss },
    };
    await render();
    expect(current.value?.state).toBe('ready');
    // The held verdict also keeps the send gate the summary no longer reports.
    // （訳: 保持中の判定は、summary がもう報告していない送信ゲートも維持する。）
    expect(current.canSend).toBe(true);
    expect(current.value).not.toBe(summary.recovery);
  });

  // 【補足】前のテストの逆で、確認の読み取りも miss を返した場合（2 回連続の観測）は
  // operator_required を採用し、canSend の上書きをやめて（undefined）summary の値に従うことを確認する。
  it('adopts the miss once the recovery read agrees', async () => {
    summary.recovery = ready;
    summary.capabilities = { canSend: true, canCancel: false };
    vi.mocked(provider.recovery!.query).mockResolvedValue({ ...miss });
    await render();
    expect(current.value?.state).toBe('ready');
    summary = {
      ...summary,
      capabilities: { canSend: false, canCancel: false },
      recovery: { ...miss },
    };
    await render();
    expect(current.value?.state).toBe('operator_required');
    expect(current.canSend).toBeUndefined();
  });

  // 【補足】まだ判定を何も採用していない状態で最初に miss が来ても即採用せず保留し、
  // 確認の読み取り（ここでは ready）を行ってその結果を採用することを確認する。
  it('holds a first miss even when nothing has been published yet', async () => {
    summary.recovery = undefined;
    vi.mocked(provider.recovery!.query).mockResolvedValue({ ...ready });
    await render();
    expect(current.value).toBeUndefined();
    summary = { ...summary, recovery: { ...miss } };
    await render();
    expect(current.value?.state).toBe('ready');
    expect(provider.recovery!.query).toHaveBeenCalled();
  });

  it('keeps the summary send gate while a first miss is unconfirmed', async () => {
    // No trusted read exists yet, so the hold must not open sending: the
    // summary's own restriction is the only authorization on screen.
    //
    // 日本語
    // まだ信頼できる読み取りが無いので、保留によって送信を許可してはならない。
    // 画面上で根拠になる許可は summary 自身の制限だけである。
    // 【補足】query を永遠に解決しない Promise にして、確認の読み取りが終わらない状況を作っている。
    summary.recovery = { ...miss };
    summary.capabilities = { canSend: false, canCancel: false };
    vi.mocked(provider.recovery!.query).mockReturnValue(
      new Promise<never>(() => undefined),
    );
    await render();
    expect(current.value).toBeUndefined();
    expect(current.canSend).toBe(false);
  });

  // 【補足】summary から recovery が無くなったら（復旧が不要になったら）、フックの判定も消えることを確認する。
  // interactive=false にしてポーリングを止め、summary 由来の変化だけを観測している。
  it('clears the verdict when a summary drops recovery', async () => {
    interactive = false;
    await render();
    expect(current.value?.state).toBe('awaiting_evidence');
    summary = { ...summary, recovery: undefined };
    await render();
    expect(current.value).toBeUndefined();
  });

  // 【補足】operator_required が変わらず続く場合、読み取り間隔が 5s → 10s → 20s → 30s → 30s と
  // 指数バックオフ（exponential backoff）で延び、30 秒で頭打ちになることを確認する
  // （運用者対応待ちの間にサーバーへ無駄な負荷をかけないため）。
  it('backs off while operator_required stays stable and caps at thirty seconds', async () => {
    const stable: ManagedSessionRecovery = {
      ...blocked,
      state: 'operator_required',
      reasonCode: 'recovery_blocked',
    };
    summary.recovery = stable;
    vi.mocked(provider.recovery!.query).mockImplementation(async () => ({
      ...stable,
    }));
    await render();
    expect(provider.recovery!.query).toHaveBeenCalledTimes(1);
    await advance(5_000);
    expect(provider.recovery!.query).toHaveBeenCalledTimes(2);
    await advance(10_000);
    expect(provider.recovery!.query).toHaveBeenCalledTimes(3);
    await advance(20_000);
    expect(provider.recovery!.query).toHaveBeenCalledTimes(4);
    await advance(30_000);
    expect(provider.recovery!.query).toHaveBeenCalledTimes(5);
    await advance(30_000);
    expect(provider.recovery!.query).toHaveBeenCalledTimes(6);
  });

  // 【補足】バックオフで間隔が延びた後に別セッション（s2）を選ぶと、状態が初期化されて
  // 再び 5 秒間隔から始まることを確認する。
  it('restarts the backoff when another Session becomes selected', async () => {
    const stable: ManagedSessionRecovery = {
      ...blocked,
      state: 'operator_required',
      reasonCode: 'recovery_blocked',
    };
    summary.recovery = stable;
    vi.mocked(provider.recovery!.query).mockImplementation(async () => ({
      ...stable,
    }));
    await render();
    await advance(35_000);
    expect(provider.recovery!.query).toHaveBeenCalledTimes(4);
    summary = { ...summary, sessionId: 's2', recovery: { ...stable } };
    await render();
    const afterSwitch = vi.mocked(provider.recovery!.query).mock.calls.length;
    await advance(5_000);
    expect(provider.recovery!.query).toHaveBeenCalledTimes(afterSwitch + 1);
  });

  // 【補足】reasonCode が session_not_active（セッションが終了済み）の場合は、
  // 読み取っても状況は変わらないのでポーリング自体を行わないことを確認する。
  it('stops polling once the Session is terminal', async () => {
    summary.recovery = {
      ...blocked,
      state: 'operator_required',
      reasonCode: 'session_not_active',
      actions: { recheck: false, cancel: false, continueInNewSession: true },
    };
    await render();
    expect(provider.recovery!.query).not.toHaveBeenCalled();
    await tick();
    expect(provider.recovery!.query).not.toHaveBeenCalled();
  });
});
