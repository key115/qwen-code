package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.SideQueryTarget;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.Claim;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.Context;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.Create;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.Page;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.Query;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedSideQueries;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicBoolean;

// 【補足】このファイルの役割: 「サイドクエリ（side query）」の制御。メインの会話ターンとは別に、会話の内容について
// 横から質問する（btw 質問）や、これまでの要約（recap）を生成する短い問い合わせを、Harness に実行させる。
// - 呼び出し元: server の api/ManagedSideQueryController（context / create / get / list / cancel）。
// - 状態の正（source of truth）は DB 側 ManagedSideQueries（persistence 実装）。このクラスはプロセス内で
//   「実行中のサイドクエリ」を executions に保持し、Harness インスタンスとの接続（SideQueryTarget）を管理する。
// - 所有権は SQL の「フェンス（fencing）」で守る: claim（instanceId/bootId/generation/token）を持つ実行者だけが
//   結果を書ける。プロセスが落ちても DB 側で期限切れ処理（reconcileExpired）が中断扱いにする。
// 全体の流れ:
//   1. create(): DB に受け付け（admit）→ 新規生成が必要なら dispatch()
//   2. dispatch(): Harness の実行先を用意し、DB で claim を取得、別スレッドで submit()
//   3. submit(): 凍結済み入力の情報と、結果を書き戻すための内部 Store API の URL・トークンを Harness に送る
//   4. reconcile()（1 秒ごと）: 期限切れ・終了・Harness 消失を検出して、中断（interrupt）と解放（release）を行う
@Service
public class ManagedSideQueryService {
    private static final Logger LOG = LoggerFactory.getLogger(ManagedSideQueryService.class);
    // 【補足】期限（deadlineAt）を過ぎてからさらにこの猶予（30 秒）を超えたら、状態照会の結果を待たずに解放する。
    private static final long RELEASE_GRACE_MILLIS = 30_000;
    private final ManagedSideQueries queries;
    private final ManagedAgentSettings settings;
    private final HarnessConnector harness;
    private final ExecutorService executor;
    // 【補足】クエリ ID → 実行中の情報。HTTP スレッド・実行スレッド・スケジューラから同時に触るので ConcurrentHashMap。
    private final Map<String, Execution> executions = new ConcurrentHashMap<>();

    // 【補足】1 件の実行状態。submitted は「submit() の処理が終わった（成否問わず）」ことを示すフラグで、
    // reconcile() は submit 完了前の実行には手を出さない。wireClaim() は Harness へ送る claim の JSON 形。
    private record Execution(String tenant, String actor, String session, String query,
            SideQueryTarget target, Claim claim, AtomicBoolean submitted, long deadlineAt) {
        Map<String, Object> wireClaim() {
            return Map.of("instanceId", claim.instanceId(), "bootId", claim.bootId(),
                    "generation", claim.generation(), "token", claim.token());
        }
    }

    public ManagedSideQueryService(ManagedSideQueries queries, ManagedAgentSettings settings,
            HarnessConnector harness, @Qualifier("managedAgentExecutor") ExecutorService executor) {
        this.queries = queries;
        this.settings = settings;
        this.harness = harness;
        this.executor = executor;
    }

    // 【補足】サイドクエリが使えるのは、機能フラグ有効・セッションストア有効・Harness が対応している場合のみ。
    private boolean available() {
        return settings.isSideQueriesEnabled() && settings.getSessionStore().isEnabled() && harness.supportsSideQueries();
    }

    // 【補足】UI 向けに「今サイドクエリを生成できるか」と、できない理由（harness_unavailable / side_queries_disabled 等）を返す。
    // DB 上は生成可能でもサーバー設定や Harness の状態で不可なら、その理由で上書きする。
    public Context context(String tenant, String actor, String session) {
        var context = queries.context(tenant, actor, session);
        boolean generation = context.generationAvailable() && available();
        String reason = context.unavailableReason();
        if (context.generationAvailable() && !generation) {
            reason = settings.isSideQueriesEnabled() ? "harness_unavailable" : "side_queries_disabled";
        }
        return new Context(context.actorScopeKey(), context.contentVersion(), context.completedUserTurnCount(),
                context.mainInputBoundary(), generation && context.automaticEligible(), generation, reason,
                context.latestRecapContentVersion(), context.latestRecapUserTurnCount());
    }

    // 【補足】サイドクエリを作成する。admit() は既存の recap を再利用できればそれを返し（dispatch=false）、
    // 新規生成が必要なら dispatch=true を返す。最後に DB から最新の状態を読み直して返す。
    public Query create(String tenant, String actor, String session, Create request) {
        var admitted = queries.admit(tenant, actor, session, request, available());
        if (admitted.dispatch()) {
            dispatch(tenant, actor, session, admitted.query());
        }
        return queries.get(tenant, actor, session, admitted.query().queryId());
    }

    // 【補足】実行の準備をして、送信処理を executor（別スレッド）に任せる（HTTP 応答を待たせないため）。
    // 途中で失敗した場合は、作れたところまでの資源（実行登録 or Harness 接続）を片付け、DB 上は中断扱いにする。
    private void dispatch(String tenant, String actor, String session, Query query) {
        SideQueryTarget target = null;
        Execution execution = null;
        try {
            target = harness.prepareSideQuery();
            Claim claim = queries.claim(tenant, session, query.queryId(), target.instanceId(), target.bootId());
            execution = new Execution(tenant, actor, session, query.queryId(), target, claim, new AtomicBoolean(),
                    query.deadlineAt());
            executions.put(query.queryId(), execution);
            Execution accepted = execution;
            executor.execute(() -> submit(accepted, query.deadlineAt()));
        } catch (RuntimeException refused) {
            if (execution != null) {
                release(execution);
            } else if (target != null) {
                target.close();
            }
            interrupt(tenant, session, query.queryId(), "side_query_dispatch_interrupted");
        }
    }

    // 【補足】Harness にサイドクエリを送信する（executor のスレッドで実行）。
    // sent フラグの意味: 送信を試みる前に失敗した → Harness は何も知らないので即解放してよい。
    // 送信を試みた後に例外 → Harness 側で動いているかもしれない（結果不確定）ので、解放せず reconcile() に任せる。
    // Harness が active=false（既に担当していない）と答えたら所有者喪失として中断・解放する。
    private void submit(Execution execution, long deadlineAt) {
        boolean sent = false;
        try {
            String base = settings.getSessionStore().getBaseUrl().replaceAll("/+$", "");
            var frozen = queries.frozen(execution.tenant(), execution.session(), execution.query(), execution.claim());
            var body = Map.<String, Object>of("queryId", execution.query(), "sessionId", execution.session(),
                    "claim", execution.wireClaim(), "deadlineAt", deadlineAt,
                    "modelConfigDigest", frozen.modelConfigDigest(),
                    "store", Map.of("baseUrl", base + "/internal/managed-session-store/v1/sessions/"
                            + execution.session() + "/side-queries/" + execution.query(),
                            "tenantId", execution.tenant(), "token", settings.getHarness().getToken()));
            sent = true;
            var result = execution.target().submit(body);
            if (Boolean.FALSE.equals(result.get("active"))) {
                interrupt(execution.tenant(), execution.session(), execution.query(), "side_query_owner_lost");
                release(execution);
            }
        } catch (RuntimeException uncertain) {
            interrupt(execution.tenant(), execution.session(), execution.query(), "side_query_dispatch_interrupted");
            if (!sent) {
                release(execution);
            }
        } finally {
            execution.submitted().set(true);
        }
    }

    public Query get(String tenant, String actor, String session, String query) {
        return queries.get(tenant, actor, session, query);
    }

    public Page list(String tenant, String actor, String session, String cursor, int limit) {
        return queries.list(tenant, actor, session, cursor, limit);
    }

    // 【補足】取り消し: まず DB 上で取り消し（これが正）、このプロセスで実行中なら Harness にも中止を伝える。
    // 中止の通知は別スレッドで行うが、シャットダウン中で executor が受け付けない場合はその場で実行する。
    public Query cancel(String tenant, String actor, String session, String query) {
        Query cancelled = queries.cancel(tenant, actor, session, query);
        var execution = executions.get(query);
        if (execution != null) {
            try {
                executor.execute(() -> abort(execution));
            } catch (RejectedExecutionException shuttingDown) {
                abort(execution);
            }
        }
        return cancelled;
    }

    private static void abort(Execution execution) {
        try {
            execution.target().cancel(execution.query(), execution.wireClaim());
        } catch (RuntimeException unavailable) {
            // SQL fencing remains authoritative when the process cannot be reached.
            // プロセスに到達できなくても、所有権の判断には引き続き SQL のフェンスを用いる。
        }
    }

    // 【補足】1 秒ごとの後始末。DB 側の期限切れ処理を行った後、実行中の各クエリについて:
    //   1. 期限 + 猶予を過ぎていれば無条件に解放
    //   2. DB の状態を読み、終了済み（terminal）なら Harness に中止を通知。権限喪失（ManagedAgentException）なら中断扱い
    //   3. Harness に状態を照会し、active=false なら（未終了なら中断にしてから）解放
    @Scheduled(scheduler = "managedAgentScheduler", fixedDelay = 1000)
    public void reconcile() {
        try {
            queries.reconcileExpired();
        } catch (RuntimeException unavailable) {
            LOG.warn("Side-query expiry reconciliation failed: {}", unavailable.getClass().getSimpleName());
        }
        for (var execution : executions.values()) {
            if (!execution.submitted().get()) {
                continue;
            }
            // Bound retention by the query's own deadline plus a grace window. A
            // harness that dies mid-query makes the status probe throw transport
            // noise forever, so release (idempotent close) must not depend on a
            // successful probe or the pool Member leaks for the control plane's
            // lifetime. SQL expiry reconciliation already interrupts the row past
            // its deadline; this only frees the client-side target and count.
            // 保持期間はクエリ自身の期限と猶予期間の合計に制限する。途中で Harness が停止すると状態照会が
            // 継続して通信エラーになるので、解放（冪等な close）を照会の成功に依存させると、制御プレーンの
            // 存続中ずっとプールの Member が残る。期限を過ぎた行は SQL の照合で中断済みとなる。
            // ここではクライアント側の対象と件数だけを解放する。
            if (System.currentTimeMillis() > execution.deadlineAt() + RELEASE_GRACE_MILLIS) {
                release(execution);
                continue;
            }
            boolean terminal;
            try {
                terminal = queries.get(execution.tenant(), execution.actor(), execution.session(), execution.query()).terminal();
            } catch (ManagedAgentException revoked) {
                interrupt(execution.tenant(), execution.session(), execution.query(), "side_query_owner_lost");
                terminal = true;
            } catch (RuntimeException unavailable) {
                // A transient read failure (deadlock, lock wait, pool timeout) is
                // not ownership loss; expiry reconciliation remains the backstop.
                // デッドロック、ロック待ち、プールのタイムアウトなどの一時的な読取障害は所有権の喪失では
                // ない。期限切れ時の照合が最終的な補完を担う。
                LOG.warn("Side-query reconcile read failed for {}: {}", execution.query(),
                        unavailable.getClass().getSimpleName());
                continue;
            }
            if (terminal) {
                abort(execution);
            }
            try {
                var status = execution.target().status(execution.query(), execution.wireClaim());
                if (Boolean.FALSE.equals(status.get("active"))) {
                    if (!terminal) {
                        interrupt(execution.tenant(), execution.session(), execution.query(), "side_query_owner_lost");
                    }
                    release(execution);
                }
            } catch (RuntimeException unavailable) {
                // The connector normalizes genuine loss (unknown generation, 404)
                // to active:false; what escapes is transport noise, not revocation.
                // 世代不明や 404 などの実際の喪失はコネクターが active:false に正規化する。
                // ここまで伝わるものは通信上の失敗で、権限の失効を意味しない。
                LOG.warn("Side-query status probe failed for {}: {}", execution.query(),
                        unavailable.getClass().getSimpleName());
            }
        }
    }

    // 【補足】DB 上でクエリを中断状態にする（フェンス）。既に存在しない（404）なら何もしない。失敗はログのみ。
    private void interrupt(String tenant, String session, String query, String reason) {
        try {
            queries.interrupt(tenant, session, query, reason);
        } catch (ManagedAgentException absent) {
            if (absent.getStatus() != 404) {
                LOG.warn("Side-query fencing failed for {}: {}", query, absent.getCode());
            }
        } catch (RuntimeException unavailable) {
            LOG.warn("Side-query fencing failed for {}: {}", query, unavailable.getClass().getSimpleName());
        }
    }

    // 【補足】実行登録を外し Harness 接続を閉じる。remove(key, value) は「その値が登録されている場合だけ」消すので、
    // 複数スレッドから同時に呼ばれても close() は 1 回だけになる。
    private void release(Execution execution) {
        if (executions.remove(execution.query(), execution)) {
            execution.target().close();
        }
    }

    // 【補足】アプリ終了時（Spring の @PreDestroy）に、実行中のサイドクエリをすべて中断・中止・解放する。
    @PreDestroy
    public void close() {
        for (var execution : executions.values()) {
            interrupt(execution.tenant(), execution.session(), execution.query(), "side_query_owner_lost");
            abort(execution);
            release(execution);
        }
    }
}
