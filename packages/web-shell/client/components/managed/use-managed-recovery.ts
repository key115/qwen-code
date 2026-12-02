import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedSessionRecovery,
} from './managed-agent-provider';

// 【補足】このファイルの役割: マネージドセッションの「リカバリー（復旧）状態」を監視する
// React フック useManagedRecovery を提供する。ターン（1 回の依頼〜応答）が中断された後、
// 次のメッセージを送ってよいか（ready）、運用者の対応が必要か（operator_required）などを
// サーバーの recovery API からポーリングして取得し、送信可否（canSend）の判断材料を返す。
// 主な呼び出し元: ManagedSessionsPage.tsx。表示文言は managed-recovery-messages.ts が担当。
// 特徴: 複数レプリカ構成で一時的に誤った「証跡なし」判定が返ることを考慮し、
// 同一ターンで 2 回連続観測するまで判定を採用しない（ちらつき防止）。

// 【補足】ポーリング間隔の基本値（5 秒）と上限（30 秒）。operator_required の状態が変わらない
// 間は指数バックオフ（exponential backoff）で間隔を延ばす（下の delay() 参照）。
const RECOVERY_POLL_MS = 5_000;
const RECOVERY_POLL_MAX_MS = 30_000;

// 【補足】引数: summary = セッション概要（recovery と canSend を含む）、interactive = 操作可能な
// 画面か（false ならポーリングしない）、refreshSummary = 概要の再取得関数。
// 戻り値: value（採用中のリカバリー判定）、canSend（概要と異なる判定を保持中のときだけ
// 上書きすべき送信可否、それ以外は undefined）、error（直近の読み取り失敗）。
export function useManagedRecovery(
  provider: ManagedAgentProvider,
  clientId: string,
  summary: ManagedAgentSessionSummary | undefined,
  interactive: boolean,
  refreshSummary: () => Promise<ManagedAgentSessionSummary | undefined>,
) {
  const sessionId = summary?.sessionId;
  const key = JSON.stringify([provider.storageKey, sessionId]);
  const [snapshot, setSnapshot] = useState<{
    key: string;
    value?: ManagedSessionRecovery;
    error?: string;
  }>({ key });
  const [pending, setPending] = useState(false);
  const lifetime = useRef<AbortController | undefined>(undefined);
  const refreshRef = useRef(refreshSummary);
  refreshRef.current = refreshSummary;
  const currentValue = useRef<ManagedSessionRecovery | undefined>(undefined);
  // canSend from the summary that produced the verdict the hook trusts; a held
  // verdict must not follow the raw summary's recovery-derived send gate.
  // （訳: フックが信頼している判定を生んだ summary の canSend。保持中の判定は、生の summary が
  // リカバリー状態から計算した送信ゲートに追従してはならない。）
  const trustedCanSend = useRef<boolean | undefined>(undefined);
  // 【補足】stableReads: 同じ state / reasonCode が連続で読めた回数（バックオフの計算に使う）。
  // suppressed: 「証跡なし」判定を何回連続で見たか（turnId ごと）。2 回目で採用する。
  const stableReads = useRef(0);
  const suppressed = useRef<{ turnId?: string; count: number }>({
    count: 0,
  });
  const summaryRef = useRef(summary);
  summaryRef.current = summary;
  // A held verdict keeps the gate of the read that produced it. Before any
  // read is trusted there is no held gate, so the summary's own gate applies.
  // （訳: 保持中の判定は、それを生んだ読み取り時の送信ゲートを維持する。まだどの読み取りも
  // 信頼していない段階では保持ゲートが無いので、summary 自身のゲートを使う。）
  const trustedCanSendDefault = summary?.capabilities.canSend;
  const value = snapshot.key === key ? snapshot.value : undefined;
  currentValue.current = value;

  // 【補足】プロバイダーまたはセッションが変わったら、ポーリング用の状態をすべて初期化する。
  useEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    stableReads.current = 0;
    suppressed.current = { count: 0 };
    trustedCanSend.current = undefined;
    setPending(false);
    setSnapshot({ key });
    return () => abort.abort();
  }, [provider, key]);

  // 【補足】新しい判定を採用して state に反映し、直前の判定を返す。判定内容（state と
  // reasonCode）が前回と同じなら stableReads を増やし、変わったら 0 に戻す。
  // useCallback は関数をメモ化して、依存値が変わらない限り同じ参照を返す React フック。
  const publish = useCallback(
    (next?: ManagedSessionRecovery) => {
      const previous = currentValue.current;
      if (previous !== next) {
        stableReads.current =
          previous?.state === next?.state &&
          previous?.reasonCode === next?.reasonCode
            ? stableReads.current + 1
            : 0;
      }
      currentValue.current = next;
      setSnapshot((current) => ({
        ...(current.key === key ? current : { key }),
        value: next,
        // A confirmed read supersedes an earlier failed one: keeping the
        // failure would report a stale refusal for the rest of the Session,
        // even when the verdict itself did not change.
        // （訳: 確認できた読み取りは以前の失敗を上書きする。失敗を残すと、判定自体が
        // 変わっていなくても、セッションの残りの間ずっと古い拒否を表示し続けてしまう。）
        error: undefined,
      }));
      return previous;
    },
    [key],
  );

  // 【補足】受け取った判定を採用するか判断する。戻り値の held=true は「今回は採用を保留し、
  // 現在の値を保持した」ことを示す。保留対象は operator_required かつ
  // recovery_evidence_unavailable（証跡が取得できない）の判定のみで、他は即採用する。
  const accept = useCallback(
    (
      incoming?: ManagedSessionRecovery,
    ): { value?: ManagedSessionRecovery; held: boolean } => {
      const current = currentValue.current;
      if (!incoming) {
        suppressed.current = { count: 0 };
        return { held: false };
      }
      const miss =
        incoming.state === 'operator_required' &&
        incoming.reasonCode === 'recovery_evidence_unavailable';
      if (!miss) {
        suppressed.current = { count: 0 };
        return { value: incoming, held: false };
      }
      const count =
        suppressed.current.turnId === incoming.turnId
          ? suppressed.current.count + 1
          : 1;
      suppressed.current = { turnId: incoming.turnId, count };
      // 多副本部署里没有 attachment 的副本会把 ready 读成 evidence unavailable；
      // 同一轮次连续两次读到缺失才接受，避免一次读就收回发送能力造成闪烁
      // （訳: 複数レプリカ構成では、attachment を持たないレプリカが ready を
      // 「evidence unavailable（証跡なし）」と読んでしまう。同じターンで 2 回連続して欠落を
      // 読んだときだけ採用し、1 回の読み取りで送信権限を取り上げて表示がちらつくのを防ぐ。）
      return count > 1
        ? { value: incoming, held: false }
        : { value: current, held: true };
    },
    [],
  );

  // 【補足】ポーリングが必要な条件: 判定を保留中、または ready 以外の状態で、かつ
  // 「ターン実行中」「セッション非アクティブ」といった summary 側の更新で分かる理由ではない場合。
  // 下の effect は、summary が更新されるたびにその recovery を accept → publish する。
  const pollRecovery =
    pending ||
    (value !== undefined &&
      value.state !== 'ready' &&
      value.reasonCode !== 'turn_active' &&
      value.reasonCode !== 'session_not_active');
  useEffect(() => {
    if (!summary) return;
    const decision = accept(summary.recovery);
    if (decision.held) {
      setPending(true);
      return;
    }
    setPending(false);
    trustedCanSend.current = summary.capabilities.canSend;
    publish(decision.value);
  }, [accept, publish, summary]);

  // 【補足】recovery API を 1 回読む。手順:
  // 1. 応答の turnId が summary のアクティブターンと違えば、summary が古いので再取得して終わる。
  // 2. accept で保留判定なら pending にして終わる。
  // 3. 採用したら publish し、state や nextTurnAllowed（次ターン許可）が変わっていれば
  //    summary を再取得して送信可否などを最新化する。
  // 失敗時は error に文字列化して保持する（中断による失敗は無視）。
  const read = useCallback(async () => {
    const api = provider.recovery;
    const abort = lifetime.current;
    if (!api || !sessionId || !abort || abort.signal.aborted) return;
    try {
      const next = await api.query(sessionId, {
        clientId,
        signal: abort.signal,
      });
      if (abort.signal.aborted) return;
      if (next.turnId !== summaryRef.current?.activeTurnId) {
        await refreshRef.current();
        return;
      }
      if (accept(next).held) {
        setPending(true);
        return;
      }
      setPending(false);
      const previous = publish(next);
      if (
        previous?.state !== next.state ||
        previous?.nextTurnAllowed !== next.nextTurnAllowed
      )
        await refreshRef.current();
    } catch (error) {
      if (!abort.signal.aborted)
        setSnapshot((current) => ({
          ...(current.key === key ? current : { key }),
          error: String(error),
        }));
    }
  }, [accept, publish, provider, clientId, sessionId, key]);

  // 【補足】ポーリングのループ。setInterval ではなく「読み取り完了後に次の setTimeout を
  // 予約する」方式なので、読み取りが重なることがない。タブが非表示（visibilityState='hidden'）
  // の間は読み取りを飛ばし、表示に戻った瞬間（visibilitychange イベント）に即時読み取りする。
  // クリーンアップで cancelled を立ててタイマーとリスナーを解除する。
  useEffect(() => {
    if (!interactive || !provider.recovery || !pollRecovery) return;
    let cancelled = false;
    let reading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // 【補足】operator_required が安定して続く場合は 5s → 10s → 20s → 30s（上限）と延ばす。
    const delay = () =>
      currentValue.current?.state === 'operator_required'
        ? Math.min(
            RECOVERY_POLL_MS * 2 ** Math.max(0, stableReads.current - 1),
            RECOVERY_POLL_MAX_MS,
          )
        : RECOVERY_POLL_MS;
    const schedule = () => {
      if (!cancelled) timer = setTimeout(tick, delay());
    };
    const tick = () => {
      if (cancelled) return;
      if (document.visibilityState === 'hidden' || reading) {
        schedule();
        return;
      }
      reading = true;
      void read().finally(() => {
        reading = false;
        schedule();
      });
    };
    tick();
    const onVisible = () => {
      if (document.visibilityState === 'hidden' || reading) return;
      if (timer !== undefined) clearTimeout(timer);
      tick();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [interactive, provider, read, pollRecovery]);

  // 【補足】フックが採用している判定が summary の判定と食い違っているか。食い違っている間は
  // summary の canSend をそのまま使うと誤るため、下で canSend を上書きする。
  const summaryVerdict = summary?.recovery;
  const valueDiffersFromSummary =
    value !== undefined &&
    (summaryVerdict === undefined ||
      value.state !== summaryVerdict.state ||
      value.reasonCode !== summaryVerdict.reasonCode ||
      value.turnId !== summaryVerdict.turnId);
  return {
    value,
    // While the hook holds a verdict the raw summary disagrees with, the send
    // gate must follow the verdict and the authorization from the read that
    // produced it, not a canSend recomputed from the distrusted miss.
    // （訳: 生の summary と食い違う判定をフックが保持している間、送信ゲートはその判定と、
    // それを生んだ読み取り時の許可に従うべきであり、信頼していない「欠落」判定から
    // 再計算された canSend に従ってはならない。）
    canSend:
      pending || valueDiffersFromSummary
        ? (trustedCanSend.current ?? trustedCanSendDefault)
        : undefined,
    error: snapshot.key === key ? snapshot.error : undefined,
  };
}
