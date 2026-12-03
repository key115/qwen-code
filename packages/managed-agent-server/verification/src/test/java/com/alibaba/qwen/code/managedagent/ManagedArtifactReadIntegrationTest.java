package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.*;
import com.alibaba.qwen.code.managedagent.api.ApiExceptionHandler;
import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.api.ManagedArtifactController;
import com.alibaba.qwen.code.managedagent.api.RequestIdFilter;
import com.alibaba.qwen.code.managedagent.api.TenantContextArgumentResolver;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.artifact.ManagedArtifactService;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ManagedArtifactPolicy;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationArtifactReader;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Base64;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.spy;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

// 【補足】このファイルの役割: 成果物（artifact: ツール出力のバイト列）の「中身の読み出し」に関する、
// 性能・同時実行・権限の再検証に焦点を当てた結合テスト。ManagedArtifactApiIntegrationTest のフィクスチャと
// API 組み立て（setup / configureApi）を再利用し、ManagedArtifactService.content() の挙動を細かく検証する。
// 重要な概念:
// - 読み出しリース（read lease）: 読み出し 1 回ごとに ma_read_lease に行を入れて同時読み出し数を制限する仕組み。
// - 再検証期間（read revalidation interval）: ストリーミング中、権限ポリシーを毎チャンク確認すると重いので、
//   一定時間（既定 5 秒）は前回の確認結果を信用する。0 なら毎チャンク確認、長いと取り消しの反映が遅れる。
//   多くのテストはこの「安全性と負荷のトレードオフ」の境界を固定するためのもの。
// - 監査ログ（artifact_read ...）: 拒否・完了などの結果を記録する。
class ManagedArtifactReadIntegrationTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String ROOT = "/v1/agents/sessions/session-1";

    // 【補足】8MiB の成果物を全体ダウンロードしたとき、
    // - 読み出しリースの取得（INSERT INTO ma_read_lease）はちょうど 1 回
    // - 発行される SQL 文の数が上限（350×8）以内に収まる（セグメントごとに N+1 クエリが爆発しない）
    // - 内容が正しく、終了後にリースが残っていない（解放漏れなし）
    // ことを確認する。java.lang.reflect.Proxy で JDBC の Connection を包み、createStatement/prepareStatement の
    // 呼び出し回数を数えている（Java 標準の動的プロキシ）。maxRead=4096 は 1 回の読み取りサイズを小さくした条件。
    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(ints = {Integer.MAX_VALUE, 4096})
    void fullDownloadUsesOneLeaseAndBoundsQueriesAcrossObjectSegments(int maxRead) throws Exception {
        var h2 = new org.h2.jdbcx.JdbcDataSource();
        h2.setURL("jdbc:h2:mem:download-" + java.util.UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        var statements = new AtomicInteger();
        var admissions = new AtomicInteger();
        var counted = new org.springframework.jdbc.datasource.DelegatingDataSource(h2) {
            @Override public java.sql.Connection getConnection() throws java.sql.SQLException {
                var connection = super.getConnection();
                return (java.sql.Connection) java.lang.reflect.Proxy.newProxyInstance(
                        getClass().getClassLoader(), new Class<?>[] {java.sql.Connection.class},
                        (proxy, method, arguments) -> {
                            if (method.getName().equals("createStatement")) {
                                statements.incrementAndGet();
                            }
                            if (method.getName().equals("prepareStatement")) {
                                statements.incrementAndGet();
                                if (((String) arguments[0]).startsWith("INSERT INTO ma_read_lease")) {
                                    admissions.incrementAndGet();
                                }
                            }
                            try {
                                return method.invoke(connection, arguments);
                            } catch (java.lang.reflect.InvocationTargetException error) {
                                throw error.getCause();
                            }
                        });
            }
        };
        int size = 8 * 1024 * 1024;
        var source = new ManagedArtifactApiIntegrationTest();
        source.fixture = ToolPublicationStoreTest.largeApiFixture(size, counted, maxRead);
        source.configureApi();
        var artifact = source.fixture.results().listArtifacts("tenant-1", "session-1", null, null, null, 100)
                .artifacts().stream().filter(row -> row.streamId().equals("stdout")).findFirst().orElseThrow();
        statements.set(0);
        admissions.set(0);
        var response = source.mvc.perform(asReader(get(ROOT + "/artifacts/"
                + artifact.descriptor().path("id").asText() + "/content?revision="
                + artifact.descriptor().path("revision").asText())))
                .andExpect(status().isOk()).andExpect(header().string("Content-Length", Integer.toString(size)))
                .andReturn().getResponse();
        assertThat(statements.get()).isLessThanOrEqualTo(350 * 8);
        assertThat(admissions.get()).isEqualTo(1);
        assertThat(response.getContentAsByteArray()).isEqualTo("A".repeat(size).getBytes(StandardCharsets.UTF_8));
        assertThat(source.fixture.jdbc().queryForObject("SELECT COUNT(*) FROM ma_read_lease", Long.class)).isZero();
    }

    // 【補足】同時読み出し数の上限（1）とタイムアウト（80ms）の検証。
    // 1. 1 本目の読み出しを readRange 内で止めておく（entered で到達を確認）。
    // 2. その間の 2 本目は待たずに即座に 429 artifact_read_limit（Retry-After: 1）で拒否される。
    // 3. 1 本目はタイムアウトを過ぎてから再開するので 503 で終わる。
    // 4. その後の 3 本目は許可枠（permit）が解放されているので正常に 206 で読める（枠の解放漏れがない）。
    @Test
    void OverlappingReadsRefuseImmediatelyAndTimeoutReleasesPermit() throws Exception {
        var source = new ManagedArtifactApiIntegrationTest();
        source.setup();
        var fixture = source.fixture;
        var sessions = source.sessions;
        var stdout = source.stdout;
        fixture.properties().getArtifacts().setMaxConcurrentReads(1);
        fixture.properties().getArtifacts().setReadTimeout(Duration.ofMillis(80));
        var reader = spy(fixture.reader());
        CountDownLatch entered = new CountDownLatch(1), release = new CountDownLatch(1);
        doAnswer(
                        invocation -> {
                            entered.countDown();
                            if (!release.await(3, TimeUnit.SECONDS)) {
                                throw new IllegalStateException("release timeout");
                            }
                            return invocation.callRealMethod();
                        })
                .when(reader)
                .readRange(any(), anyLong(), anyInt(), any(com.alibaba.qwen.code.managedagent.contracts.artifact.ArtifactReadLease.class), any(Runnable.class));
        var mvc =
                mvc(
                        new ManagedArtifactService(
                                sessions,
                                fixture.results(),
                                reader,
                                fixture.policy(),
                                fixture.properties(),
                                new JdbcManagedWorkspaceRegistry(fixture.jdbc())));
        var route =
                ROOT
                        + "/artifacts/"
                        + stdout.path("id").asText()
                        + "/content?revision="
                        + stdout.path("revision").asText();
        var executor = Executors.newSingleThreadExecutor();
        var first =
                executor.submit(
                        () ->
                                mvc.perform(asReader(get(route)).header("Range", "bytes=0-2"))
                                        .andReturn());
        try {
            assertThat(entered.await(2, TimeUnit.SECONDS)).isTrue();
            mvc.perform(asReader(get(route)).header("Range", "bytes=0-2"))
                    .andExpect(status().isTooManyRequests())
                    .andExpect(jsonPath("$.error.code").value("artifact_read_limit"))
                    .andExpect(header().string("Retry-After", "1"));
            Thread.sleep(100);
            release.countDown();
            assertThat(first.get(3, TimeUnit.SECONDS).getResponse().getStatus()).isEqualTo(503);
            mvc.perform(asReader(get(route)).header("Range", "bytes=0-2"))
                    .andExpect(status().isPartialContent())
                    .andExpect(content().string("abc"));
        } finally {
            release.countDown();
            executor.shutdownNow();
        }
    }

    // 【補足】ポリシーは 3 回目の確認から拒否する。再検証期間 0（毎チャンク確認）では、受付・最初のガードの後の
    // 確認で拒否され、1 バイトも書き出す前に 403 になる（Content-Range ヘッダーも付かない）ことを確認する。
    @Test
    void ServiceRevocationStopsRealRangeBeforeBytesAreWritten() throws Exception {
        var source = new ManagedArtifactApiIntegrationTest();
        source.setup();
        var fixture = source.fixture;
        var sessions = source.sessions;
        var stdout = source.stdout;
        AtomicInteger calls = new AtomicInteger();
        ManagedArtifactPolicy policy =
                new ManagedArtifactPolicy() {
                    public String version() {
                        return fixture.policy().version();
                    }

                    public boolean publishOriginal(String t, String w, String s) {
                        return true;
                    }

                    public boolean publishPreview(String t, String w, String s) {
                        return true;
                    }

                    public boolean readOriginal(String t, String a, String w, String s) {
                        return calls.incrementAndGet() < 3;
                    }
                };
        // A zero revalidation window re-verifies access on every chunk.
        // 再検証期間が 0 の場合はチャンクごとにアクセス権を確認する。
        fixture.properties().getArtifacts()
                .setReadRevalidationInterval(java.time.Duration.ZERO);
        var mvc =
                mvc(
                        new ManagedArtifactService(
                                sessions,
                                fixture.results(),
                                fixture.reader(),
                                policy,
                                fixture.properties(),
                                new JdbcManagedWorkspaceRegistry(fixture.jdbc())));
        var route =
                ROOT
                        + "/artifacts/"
                        + stdout.path("id").asText()
                        + "/content?revision="
                        + stdout.path("revision").asText();
        var response =
                mvc.perform(asReader(get(route)).header("Range", "bytes=0-2"))
                        .andExpect(status().isForbidden())
                        .andExpect(jsonPath("$.error.code").value("artifact_content_forbidden"))
                        .andReturn()
                        .getResponse();
        assertThat(response.getHeader("Content-Range")).isNull();
    }

    // 【補足】上のテストと同じポリシーでも、既定の再検証期間（5 秒）では Range 読み出しは完了する（206 "abc"）。
    // ポリシーの確認回数がちょうど 2 回であることで、期間がそれ以降の確認を省いたことを確かめている。
    @Test
    void revocationInsideTheShippedWindowStillShipsARange() throws Exception {
        var source = new ManagedArtifactApiIntegrationTest();
        source.setup();
        var fixture = source.fixture;
        var sessions = source.sessions;
        var stdout = source.stdout;
        AtomicInteger calls = new AtomicInteger();
        var policy = readingPolicy(fixture, () -> calls.incrementAndGet() < 3);
        // The shipped 5s default is left in place: a Range read is a single
        // write inside the armed window, so a revocation landing after
        // admission does not stop the body — the accepted in-window
        // exposure, pinned so the default's behavior is asserted somewhere.
        // 出荷時の既定値 5 秒はそのまま使う。Range 読み出しは、有効化された再検証期間内の 1 回の書き込みで
        // 終わるので、受付後に権限が取り消されても本文の送出は止まらない。これは許容済みの「期間内の露出」であり、
        // 既定値の挙動をどこかで必ず検証するためにこのテストで固定している。
        var mvc =
                mvc(
                        new ManagedArtifactService(
                                sessions,
                                fixture.results(),
                                fixture.reader(),
                                policy,
                                fixture.properties(),
                                new JdbcManagedWorkspaceRegistry(fixture.jdbc())));
        var route =
                ROOT
                        + "/artifacts/"
                        + stdout.path("id").asText()
                        + "/content?revision="
                        + stdout.path("revision").asText();
        mvc.perform(asReader(get(route)).header("Range", "bytes=0-2"))
                .andExpect(status().isPartialContent())
                .andExpect(content().string("abc"));
        // Admission plus the first guard; the window covered the rest.
        // 確認は受付時と最初のガードで行う。その後は再検証期間内である。
        assertThat(calls.get()).isEqualTo(2);
    }

    // 【補足】再検証期間 0 で、1 バイトずつ読むリーダーと「書き込み直後に状態を切り替える」レスポンスを使い、
    // 最初の 1 バイトを書いた直後に権限取り消し（またはセッション削除）が起きた状況を作る。
    // 次のチャンクの確認で検知され、'a' だけ送った時点で IOException("Artifact stream interrupted") で中断されることを確認する。
    // 既にレスポンスはコミット済み（ヘッダー送信済み）なのでエラー応答には切り替えられず、ストリームを切るしかない。
    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(booleans = {false, true})
    void midstreamRevocationOrDeletionStopsAfterTheFirstByte(boolean deleteSession)
            throws Exception {
        var source = new ManagedArtifactApiIntegrationTest();
        source.setup();
        var fixture = source.fixture;
        var sessions = source.sessions;
        var stdout = source.stdout;
        var permission = new java.util.concurrent.atomic.AtomicBoolean(true);
        var policy = readingPolicy(fixture, permission::get);
        var reader = oneBytePerReadReader(fixture, 0);
        var response = flippingResponse(() -> {
            if (deleteSession) {
                fixture.jdbc()
                        .update(
                                "UPDATE ma_session SET status ="
                                    + " 'DELETING'");
            } else {
                permission.set(false);
            }
        });
        // A zero revalidation window re-verifies access on every chunk.
        // 再検証期間が 0 の場合はチャンクごとにアクセス権を確認する。
        fixture.properties().getArtifacts()
                .setReadRevalidationInterval(java.time.Duration.ZERO);
        var service =
                new ManagedArtifactService(
                        sessions, fixture.results(), reader, policy, fixture.properties(),
                        new JdbcManagedWorkspaceRegistry(fixture.jdbc()));
        Throwable failure =
                org.assertj.core.api.Assertions.catchThrowable(
                        () ->
                                service.content(
                                        new TenantContext("tenant-1", "reader"),
                                        "session-1",
                                        stdout.path("id").asText(),
                                        stdout.path("revision").asText(),
                                        null,
                                        null,
                                        null,
                                        response));
        assertThat(response.getContentAsByteArray()).isEqualTo(new byte[] {'a'});
        assertThat(response.isCommitted()).isTrue();
        assertThat(failure)
                .isInstanceOf(java.io.IOException.class)
                .hasMessage("Artifact stream interrupted");
        // The flipping stub really fired its state change.
        // 状態を切り替えるスタブが実際に変更を発火したことを確認する。
        if (deleteSession) {
            assertThat(fixture.jdbc().queryForObject(
                    "SELECT status FROM ma_session"
                            + " WHERE session_id = 'session-1'",
                    String.class)).isEqualTo("DELETING");
        } else {
            assertThat(permission).isFalse();
        }
    }

    // 【補足】再検証期間 60 秒では、ストリーム途中でセッションが削除中（DELETING）になっても、
    // 期間内なので最後まで送出される（"abc"、例外なし）ことを確認する。削除の反映が期間分遅れるという設計上の仕様の固定。
    @org.junit.jupiter.api.Test
    void midstreamDeletionIsDeferredToTheRevalidationWindow()
            throws Exception {
        var source = new ManagedArtifactApiIntegrationTest();
        source.setup();
        var fixture = source.fixture;
        var sessions = source.sessions;
        var stdout = source.stdout;
        var policy = readingPolicy(fixture, () -> true);
        var reader = oneBytePerReadReader(fixture, 0);
        var response = flippingResponse(() -> fixture.jdbc()
                .update("UPDATE ma_session SET status ="
                        + " 'DELETING'"));
        // A 60s window: the DELETING lifecycle gate is evaluated by the
        // throttled access check, so a stage-1 deletion lands only when the
        // window lapses - here, after the stream has completed.
        // 期間が 60 秒の場合、DELETING のライフサイクル判定は頻度を制限したアクセス検査で行われる。
        // 第 1 段階の削除を検出するのは期間満了時で、このケースではストリームの完了後になる。
        fixture.properties().getArtifacts()
                .setReadRevalidationInterval(java.time.Duration.ofSeconds(60));
        var service =
                new ManagedArtifactService(
                        sessions, fixture.results(), reader, policy, fixture.properties(),
                        new JdbcManagedWorkspaceRegistry(fixture.jdbc()));
        Throwable failure =
                org.assertj.core.api.Assertions.catchThrowable(
                        () ->
                                service.content(
                                        new TenantContext("tenant-1", "reader"),
                                        "session-1",
                                        stdout.path("id").asText(),
                                        stdout.path("revision").asText(),
                                        null,
                                        null,
                                        null,
                                        response));
        assertThat(response.getContentAsByteArray())
                .isEqualTo(new byte[] {'a', 'b', 'c'});
        assertThat(failure).isNull();
        // The deferral is real: the stage-1 transition really happened
        // mid-stream, and the window is what let the stream complete.
        // 延期が起きたことを確認する。第 1 段階への遷移は実際にストリームの途中で起きており、再検証期間
        // があるためストリームが完了した。
        assertThat(fixture.jdbc().queryForObject(
                "SELECT status FROM ma_session"
                        + " WHERE session_id = 'session-1'",
                String.class)).isEqualTo("DELETING");
    }

    // 【補足】権限取り消しの場合も同様に、60 秒の期間内ならストリームは完了し、ポリシー確認は 2 回だけで済むことを確認する。
    @org.junit.jupiter.api.Test
    void midstreamRevocationIsToleratedWithinTheRevalidationWindow()
            throws Exception {
        var source = new ManagedArtifactApiIntegrationTest();
        source.setup();
        var fixture = source.fixture;
        var sessions = source.sessions;
        var stdout = source.stdout;
        var calls = new AtomicInteger();
        // Revoked once the window has armed; a third call would fail, and
        // the window must not make it.
        // 再検証期間の開始後に権限を取り消す。3 回目に呼べば失敗するが、期間中はその呼び出しを行っては
        // ならない。
        var policy = readingPolicy(fixture, () -> calls.incrementAndGet() <= 2);
        var reader = oneBytePerReadReader(fixture, 0);
        var response = new org.springframework.mock.web.MockHttpServletResponse();
        fixture.properties().getArtifacts()
                .setReadRevalidationInterval(java.time.Duration.ofSeconds(60));
        var service =
                new ManagedArtifactService(
                        sessions, fixture.results(), reader, policy, fixture.properties(),
                        new JdbcManagedWorkspaceRegistry(fixture.jdbc()));
        service.content(
                new TenantContext("tenant-1", "reader"),
                "session-1",
                stdout.path("id").asText(),
                stdout.path("revision").asText(),
                null,
                null,
                null,
                response);
        // The whole content arrives although any access check after the
        // first chunk's revalidation would be denied: the window defers it,
        // so the stream is not re-verified per chunk.
        // 最初のチャンクの再検証後にアクセスを確認すれば拒否される状態でも、コンテンツ全体が届く。
        // 期間中は検査を延期し、チャンクごとの再確認をしないためである。
        assertThat(response.getContentAsByteArray())
                .isEqualTo("abc".getBytes(StandardCharsets.UTF_8));
        // Admission plus the first chunk's revalidation; the window covers
        // the remaining chunk reads.
        // 受付と最初のチャンクでの再検証の後、残りのチャンクの読み取りは再検証期間内に収まる。
        assertThat(calls.get()).isEqualTo(2);
    }

    // 【補足】期間が切れた後の再確認で取り消しを検知し、途中で中断されることを、実時間（1 秒/読み取り）で確認する。
    @org.junit.jupiter.api.Test
    void midstreamRevocationInterruptsTheStreamOnceTheWindowExpires()
            throws Exception {
        var source = new ManagedArtifactApiIntegrationTest();
        source.setup();
        var fixture = source.fixture;
        var sessions = source.sessions;
        var stdout = source.stdout;
        var permission = new java.util.concurrent.atomic.AtomicBoolean(true);
        var policy = readingPolicy(fixture, permission::get);
        var reader = oneBytePerReadReader(fixture, 1000);
        var response = flippingResponse(() -> permission.set(false));
        // A 3s window armed at open: reads take ~1s each, so the two
        // in-window chunks ship (guards at ~1s and ~2s pass) and the third
        // read ends past the window (>= 3s >= the deadline), where the
        // recheck observes the revocation. The 1000ms margins absorb
        // scheduler stalls; the deny side cannot undershoot because sleeps
        // never finish early.
        // 再検証期間 3 秒をストリーム開始時に設定する。1 回の読み取りに約 1 秒かかるので、期間内の 2 チャンクは
        // 送出され（約 1 秒・約 2 秒時点のガードは通過）、3 回目の読み取りは期間を過ぎて終わる（3 秒以上＝期限以上）。
        // そこでの再確認が権限取り消しを検知する。1000ms の余裕はスケジューラーの遅延を吸収するためで、
        // sleep が早く終わることはないので「拒否されるはずが通る」側に外れることはない。
        fixture.properties().getArtifacts()
                .setReadRevalidationInterval(java.time.Duration.ofMillis(3000));
        var service =
                new ManagedArtifactService(
                        sessions, fixture.results(), reader, policy, fixture.properties(),
                        new JdbcManagedWorkspaceRegistry(fixture.jdbc()));
        Throwable failure =
                org.assertj.core.api.Assertions.catchThrowable(
                        () ->
                                service.content(
                                        new TenantContext("tenant-1", "reader"),
                                        "session-1",
                                        stdout.path("id").asText(),
                                        stdout.path("revision").asText(),
                                        null,
                                        null,
                                        null,
                                        response));
        // Both in-window chunks ship; the stream never completes because
        // the recheck at the window's end denies. Per-chunk
        // re-verification (no window) would ship only the first.
        // 期間内の 2 チャンクが届くが、期間終了時の再検証で拒否されるためストリームは完了しない。
        // 期間を設けずチャンクごとに確認する場合、送られるのは最初のチャンクだけである。
        byte[] delivered = response.getContentAsByteArray();
        assertThat(delivered).isEqualTo(new byte[] {'a', 'b'});
        assertThat(response.isCommitted()).isTrue();
        assertThat(failure)
                .isInstanceOf(java.io.IOException.class)
                .hasMessage("Artifact stream interrupted");
    }

    // 【補足】HTTP 境界での入力拒否:
    // 1. 一覧の next_cursor（Base64URL の JSON）を復号し、tenant / session を別の値に書き換えて送ると invalid_cursor。
    //    カーソルにスコープを埋め込み、他テナント・他セッションへの流用を防いでいることの確認。
    // 2. 2MiB の成果物に対して 1MiB を超える範囲（bytes=0-1048576 は 1048577 バイト）を要求すると range_too_large。
    @Test
    void ForeignScopeCursorAndTrueTwoMiBCaptureRefuseAtHttpBoundary() throws Exception {
        var source = new ManagedArtifactApiIntegrationTest();
        source.setup();
        var mvc = source.mvc;
        var list =
                mvc.perform(asReader(get(ROOT + "/artifacts?limit=1")))
                        .andExpect(status().isOk())
                        .andReturn()
                        .getResponse()
                        .getContentAsString();
        var cursor =
                JSON.readTree(
                        Base64.getUrlDecoder()
                                .decode(JSON.readTree(list).path("next_cursor").asText()));
        for (String scope : new String[] {"tenant", "session"}) {
            var changed =
                    ((com.fasterxml.jackson.databind.node.ObjectNode) cursor)
                            .deepCopy()
                            .put(scope, "foreign");
            var encoded =
                    Base64.getUrlEncoder()
                            .withoutPadding()
                            .encodeToString(changed.toString().getBytes(StandardCharsets.UTF_8));
            mvc.perform(asReader(get(ROOT + "/artifacts?cursor=" + encoded)))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.error.code").value("invalid_cursor"));
        }
        var large = ToolPublicationStoreTest.largeApiFixture(2 * 1024 * 1024);
        var fresh = new ManagedArtifactApiIntegrationTest();
        fresh.fixture = large;
        fresh.configureApi();
        var largeMvc = fresh.mvc;
        var stdout =
                large
                        .results()
                        .listArtifacts("tenant-1", "session-1", null, null, null, 100)
                        .artifacts()
                        .stream()
                        .filter(x -> x.streamId().equals("stdout"))
                        .findFirst()
                        .orElseThrow()
                        .descriptor();
        String route =
                ROOT
                        + "/artifacts/"
                        + stdout.path("id").asText()
                        + "/content?revision="
                        + stdout.path("revision").asText();
        largeMvc.perform(asReader(get(route)).header("Range", "bytes=0-1048576"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("range_too_large"));
    }

    // 【補足】
    // 1. 一覧取得（page）では、ポリシー判定と公開データの参照（referencedPublications）がリクエストごとに 1 回ずつ
    //    まとめて（batch で）行われ、前回の結果をキャッシュしない（権限を外すと次のリクエストで即座に canReadContent=false）。
    // 2. readRange に渡すガード（Runnable）が例外を投げた場合、ストリームを開く（openReferencedStream）前に止まり、
    //    I/O が一切発生しないこと（R1_31 は【推測】設計書の要件番号）。
    // Mockito の spiedInstance + defaultAnswer で、実物の振る舞いを保ったまま呼び出し回数だけを数えている。
    @Test
    void BatchPolicyAndAvailabilityStayFreshPerRequestAndR1_31GuardPrecedesIo() throws Exception {
        var source = new ManagedArtifactApiIntegrationTest();
        source.setup();
        var fixture = source.fixture;
        var sessions = source.sessions;
        AtomicInteger lookups = new AtomicInteger(), opens = new AtomicInteger();
        var data =
                org.mockito.Mockito.mock(
                        com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore.class,
                        org.mockito.Mockito.withSettings()
                                .spiedInstance(fixture.publications())
                                .defaultAnswer(
                                        invocation -> {
                                            if (invocation
                                                    .getMethod()
                                                    .getName()
                                                    .equals("referencedPublications")) {
                                                lookups.incrementAndGet();
                                            }
                                            if (invocation
                                                    .getMethod()
                                                    .getName()
                                                    .equals("openReferencedStream")) {
                                                opens.incrementAndGet();
                                            }
                                            return invocation.callRealMethod();
                                        }));
        var beans = new org.springframework.beans.factory.support.StaticListableBeanFactory();
        beans.addBean("publication", data);
        var reader =
                new ToolPublicationArtifactReader(
                        beans.getBeanProvider(
                                com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore
                                        .class));
        AtomicInteger decisions = new AtomicInteger();
        var allowed = new java.util.concurrent.atomic.AtomicBoolean(true);
        ManagedArtifactPolicy policy =
                new ManagedArtifactPolicy() {
                    public String version() {
                        return fixture.policy().version();
                    }

                    public boolean publishOriginal(String t, String w, String s) {
                        return true;
                    }

                    public boolean publishPreview(String t, String w, String s) {
                        return true;
                    }

                    public boolean readOriginal(String t, String a, String w, String s) {
                        decisions.incrementAndGet();
                        return allowed.get();
                    }
                };
        var service =
                new ManagedArtifactService(
                        sessions, fixture.results(), reader, policy, fixture.properties(),
                        new JdbcManagedWorkspaceRegistry(fixture.jdbc()));
        var first = service.page(new TenantContext("tenant-1", "reader"), "session-1", null, 100);
        assertThat(first.data()).hasSize(2);
        assertThat(decisions.get()).isEqualTo(1);
        assertThat(lookups.get()).isEqualTo(1);
        allowed.set(false);
        var second = service.page(new TenantContext("tenant-1", "reader"), "session-1", null, 100);
        assertThat(second.data())
                .allSatisfy(value -> assertThat(value.access().canReadContent()).isFalse());
        assertThat(decisions.get()).isEqualTo(2);
        assertThat(lookups.get()).isEqualTo(2);
        var artifact =
                fixture.results()
                        .listArtifacts("tenant-1", "session-1", null, null, null, 100)
                        .artifacts()
                        .getFirst();
        var refusal =
                org.assertj.core.api.Assertions.catchThrowable(
                        () ->
                                reader.readRange(
                                        artifact,
                                        0,
                                        0,
                                        () -> {
                                            throw new IllegalStateException("revoked before I/O");
                                        }));
        assertThat(refusal).hasMessage("revoked before I/O");
        assertThat(opens.get()).isEqualTo(0);
    }

    // 【補足】監査ログの検証。Logback の ListAppender をロガーに一時的に付けてログをメモリに集め、
    // 「中身の読み出しを拒否された（metadata-reader）」と「空の stderr を正常に読み終えた」が、どちらも bytes=0 だが
    // outcome=denied / outcome=completed と区別して記録されることを確認する。finally でアペンダーを外し、他テストへ影響させない。
    @Test
    void auditsDeniedAndCompletedEmptyReadsWithDifferentOutcomes() throws Exception {
        var source = new ManagedArtifactApiIntegrationTest();
        source.setup();
        var logger =
                (ch.qos.logback.classic.Logger)
                        org.slf4j.LoggerFactory.getLogger(ManagedArtifactService.class);
        var appender =
                new ch.qos.logback.core.read.ListAppender<
                        ch.qos.logback.classic.spi.ILoggingEvent>();
        appender.start();
        logger.addAppender(appender);
        try {
            String content = ROOT + "/artifacts/" + source.stdout.path("id").asText() + "/content";
            source.mvc
                    .perform(
                            get(content)
                                    .param("revision", source.stdout.path("revision").asText())
                                    .header(TenantContextFilter.HEADER, "tenant-1")
                                    .principal(actor("metadata-reader")))
                    .andExpect(status().isForbidden());
            source.mvc
                    .perform(
                            asReader(
                                    get(ROOT
                                                    + "/artifacts/"
                                                    + source.stderr.path("id").asText()
                                                    + "/content")
                                            .param(
                                                    "revision",
                                                    source.stderr.path("revision").asText())))
                    .andExpect(status().isOk());
            assertThat(
                            appender.list.stream()
                                    .map(
                                            ch.qos.logback.classic.spi.ILoggingEvent
                                                    ::getFormattedMessage)
                                    .filter(message -> message.startsWith("artifact_read "))
                                    .toList())
                    .hasSize(2)
                    .anySatisfy(message -> assertThat(message).contains("outcome=denied bytes=0"))
                    .anySatisfy(
                            message -> assertThat(message).contains("outcome=completed bytes=0"));
        } finally {
            logger.detachAppender(appender);
            appender.stop();
        }
    }

    // 【補足】ヘルパー: 公開は常に許可し、中身の読み出し可否だけを allowed（呼ぶたびに評価される関数）で決めるポリシーを作る。
    private static ManagedArtifactPolicy readingPolicy(
            ToolPublicationStoreTest.ApiFixture fixture,
            java.util.function.BooleanSupplier allowed) {
        return new ManagedArtifactPolicy() {
            public String version() {
                return fixture.policy().version();
            }

            public boolean publishOriginal(String t, String w, String s) {
                return true;
            }

            public boolean publishPreview(String t, String w, String s) {
                return true;
            }

            public boolean readOriginal(String t, String a, String w, String s) {
                return allowed.getAsBoolean();
            }
        };
    }

    // 【補足】ヘルパー: 開いたストリームを FilterInputStream で包み、1 回の read で最大 1 バイトしか返さない（任意で遅延も入れる）リーダー。
    // "abc" を 3 チャンクに分けて読ませ、チャンク間で権限確認が行われる状況を作るため。
    private static ToolPublicationArtifactReader oneBytePerReadReader(
            ToolPublicationStoreTest.ApiFixture fixture, long perReadDelayMillis) {
        var reader = spy(fixture.reader());
        doAnswer(
                        invocation -> {
                            var input = (java.io.InputStream) invocation.callRealMethod();
                            return new java.io.FilterInputStream(input) {
                                public int read(byte[] bytes, int offset, int length)
                                        throws java.io.IOException {
                                    if (perReadDelayMillis > 0) {
                                        try {
                                            Thread.sleep(perReadDelayMillis);
                                        } catch (InterruptedException error) {
                                            Thread.currentThread().interrupt();
                                        }
                                    }
                                    return super.read(bytes, offset, Math.min(1, length));
                                }
                            };
                        })
                .when(reader)
                .open(any(), any(), any(Runnable.class));
        return reader;
    }

    // 【補足】ヘルパー: 出力ストリームへの write が行われた「直後」に onWrite を実行するレスポンス（spy）。
    // 「最初のバイトを送った後に権限が取り消された」というタイミングを決定的に再現するため。
    private static org.springframework.mock.web.MockHttpServletResponse flippingResponse(
            Runnable onWrite) throws java.io.IOException {
        var response = spy(new org.springframework.mock.web.MockHttpServletResponse());
        var output = spy(response.getOutputStream());
        org.mockito.Mockito.doReturn(output).when(response).getOutputStream();
        doAnswer(
                        invocation -> {
                            invocation.callRealMethod();
                            onWrite.run();
                            return null;
                        })
                .when(output)
                .write(any(byte[].class), anyInt(), anyInt());
        return response;
    }

    // 【補足】ヘルパー: 指定のサービスで ManagedArtifactController だけを組み立てた MockMvc を作る。
    private static MockMvc mvc(ManagedArtifactService service) {
        return MockMvcBuilders.standaloneSetup(new ManagedArtifactController(service))
                .setCustomArgumentResolvers(new TenantContextArgumentResolver())
                .setControllerAdvice(new ApiExceptionHandler())
                .addFilters(new RequestIdFilter(), new TenantContextFilter(JSON))
                .build();
    }

    private static MockHttpServletRequestBuilder asReader(MockHttpServletRequestBuilder request) {
        return request.header(TenantContextFilter.HEADER, "tenant-1").principal(actor("reader"));
    }

    private static AuthenticatedTenantActor actor(String name) {
        return new AuthenticatedTenantActor() {
            public String tenantId() {
                return "tenant-1";
            }

            public String actorId() {
                return name;
            }

            public String getName() {
                return name;
            }
        };
    }
}
