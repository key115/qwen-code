package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionLifecycleStore;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessCapabilityFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore.Action;
import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore.Response;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.time.Clock;
import java.util.concurrent.ExecutorService;

@Component
public class ActionResponseCoordinator {
    private static final Logger LOG = LoggerFactory.getLogger(ActionResponseCoordinator.class);
    private final SessionLifecycleStore sessions;
    private final ManagedActionStore actions;
    private final HarnessConnector harness;
    private final ExecutorService executor;
    private final Clock clock;
    private final ManagedAgentSettings.Dispatch dispatch;
    private final LeaseRenewalRunner runner =
            new LeaseRenewalRunner("action-response-renewal");

    @PreDestroy
    void stopRenewals() {
        runner.close();
    }

    public ActionResponseCoordinator(
            SessionLifecycleStore sessions,
            ManagedActionStore actions,
            HarnessConnector harness,
            @Qualifier("managedAgentExecutor") ExecutorService executor,
            @Qualifier("managedAgentClock") Clock clock,
            ManagedAgentSettings properties) {
        this.sessions = sessions;
        this.actions = actions;
        this.harness = harness;
        this.executor = executor;
        this.clock = clock;
        this.dispatch = properties.getDispatch();
    }

    public void dispatch(String tenant, String session, String operation) {
        if (!harness.isAvailable()) {
            LOG.debug("Action response delivery paused: Harness is disabled operation={}", operation);
            return;
        }
        runner.dispatchOnce(executor, operation, () -> deliver(tenant, session, operation));
    }

    @Scheduled(scheduler = "managedAgentScheduler", fixedDelayString = "${qwen.managed-agent.dispatch.scan-delay:1s}")
    public void recover() {
        actions.settleEndedResponses(clock.millis());
        if (!harness.isAvailable()) {
            return;
        }
        actions.deliverable(clock.millis())
                .forEach(op -> dispatch(op.tenantId(), op.sessionId(), op.operationId()));
    }

    private void deliver(String tenant, String session, String operation) {
        String owner = runner.owner();
        OperationRecord op =
                sessions.claimOperation(
                                tenant, session, operation, owner, dispatch.getLeaseDuration())
                        .orElse(null);
        if (op == null) {
            return;
        }
        long period = LeaseRenewalRunner.renewalPeriodMillis(
                dispatch.getLeaseRenewInterval(), dispatch.getLeaseDuration());
        var renewal = runner.startFixedDelay(
                period,
                () -> sessions.renewLifecycleOperation(tenant, session, operation, owner,
                        op.claimGeneration(), dispatch.getLeaseDuration()),
                error -> LOG.warn("Action response lease renewal failed operation={}", operation, error));
        // The budget terminal records "the Harness never answered", so only
        // a genuinely undelivered answer may reach it. Track the answer
        // itself rather than the exception type: a 200 from resolveAction
        // means the decision IS committed (the Harness commits before it
        // answers) and a 400 is its definitive refusal, so any later failure
        // of that attempt — Java's own projection read or completion write —
        // is not a delivery failure; the attempt keeps retrying until the
        // projection heals or the Action's own end state settles it.
        // 試行上限での終端状態は「Harness から応答がなかった」ことを記録するので、本当に応答を得られなか
        // った場合だけが該当する。例外の型でなく応答そのものを追跡する。resolveAction の 200 は Harness
        // が応答前に決定をコミットした証明で、400 は確定的な拒否である。その後の Java 側の投影読み取りや
        // 完了書き込みの失敗は配送失敗に含めず、投影が追い付くか Action 自身の終端状態で確定するまで再
        // 試行する。
        boolean harnessAnswered = false;
        try (renewal) {
            Response response = actions.response(tenant, session, operation);
            if (settled(op, response)) {
                return;
            }
            if (!renewal.isLive()) {
                return;
            }
            try {
                harness.resolveAction(tenant, session, response.actionId(), response.body());
                harnessAnswered = true;
            } catch (HarnessHttpFailure error) {
                if (settled(op, response)) {
                    return;
                }
                if (error.getStatusCode() == 400) {
                    harnessAnswered = true;
                    actions.complete(op, owner, "invalid_action_response", null, true, clock.millis());
                    return;
                }
                throw error;
            }
            if (settled(op, response)) {
                return;
            }
            throw new DecisionNotYetProjected();
        } catch (HarnessCapabilityFailure error) {
            // A Harness whose capability digest no longer matches will
            // still mismatch on every future negotiation, so returning
            // this command to the outbox would retry it forever. Complete
            // it with the mismatch as the terminal answer — the same
            // terminal path the coordinator takes. Not harness_confirmed:
            // a digest mismatch is a refusal to serve, not the Harness
            // acknowledging the response.
            // Harness の機能ダイジェストが不一致なら将来のネゴシエーションでも一致しない。
            // コマンドをアウトボックスへ戻すと永久に再試行されるので、コーディネーターと同じく不一致を終端
            // 応答として完了する。これは提供の拒否であり、Harness が応答を受領したわけではないため
            // harness_confirmed としない。
            actions.complete(op, owner, error.getCode(), null, false,
                    clock.millis());
            LOG.warn("Action response completed terminally operation={}"
                            + " code={}",
                    operation, error.getCode());
            return;
        } catch (RuntimeException error) {
            if (harnessAnswered) {
                // Persist this attempt's answered watermark before any
                // recovery read can throw it away — a re-claimed attempt
                // must not read budgetExemptAttempt == 0 for a decision the
                // Harness already committed (review round 14, R14-3).
                // 復旧用の読み取りが失敗して情報を失う前に、この試行で応答を受けた位置を永続化する。
                // 再取得した試行が Harness のコミット済み決定に対して budgetExemptAttempt == 0 を読んでは
                // ならない（レビュー第14回、R14-3）。
                sessions.markOperationAnswered(tenant, session, operation,
                        owner, op.claimGeneration());
            }
            // A lost answer may follow a committed decision. Inspect the projection
            // again before returning this command to the outbox.
            // 応答を失っていても決定はコミット済みかもしれない。コマンドをアウトボックスに戻す前にもう一度
            // 投影を確認する。
            Response current = actions.response(tenant, session, operation);
            // One read of the Action serves both the settle check and the
            // expiry check below, so the verdict is taken against a single
            // row version and an answered row that keeps failing costs one
            // query per attempt rather than two (review round 2, R2-11).
            // 以下の確定検査と期限検査は Action を一度読んだ結果を共有する。両方の判定に同じ行バージョンを
            // 使い、応答済みの行で失敗が続いても試行ごとのクエリは2回でなく1回となる（レビュー第2回、
            // R2-11）。
            Action currentAction = action(op, current);
            if (settled(op, current, currentAction)) {
                return;
            }
            // The answer is durable, not per-attempt: an answered attempt
            // reschedules budget-exempt, and the row's watermark keeps every
            // later attempt of the same answer waiting on the projection
            // rather than the Harness — so a mid-lag failure after an
            // answered attempt never records action_response_delivery_failed
            // for a decision the Harness already committed.
            // 応答済みという事実は試行をまたいで永続化される。応答のあった試行は予算の対象外として再予定
            // し、行に記録した位置により以降の同じ応答の試行は Harness でなく投影を待つ。
            // 投影が遅れている途中で失敗しても、Harness が決定をコミット済みなら
            // action_response_delivery_failed とは記録しない。
            boolean answered = harnessAnswered || op.budgetExemptAttempt() > 0;
            // That exemption is bounded by the Action's own life. Once it
            // expired while still `requested`, no projection can make this
            // delivery observable any more, so the wait can no longer
            // succeed — and because Java keeps no expiry scanner of its own,
            // nothing else would ever end it: the row would outlive the
            // Action and, through the open-operation barrier, every later
            // lifecycle operation on the Session. The delivery code would be
            // false here (the Harness did answer), so an expired decision
            // records its own. It stays java_durable: with no projection
            // there is nothing the Harness confirmed that Java could certify.
            // 試行予算の免除は Action 自身の有効期間までである。requested のまま期限切れになると投影で今回
            // の配送を観測可能にする余地はなく、待ち続けても成功しない。Java 側には専用の期限走査がない
            // ので、放置すれば行が Action より長く存続し、未完了操作のバリアーによって後続の Session
            // ライフサイクル操作をすべて妨げる。Harness は実際に応答したため配送失敗を記録せず、
            // 決定の期限切れを示す固有のコードを使う。投影がなく Java が証明できる Harness の確認事項も
            // ないので java_durable を維持する。
            if (answered && decisionExpired(currentAction)) {
                LOG.error(
                        "Action response outlived its Action tenant={} session={}"
                                + " operation={} attempts={}",
                        tenant,
                        session,
                        operation,
                        op.attemptCount(),
                        error);
                actions.complete(
                        op,
                        owner,
                        "action_response_decision_expired",
                        null,
                        false,
                        clock.millis());
                return;
            }
            if (error instanceof RuntimeBrokerException failure
                    && !failure.isRetryable()
                    && "workspace_unavailable".equals(failure.getCode())) {
                // A named refusal keeps its own code even at budget
                // exhaustion — the generic delivery-failed code would name
                // a component that did not fail, and it is on the
                // re-admission allowlist while this one is not: recorded
                // under the generic code, a client retry would resurrect
                // the operation and burn another full budget on a refusal
                // that can never succeed.
                // 名前付きの拒否は試行上限に達しても固有のコードを維持する。汎用の配送失敗コードは実際には
                // 失敗しなかった構成要素を指すうえ、こちらの拒否と異なり再受理の許可リストに入っている。
                // 汎用コードで保存するとクライアントの再試行で操作が復活し、決して成功しない拒否にさらに1
                // 回分の全予算を費やすことになる。
                actions.complete(op, owner, failure.getCode(), null, false,
                        clock.millis());
                return;
            }
            if (!answered
                    && op.attemptCount() - op.budgetExemptAttempt()
                            >= dispatch.getMaxOperationRetries()) {
                LOG.error(
                        "Action response exhausted retries tenant={} session={} operation={} attempts={}",
                        tenant,
                        session,
                        operation,
                        op.attemptCount(),
                        error);
                // The Harness never answered, so the record must not claim
                // a harness_confirmed admission.
                // Harness から応答がなかったため、受理記録に harness_confirmed と書いてはならない。
                actions.complete(
                        op,
                        owner,
                        "action_response_delivery_failed",
                        null,
                        false,
                        clock.millis());
                return;
            }
            long delay =
                    HarnessCoordinator.retryDelay(
                            dispatch.getRetryInitialDelay(),
                            dispatch.getRetryMaxDelay(),
                            op.attemptCount());
            if (answered) {
                sessions.retryOperation(
                        tenant,
                        session,
                        operation,
                        owner,
                        op.claimGeneration(),
                        Math.addExact(clock.millis(), delay),
                        true);
            } else {
                sessions.retryOperation(
                        tenant,
                        session,
                        operation,
                        owner,
                        op.claimGeneration(),
                        Math.addExact(clock.millis(), delay));
            }
            LOG.debug(
                    "Action response will retry operation={} failure={}",
                    operation,
                    error.toString());
        }
    }

    // Admission validates expiresAt as a required number greater than
    // createdAt, so a real Action always carries a deadline. One that is
    // absent is therefore not a deadline but a row this code should not
    // judge: absent a positive expiry the wait continues rather than
    // recording a terminal invented from a missing field.
    // 受け入れ時に expiresAt が必須の数値で createdAt より大きいことを検証し、実際の Action
    // には必ず期限がある。値がない行はこの処理で期限を判定すべきものではない。正の期限がなければ、
    // 欠損フィールドから終端状態を作り出さず待機を続ける。
    private boolean decisionExpired(Action action) {
        long expiresAt = action.options().path("expiresAt").asLong();
        return expiresAt > 0 && clock.millis() >= expiresAt;
    }

    private Action action(OperationRecord op, Response response) {
        return actions.find(op.tenantId(), op.sessionId(), response.actionId()).orElseThrow();
    }

    private boolean settled(OperationRecord op, Response response) {
        return settled(op, response, action(op, response));
    }

    private boolean settled(OperationRecord op, Response response, Action action) {
        if ("requested".equals(action.state())) {
            return false;
        }
        boolean matched =
                "decided".equals(action.state())
                        && ManagedActionStore.decisionDigest(response.body())
                                .equals(action.decisionDigest());
        actions.complete(
                op,
                runner.owner(),
                matched ? null : ManagedActionStore.endedCode(action.state()),
                matched ? action.decisionReceiptId() : null,
                true,
                clock.millis());
        return true;
    }

    // The Harness answered 200, which it only does after committing the
    // decision, but Java's projection does not show it yet. The delivery
    // succeeded; the pending work is the projection's.
    // Harness は決定をコミットしてから返す 200 で応答したが、Java の投影にはまだ現れていない。
    // 配送は成功済みで、残っているのは投影の処理である。
    private static final class DecisionNotYetProjected extends IllegalStateException {
        DecisionNotYetProjected() {
            super("The Action has no committed decision yet");
        }
    }
}
