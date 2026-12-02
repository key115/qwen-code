package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels.QueuedRequest;
import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels.Registration;
import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels.Status;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.ClientFilesRelayStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;

import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class ClientFilesRelayServiceTest {
    private static final String CONNECTION = "conn-service";
    private static final String ACTOR = "operator";
    private JdbcTemplate jdbc;
    private ClientFilesRelayStore store;
    private org.springframework.transaction.support.TransactionTemplate transactions;
    private ManagedAgentProperties properties;
    private ManagedAgentService agentService;
    private ManagedWorkspaceRegistry workspaces;
    private HarnessConnector harness;
    private ClientFilesRelayService service;
    private String tenant;
    private final String session = "session";

    @BeforeEach
    void setup() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:client-files-service-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1;LOCK_TIMEOUT=10000");
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        store = new ClientFilesRelayStore(jdbc);
        transactions = new org.springframework.transaction.support.TransactionTemplate(
                new org.springframework.jdbc.datasource.DataSourceTransactionManager(source));
        properties = new ManagedAgentProperties();
        properties.getClientFiles().setEnabled(true);
        // The production default window: a short global TTL made any stall past
        // it between mcp() and the drain expire the row and flake the suite under
        // load. Only the expiry test needs a short TTL, and sets it itself.
        // 本番既定の時間枠。以前は全テストで短い TTL を使っていたため、負荷が高いと mcp() とドレインの間
        // に TTL を超えて行が失効し、テストが不安定になった。短い TTL が必要なのは失効のテストだけ
        // なので、そこで個別に設定する。
        properties.getClientFiles().setRequestTtl(Duration.ofSeconds(25));
        properties.getClientFiles().setRelayUrl("http://127.0.0.1:4170");
        agentService = mock(ManagedAgentService.class);
        workspaces = mock(ManagedWorkspaceRegistry.class);
        harness = mock(HarnessConnector.class);
        when(agentService.requireReadableSession(anyString(), anyString(), anyString()))
                .thenAnswer(invocation -> session(invocation.getArgument(0), invocation.getArgument(2)));
        when(workspaces.accessOf(anyString(), anyString(), anyString())).thenReturn(WorkspaceAccess.OPERATOR);
        when(harness.clientFilesOperation(anyString(), anyString(), any()))
                .thenReturn(Map.of("registered", true, "toolCount", 1));
        service = new ClientFilesRelayService(store, agentService, workspaces, properties, harness, new ObjectMapper());
        tenant = UUID.randomUUID().toString();
    }

    @org.junit.jupiter.api.AfterEach
    void tearDown() {
        // The constructor starts the waiter poller; stop it so each test does
        // not leak a scheduled executor thread.
        // コンストラクターは待機要求をポーリングする処理を開始する。テストごとにスケジュール済み
        // executor のスレッドが残らないよう停止する。
        service.shutdown();
    }

    @Test
    void registerIssuesOneTimeCredentialAndPersistsOnlyItsDigest() {
        Registration registration = service.register(tenant, ACTOR, session, CONNECTION);
        assertThat(registration.serverId()).isEqualTo("local-files");
        assertThat(registration.generation()).isEqualTo(1L);
        assertThat(registration.token()).isNotBlank();
        assertThat(registration.toolCount()).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT token_hash FROM ma_client_files_binding", String.class))
                .isEqualTo(DigestUtils.sha256Hex(registration.token()));
        assertThat(service.status(tenant, ACTOR, session, CONNECTION).state()).isEqualTo("active");
        // The one-time credential must not leak through the record's toString
        // into any log or error that prints the registration.
        // 登録情報を出力するログやエラーに、レコードの toString を通じて一度限りの認証情報が漏れてはなら
        // ない。
        assertThat(registration.toString()).doesNotContain(registration.token());
    }

    @Test
    void registerRefusedWhileDisabled() {
        properties.getClientFiles().setEnabled(false);
        assertThatThrownBy(() -> service.register(tenant, ACTOR, session, CONNECTION))
                .hasFieldOrPropertyWithValue("code", "client_files_disabled");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_client_files_binding", Integer.class)).isZero();
    }

    @Test
    void registerRefusedBelowExecutionAuthority() {
        when(workspaces.accessOf(anyString(), anyString(), anyString())).thenReturn(WorkspaceAccess.READER);
        assertThatThrownBy(() -> service.register(tenant, ACTOR, session, CONNECTION))
                .hasFieldOrPropertyWithValue("code", "client_files_execution_forbidden");
    }

    @Test
    void registerRefusedWithoutRelayUrl() {
        properties.getClientFiles().setRelayUrl("");
        assertThatThrownBy(() -> service.register(tenant, ACTOR, session, CONNECTION))
                .hasFieldOrPropertyWithValue("code", "client_files_relay_unconfigured");
    }

    @Test
    @SuppressWarnings("unchecked")
    void registerDispatchesTheRelayEndpointAndTokenToTheHarness() throws Exception {
        Registration registration = service.register(tenant, ACTOR, session, CONNECTION);
        // The CLI harness route test posts this same fixture, so a field
        // rename on either side of the dispatch turns one suite red.
        // CLI の Harness 経路のテストも同じフィクスチャを POST するため、ディスパッチのどちら側で
        // フィールド名が変わっても片方のテストが失敗する。
        Map<String, Object> expected = new ObjectMapper().readValue(
                getClass().getResourceAsStream("/clientfiles/dispatch-register.json"), Map.class);
        expected.put("generation", ((Number) expected.get("generation")).longValue());
        expected.put("token", registration.token());
        verify(harness).clientFilesOperation(eq(tenant), eq(session), eq(expected));
    }

    @Test
    void registerFailsWhenTheHarnessCannotBeReached() {
        when(harness.clientFilesOperation(anyString(), anyString(), any()))
                .thenThrow(new UnsupportedOperationException("unavailable"));
        assertThatThrownBy(() -> service.register(tenant, ACTOR, session, CONNECTION))
                .hasFieldOrPropertyWithValue("code", "client_files_relay_unavailable");
    }

    @Test
    void refusedReRegisterRestoresThePreviousBinding() throws Exception {
        Registration first = service.register(tenant, ACTOR, session, CONNECTION);
        when(harness.clientFilesOperation(anyString(), anyString(), any()))
                .thenThrow(new UnsupportedOperationException("hosted_turn_active"));
        assertThatThrownBy(() -> service.register(tenant, ACTOR, session, CONNECTION))
                .hasFieldOrPropertyWithValue("code", "client_files_relay_unavailable");
        // The previous credential is active again at the generation the previous
        // client's downlink was opened with, so a stream at that generation keeps
        // draining rows mcp() enqueues afterwards (instead of being refused 409).
        // 以前のクライアントが下りストリームを開いた世代で、以前の認証情報が再び有効になる。
        // 同じ世代のストリームは 409 で拒否されず、その後 mcp() がキューに入れた行を引き続き取り出せる。
        long restoredGeneration = first.generation();
        assertThat(service.status(tenant, ACTOR, session, CONNECTION).generation())
                .isEqualTo(restoredGeneration);
        assertThat(service.status(tenant, ACTOR, session, CONNECTION).state()).isEqualTo("active");
        service.mcp(tenant, session, first.token(), request("1"));
        assertThat(awaitQueue(restoredGeneration, 1).get(0).requestId()).isEqualTo("1");
    }

    @Test
    void refusedReRegisterKeepsTheInFlightCallsAnswerable() throws Exception {
        Registration first = service.register(tenant, ACTOR, session, CONNECTION);
        CompletableFuture<String> call =
                service.mcp(tenant, session, first.token(), request("1"));
        awaitQueue(first.generation(), 1);
        when(harness.clientFilesOperation(anyString(), anyString(), any()))
                .thenThrow(new UnsupportedOperationException("hosted_turn_active"));
        assertThatThrownBy(() -> service.register(tenant, ACTOR, session, CONNECTION))
                .hasFieldOrPropertyWithValue("code", "client_files_relay_unavailable");
        // The registration that keeps serving must not have its in-flight queue
        // failed by the refused attempt: the row stays queued and the browser's
        // answer still settles the Runtime call.
        // 提供を続けている登録の処理中キューを、拒否された試行によって失敗させてはならない。
        // 行はキューに残り、ブラウザーの応答で Runtime の呼び出しを確定できる。
        assertThat(jdbc.queryForObject("SELECT state FROM ma_client_files_request WHERE request_id='1'",
                String.class)).isEqualTo("queued");
        service.respond(tenant, ACTOR, session, first.generation(), CONNECTION, "1",
                "{\"jsonrpc\":\"2.0\",\"id\":\"1\",\"result\":{\"ok\":true}}", null);
        assertThat(call.get(5, TimeUnit.SECONDS)).contains("\"ok\":true");
    }

    @Test
    void streamClosedTearsDownTheBindingAndQueue() throws Exception {
        Registration registration = service.register(tenant, ACTOR, session, CONNECTION);
        mcpInBackground(registration.token(), request("1"));
        awaitQueue(registration.generation(), 1);
        service.streamClosed(tenant, ACTOR, session, registration.generation());
        assertThat(jdbc.queryForObject("SELECT state FROM ma_client_files_binding", String.class))
                .isEqualTo("closed");
        assertThat(jdbc.queryForObject("SELECT state FROM ma_client_files_request WHERE request_id='1'",
                String.class)).isEqualTo("failed");
        assertThat(jdbc.queryForObject("SELECT error_code FROM ma_client_files_request WHERE request_id='1'",
                String.class)).isEqualTo("client_files_offline");
        verify(harness).clientFilesOperation(eq(tenant), eq(session),
                eq(Map.of("action", "unregister", "generation", registration.generation())));
    }

    @Test
    void streamClosedIsGenerationFencedAndIdempotent() throws Exception {
        Registration registration = service.register(tenant, ACTOR, session, CONNECTION);
        // A stale stream callback for an older generation must not close the
        // current binding.
        // 古い世代のストリームから届いたコールバックで、現行のバインディングを閉じてはならない。
        service.streamClosed(tenant, ACTOR, session, registration.generation() + 1);
        assertThat(service.status(tenant, ACTOR, session, CONNECTION).state()).isEqualTo("active");
        service.streamClosed(tenant, ACTOR, session, registration.generation());
        assertThat(service.status(tenant, ACTOR, session, CONNECTION).state()).isEqualTo("closed");
        // A second callback for the now-closed binding is a no-op.
        // すでに閉じたバインディングに対する2回目のコールバックでは何も起きない。
        service.streamClosed(tenant, ACTOR, session, registration.generation());
        assertThat(service.status(tenant, ACTOR, session, CONNECTION).state()).isEqualTo("closed");
    }

    @Test
    void reRegisterAdvancesGenerationAndFailsTheOldQueue() throws Exception {
        Registration first = service.register(tenant, ACTOR, session, CONNECTION);
        mcpInBackground(first.token(), request("1"));
        awaitQueue(first.generation(), 1);
        Registration second = service.register(tenant, ACTOR, session, CONNECTION);
        assertThat(second.generation()).isEqualTo(2L);
        assertThat(jdbc.queryForObject("SELECT state FROM ma_client_files_request WHERE request_id='1'",
                String.class)).isEqualTo("failed");
        assertThat(jdbc.queryForObject("SELECT error_code FROM ma_client_files_request WHERE request_id='1'",
                String.class)).isEqualTo("client_files_offline");
    }

    @Test
    void mcpRefusesWrongOrMissingCredential() {
        service.register(tenant, ACTOR, session, CONNECTION);
        assertThatThrownBy(() -> service.mcp(tenant, session, "wrong", request("1")))
                .hasFieldOrPropertyWithValue("code", "client_files_credential_invalid");
        assertThatThrownBy(() -> service.mcp(tenant, session, null, request("1")))
                .hasFieldOrPropertyWithValue("code", "client_files_credential_invalid");
    }

    @Test
    void mcpRoundTripsThroughTheBrowserQueue() throws Exception {
        Registration registration = service.register(tenant, ACTOR, session, CONNECTION);
        CompletableFuture<String> call =
                service.mcp(tenant, session, registration.token(), request("7"));
        List<QueuedRequest> drained = awaitQueue(registration.generation(), 1);
        assertThat(drained.get(0).requestId()).isEqualTo("7");
        service.respond(tenant, ACTOR, session, registration.generation(), CONNECTION, "7",
                "{\"jsonrpc\":\"2.0\",\"id\":\"7\",\"result\":{\"tools\":[]}}", null);
        assertThat(call.get(5, TimeUnit.SECONDS)).contains("\"tools\":[]");
    }

    @Test
    void mcpExpiresToTheStructuredOfflineError() throws Exception {
        // This is the one test that needs a short TTL so the request expires
        // within the assertion window; the rest of the suite runs on the
        // production 25 s window set in setup.
        // 検証を待つ間に要求を失効させるため、短い TTL が必要なのはこのテストだけである。
        // ほかのテストはセットアップで指定する本番の25秒を使う。
        properties.getClientFiles().setRequestTtl(Duration.ofMillis(300));
        Registration registration = service.register(tenant, ACTOR, session, CONNECTION);
        String answer = service.mcp(tenant, session, registration.token(), request("9"))
                .get(5, TimeUnit.SECONDS);
        assertThat(answer).contains("client_files_offline").contains("\"id\":\"9\"");
    }

    @Test
    void mcpRetryOfAnAnsweredIdReplaysTheAnswer() throws Exception {
        Registration registration = service.register(tenant, ACTOR, session, CONNECTION);
        CompletableFuture<String> call =
                service.mcp(tenant, session, registration.token(), request("3"));
        awaitQueue(registration.generation(), 1);
        service.respond(tenant, ACTOR, session, registration.generation(), CONNECTION, "3",
                "{\"jsonrpc\":\"2.0\",\"id\":\"3\",\"result\":{\"v\":1}}", null);
        String first = call.get(5, TimeUnit.SECONDS);
        assertThat(service.mcp(tenant, session, registration.token(), request("3"))
                .get(5, TimeUnit.SECONDS)).isEqualTo(first);
    }

    @Test
    void mcpSessionResolvesTheTenantFromTheBinding() throws Exception {
        Registration registration = service.register(tenant, ACTOR, session, CONNECTION);
        CompletableFuture<String> call =
                service.mcpSession(session, registration.token(), request("5"));
        List<QueuedRequest> drained = awaitQueue(registration.generation(), 1);
        assertThat(drained.get(0).requestId()).isEqualTo("5");
        service.respond(tenant, ACTOR, session, registration.generation(), CONNECTION, "5",
                "{\"jsonrpc\":\"2.0\",\"id\":\"5\",\"result\":{\"ok\":true}}", null);
        assertThat(call.get(5, TimeUnit.SECONDS)).contains("\"ok\":true");
        assertThatThrownBy(() -> service.mcpSession("missing", registration.token(), request("6")))
                .hasFieldOrPropertyWithValue("code", "client_files_credential_invalid");
    }

    @Test
    void mcpNotificationIsFireAndForget() throws Exception {
        Registration registration = service.register(tenant, ACTOR, session, CONNECTION);
        assertThat(service.mcp(tenant, session, registration.token(),
                "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}")
                .get(5, TimeUnit.SECONDS)).isNull();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_client_files_request", Integer.class)).isEqualTo(1);
    }

    @Test
    void respondValidatesShapeOwnershipAndGeneration() {
        Registration registration = service.register(tenant, ACTOR, session, CONNECTION);
        long generation = registration.generation();
        assertThatThrownBy(() -> service.respond(tenant, ACTOR, session, generation, CONNECTION, "1", "{}", "boom"))
                .hasFieldOrPropertyWithValue("code", "client_files_invalid");
        assertThatThrownBy(() -> service.respond(tenant, ACTOR, session, generation, CONNECTION, "1", null, null))
                .hasFieldOrPropertyWithValue("code", "client_files_invalid");
        assertThatThrownBy(() -> service.respond(tenant, ACTOR, session, generation, CONNECTION, "missing", "{}", null))
                .hasFieldOrPropertyWithValue("code", "client_files_request_not_found");
        assertThatThrownBy(() -> service.respond(tenant, "other-actor", session, generation, CONNECTION, "1", "{}", null))
                .hasFieldOrPropertyWithValue("code", "client_files_not_found");
        assertThatThrownBy(() -> service.respond(tenant, ACTOR, session, generation + 1, CONNECTION, "1", "{}", null))
                .hasFieldOrPropertyWithValue("code", "client_files_generation_conflict");
    }

    @Test
    void respondRequiresTheOwnedConnectionIdentity() throws Exception {
        Registration registration = service.register(tenant, ACTOR, session, CONNECTION);
        long generation = registration.generation();
        CompletableFuture<String> call =
                service.mcp(tenant, session, registration.token(), request("1"));
        awaitQueue(generation, 1);
        // A second client of the same actor cannot learn this registration's
        // identity from status (it is echoed only to a caller that already
        // proves it): an omitted or foreign connectionId must be refused, and
        // the waiter must stay unsettled.
        // 同じアクターの2つ目のクライアントが、状態の取得でこの登録の識別情報を知ることがあってはなら
        // ない。識別情報はすでに所有を証明した呼び出し元にだけ返す。connectionId がない場合や別の接続の
        // 場合は拒否し、待機要求は未確定のままにする。
        assertThatThrownBy(() -> service.respond(tenant, ACTOR, session, generation, null,
                "1", "{\"jsonrpc\":\"2.0\",\"id\":\"1\",\"result\":{}}", null))
                .hasFieldOrPropertyWithValue("code", "client_files_generation_conflict");
        assertThatThrownBy(() -> service.respond(tenant, ACTOR, session, generation, "other-tab",
                "1", "{\"jsonrpc\":\"2.0\",\"id\":\"1\",\"result\":{}}", null))
                .hasFieldOrPropertyWithValue("code", "client_files_generation_conflict");
        assertThat(jdbc.queryForObject("SELECT state FROM ma_client_files_request WHERE request_id='1'",
                String.class)).isEqualTo("queued");
        assertThat(call.isDone()).isFalse();
        // The owning connection still settles it.
        // 所有する接続からは引き続き確定できる。
        service.respond(tenant, ACTOR, session, generation, CONNECTION, "1",
                "{\"jsonrpc\":\"2.0\",\"id\":\"1\",\"result\":{\"ok\":true}}", null);
        assertThat(call.get(5, TimeUnit.SECONDS)).contains("\"ok\":true");
    }

    @Test
    void streamRequiresTheOwnedConnectionIdentity() {
        Registration registration = service.register(tenant, ACTOR, session, CONNECTION);
        long generation = registration.generation();
        // The owning connection attaches.
        // 所有する接続は接続できる。
        service.requireStreamConnection(tenant, ACTOR, session, generation, CONNECTION);
        // An omitted or foreign identity is refused, not short-circuited: a
        // second client of the same actor must not attach to this queue.
        // 識別情報がない場合や別の接続を示す場合には、判定を省略せず拒否する。同じアクターの別の
        // クライアントがこのキューに接続してはならない。
        assertThatThrownBy(() -> service.requireStreamConnection(tenant, ACTOR, session, generation, null))
                .hasFieldOrPropertyWithValue("code", "client_files_generation_conflict");
        assertThatThrownBy(() -> service.requireStreamConnection(tenant, ACTOR, session, generation, "other-tab"))
                .hasFieldOrPropertyWithValue("code", "client_files_generation_conflict");
        // A stale generation is refused as well.
        // 古い世代も拒否する。
        assertThatThrownBy(() -> service.requireStreamConnection(tenant, ACTOR, session, generation + 1, CONNECTION))
                .hasFieldOrPropertyWithValue("code", "client_files_generation_conflict");
    }

    @Test
    void statusDoesNotHandTheFenceIdentityToASecondSameActorClient() throws Exception {
        Registration registration = service.register(tenant, ACTOR, session, CONNECTION);
        long generation = registration.generation();
        CompletableFuture<String> call =
                service.mcp(tenant, session, registration.token(), request("1"));
        awaitQueue(generation, 1);
        // A second client of the same actor can read the session, but status must
        // not hand it the live binding's generation or connection identity — those
        // are the entire fence for the downlink and settlement. Removing the
        // server-side ownership comparison reds this: the response would carry
        // the identity and the attach/settle below would succeed.
        Status leaked = service.status(tenant, ACTOR, session, null);
        assertThat(leaked.state()).isEqualTo("active");
        assertThat(leaked.owned()).isFalse();
        assertThat(leaked.connectionId()).isNull();
        assertThat(leaked.generation()).isZero();
        Status foreign = service.status(tenant, ACTOR, session, "other-tab");
        assertThat(foreign.owned()).isFalse();
        assertThat(foreign.connectionId()).isNull();
        assertThat(foreign.generation()).isZero();
        // Nothing obtainable from those responses can attach to the downlink or
        // settle the queued call; the waiter stays unsettled.
        // これらの応答で取得できる情報からは下りストリームへの接続もキュー内の呼び出しの確定もできず、
        // 待機要求は未確定のままになる。
        assertThatThrownBy(() -> service.requireStreamConnection(tenant, ACTOR, session,
                leaked.generation(), leaked.connectionId()))
                .hasFieldOrPropertyWithValue("code", "client_files_generation_conflict");
        assertThatThrownBy(() -> service.respond(tenant, ACTOR, session, leaked.generation(),
                leaked.connectionId(), "1", "{\"jsonrpc\":\"2.0\",\"id\":\"1\",\"result\":{}}", null))
                .hasFieldOrPropertyWithValue("code", "client_files_generation_conflict");
        assertThat(jdbc.queryForObject("SELECT state FROM ma_client_files_request WHERE request_id='1'",
                String.class)).isEqualTo("queued");
        assertThat(call.isDone()).isFalse();
        // The owner, proving its identity, still gets the full status and settles.
        // 識別情報で所有を証明できる接続には、従来どおり状態を完全に返し、確定も許可する。
        Status owned = service.status(tenant, ACTOR, session, CONNECTION);
        assertThat(owned.owned()).isTrue();
        assertThat(owned.generation()).isEqualTo(generation);
        assertThat(owned.connectionId()).isEqualTo(CONNECTION);
        service.respond(tenant, ACTOR, session, generation, CONNECTION, "1",
                "{\"jsonrpc\":\"2.0\",\"id\":\"1\",\"result\":{\"ok\":true}}", null);
        assertThat(call.get(5, TimeUnit.SECONDS)).contains("\"ok\":true");
    }

    @Test
    void respondRefusesAnOversizeErrorCode() {
        Registration registration = service.register(tenant, ACTOR, session, CONNECTION);
        assertThatThrownBy(() -> service.respond(tenant, ACTOR, session, registration.generation(),
                CONNECTION, "1", null, "x".repeat(129)))
                .hasFieldOrPropertyWithValue("code", "client_files_invalid");
    }

    @Test
    void unregisterClosesTheBindingAndFailsQueuedRequests() throws Exception {
        Registration registration = service.register(tenant, ACTOR, session, CONNECTION);
        mcpInBackground(registration.token(), request("1"));
        awaitQueue(registration.generation(), 1);
        assertThat(service.unregister(tenant, ACTOR, session, null).state()).isEqualTo("closed");
        assertThat(jdbc.queryForObject("SELECT state FROM ma_client_files_request WHERE request_id='1'",
                String.class)).isEqualTo("failed");
        assertThatThrownBy(() -> service.mcp(tenant, session, registration.token(), request("2")))
                .hasFieldOrPropertyWithValue("code", "client_files_credential_invalid");
    }

    @Test
    void staleUnregisterDoesNotCloseAReplacedBinding() throws Exception {
        Registration registration = service.register(tenant, ACTOR, session, CONNECTION);
        // An old tab whose registration was replaced tears down with its own
        // (now stale) connection identity: it must not close the current binding,
        // and it must not learn the replacement's generation or identity either.
        // 登録を置き換えられた古いタブは、自身の古い接続識別情報で終了処理を行う。現行のバインディングを
        // 閉じたり、置換先の世代や識別情報を知ったりしてはならない。
        Status stale = service.unregister(tenant, ACTOR, session, "superseded-connection");
        assertThat(stale.state()).isEqualTo("active");
        assertThat(stale.owned()).isFalse();
        assertThat(stale.generation()).isZero();
        assertThat(stale.connectionId()).isNull();
        assertThat(service.status(tenant, ACTOR, session, CONNECTION).state()).isEqualTo("active");
        // The owning connection still closes it.
        // 所有する接続からは引き続き閉じられる。
        assertThat(service.unregister(tenant, ACTOR, session, CONNECTION).state())
                .isEqualTo("closed");
    }

    @Test
    void deliveryRefusedAfterTheActorLosesExecutionAuthority() throws Exception {
        Registration registration = service.register(tenant, ACTOR, session, CONNECTION);
        mcpInBackground(registration.token(), request("1"));
        awaitQueue(registration.generation(), 1);
        when(workspaces.accessOf(anyString(), anyString(), anyString())).thenReturn(WorkspaceAccess.READER);
        assertThatThrownBy(() -> service.requests(tenant, ACTOR, session, registration.generation()))
                .hasFieldOrPropertyWithValue("code", "client_files_execution_forbidden");
        assertThat(jdbc.queryForObject("SELECT state FROM ma_client_files_request WHERE request_id='1'",
                String.class)).isEqualTo("failed");
        assertThat(jdbc.queryForObject("SELECT state FROM ma_client_files_binding", String.class))
                .isEqualTo("closed");
    }

    @Test
    void settlementRefusedAfterTheActorLosesExecutionAuthority() throws Exception {
        Registration registration = service.register(tenant, ACTOR, session, CONNECTION);
        mcpInBackground(registration.token(), request("1"));
        awaitQueue(registration.generation(), 1);
        when(workspaces.accessOf(anyString(), anyString(), anyString())).thenReturn(WorkspaceAccess.READER);
        assertThatThrownBy(() -> service.respond(tenant, ACTOR, session, registration.generation(),
                CONNECTION, "1", "{\"jsonrpc\":\"2.0\",\"id\":\"1\",\"result\":{}}", null))
                .hasFieldOrPropertyWithValue("code", "client_files_execution_forbidden");
        assertThat(jdbc.queryForObject("SELECT state FROM ma_client_files_request WHERE request_id='1'",
                String.class)).isEqualTo("failed");
        assertThat(jdbc.queryForObject("SELECT state FROM ma_client_files_binding", String.class))
                .isEqualTo("closed");
    }

    @Test
    void oversizePayloadIsRefused() {
        Registration registration = service.register(tenant, ACTOR, session, CONNECTION);
        String body = "{\"jsonrpc\":\"2.0\",\"id\":\"1\",\"method\":\"tools/call\",\"params\":\""
                + "x".repeat(properties.getClientFiles().getMaxPayloadBytes()) + "\"}";
        assertThatThrownBy(() -> service.mcp(tenant, session, registration.token(), body))
                .hasFieldOrPropertyWithValue("code", "client_files_payload_too_large");
    }

    @Test
    void queueDepthIsBounded() throws Exception {
        // A long TTL keeps the first row queued for the whole assertion: with the
        // old 300 ms TTL a slow machine expired the row before the second call,
        // so the refusal never happened (a speed-correlated failure, not flake).
        // 長い TTL を設定して、検証が終わるまで最初の行をキューに残す。以前の300msでは遅い環境で2回目の
        // 呼び出し前に行が失効し、拒否が発生しなかった。これは実行速度に対応して起きる失敗である。
        properties.getClientFiles().setRequestTtl(Duration.ofSeconds(60));
        properties.getClientFiles().setQueueDepth(1);
        Registration registration = service.register(tenant, ACTOR, session, CONNECTION);
        mcpInBackground(registration.token(), request("1"));
        awaitQueue(registration.generation(), 1);
        assertThatThrownBy(() -> service.mcp(tenant, session, registration.token(), request("2")))
                .hasFieldOrPropertyWithValue("code", "client_files_queue_full");
    }

    @Test
    void queueDepthBoundHoldsUnderConcurrentAdmission() throws Exception {
        // The depth check and the insert must be atomic: a bare count-then-insert
        // lets every concurrent caller read the same count and all insert,
        // over-admitting the bound. Removing the binding-row lock in
        // enqueueBounded turns this red (8 admitted at depth 2).
        properties.getClientFiles().setRequestTtl(Duration.ofSeconds(60));
        properties.getClientFiles().setQueueDepth(2);
        Registration registration = service.register(tenant, ACTOR, session, CONNECTION);
        int threads = 8;
        java.util.concurrent.CountDownLatch start = new java.util.concurrent.CountDownLatch(1);
        java.util.concurrent.CountDownLatch done = new java.util.concurrent.CountDownLatch(threads);
        java.util.concurrent.atomic.AtomicInteger admitted = new java.util.concurrent.atomic.AtomicInteger();
        java.util.concurrent.atomic.AtomicInteger refused = new java.util.concurrent.atomic.AtomicInteger();
        List<Throwable> errors = java.util.Collections.synchronizedList(new java.util.ArrayList<>());
        for (int i = 0; i < threads; i++) {
            String id = "req-" + i;
            Thread.startVirtualThread(() -> {
                try {
                    start.await();
                    // The production store is a transactional proxy, so the
                    // binding-row lock in enqueueBounded is held to commit; the
                    // bare test store needs the surrounding transaction to
                    // reproduce that atomicity.
                    // 本番のストアはトランザクションプロキシのため、enqueueBounded で取得したバインディング行
                    // のロックはコミットまで保持される。素のテスト用ストアでこの不可分性を再現するには、
                    // 外側のトランザクションが必要である。
                    transactions.execute(status ->
                            service.mcp(tenant, session, registration.token(), request(id)));
                    admitted.incrementAndGet();
                } catch (com.alibaba.qwen.code.managedagent.exception.ManagedAgentException full) {
                    if ("client_files_queue_full".equals(full.getCode())) {
                        refused.incrementAndGet();
                    } else {
                        errors.add(full);
                    }
                } catch (Throwable error) {
                    errors.add(error);
                } finally {
                    done.countDown();
                }
            });
        }
        start.countDown();
        assertThat(done.await(30, TimeUnit.SECONDS)).isTrue();
        assertThat(errors).isEmpty();
        assertThat(admitted.get()).isEqualTo(2);
        assertThat(refused.get()).isEqualTo(threads - 2);
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_client_files_request WHERE state='queued'", Integer.class))
                .isEqualTo(2);
    }

    @Test
    void retentionSweepDrainsTheSettledBacklogInOneTick() {
        Registration registration = service.register(tenant, ACTOR, session, CONNECTION);
        // Seed more settled rows than a single bounded delete (256) can clear,
        // all older than the retention cutoff (request-ttl + 60s).
        // 1回の削除上限256件を超える確定済み行を作る。すべて保持期間の境界（request-ttl + 60秒）より古く
        // する。
        long old = System.currentTimeMillis() - 120_000;
        for (int i = 0; i < 300; i++) {
            store.enqueue(tenant, session, registration.generation(), "r" + i, "{}",
                    old + 1_000, old);
            store.answer(tenant, session, registration.generation(), CONNECTION, "r" + i, "{}", old);
        }
        service.expireRequests();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_client_files_request", Integer.class))
                .isZero();
    }

    @Test
    void retentionSweepsStillRunAfterTheFeatureIsDisabled() {
        Registration registration = service.register(tenant, ACTOR, session, CONNECTION);
        long old = System.currentTimeMillis() - 120_000;
        store.enqueue(tenant, session, registration.generation(), "settled", "{}", old + 1_000, old);
        store.answer(tenant, session, registration.generation(), CONNECTION, "settled", "{}", old);
        jdbc.update("UPDATE ma_client_files_binding SET expires_at=?", old);
        // Turning the flag off must not strand already-persisted rows (whose
        // bodies may hold file content) past their TTL: the sweeps create no
        // state, so they keep running. Restoring the isEnabled early return
        // turns this red.
        // 機能を無効化しても、保存済みの行は TTL を過ぎて残ってはならない。本文にはファイル内容が入って
        // いる可能性がある。走査は状態を新しく作らないので、引き続き実行する。isEnabled による早期
        // return を戻すとこの検証が失敗する。
        properties.getClientFiles().setEnabled(false);
        service.expireRequests();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_client_files_request", Integer.class))
                .isZero();
        assertThat(jdbc.queryForObject("SELECT state FROM ma_client_files_binding", String.class))
                .isEqualTo("closed");
    }

    @Test
    void expirySweepDispatchesAGenerationFencedUnregister() {
        Registration registration = service.register(tenant, ACTOR, session, CONNECTION);
        // A browser that vanished without an unregister: the deadline passes
        // and the sweep closes the row. It must also tear down the harness
        // catalog, not leave it advertising tools every call then refuses.
        // 登録解除せずブラウザーが消えた場合、期限後の走査で行を閉じる。以後どの呼び出しも拒否するツール
        // を公開し続けないよう、Harness のカタログも削除する必要がある。
        jdbc.update("UPDATE ma_client_files_binding SET expires_at=?", System.currentTimeMillis() - 1);
        service.expireRequests();
        assertThat(jdbc.queryForObject("SELECT state FROM ma_client_files_binding", String.class))
                .isEqualTo("closed");
        verify(harness).clientFilesOperation(eq(tenant), eq(session),
                eq(Map.of("action", "unregister", "generation", registration.generation())));
    }

    @Test
    void refusedFirstRegistrationDoesNotLeaveAnActiveBinding() {
        when(harness.clientFilesOperation(anyString(), anyString(), any()))
                .thenThrow(new UnsupportedOperationException("unavailable"));
        assertThatThrownBy(() -> service.register(tenant, ACTOR, session, CONNECTION))
                .hasFieldOrPropertyWithValue("code", "client_files_relay_unavailable");
        // No browser holds the credential of a refused first registration, so
        // the binding this attempt created must not linger active until
        // binding-ttl with nothing able to drain it.
        // 初回登録が拒否されると、その認証情報を持つブラウザーは存在しない。誰もキューを取り出せないの
        // に、作成したバインディングを binding-ttl まで有効なまま残してはならない。
        assertThat(jdbc.queryForObject("SELECT state FROM ma_client_files_binding", String.class))
                .isEqualTo("closed");
    }

    @Test
    void unregisterDispatchesTheGenerationFencedTeardown() {
        Registration registration = service.register(tenant, ACTOR, session, CONNECTION);
        service.unregister(tenant, ACTOR, session, CONNECTION);
        // The payload must carry the generation: a replacement catalog installed
        // between the close and this dispatch must not be dropped. Removing
        // "generation" from the payload turns this red.
        // ペイロードに世代を含める。終了からこのディスパッチまでの間に設置された新しいカタログを削除して
        // はならず、generation を省くとこの検証は失敗する。
        verify(harness).clientFilesOperation(eq(tenant), eq(session),
                eq(Map.of("action", "unregister", "generation", registration.generation())));
    }

    @Test
    void closeForSessionClosesTheBindingAndFailsQueuedRequests() throws Exception {
        Registration registration = service.register(tenant, ACTOR, session, CONNECTION);
        mcpInBackground(registration.token(), request("1"));
        awaitQueue(registration.generation(), 1);
        // The method's own close/fail-queue work (the coordinator test exercises
        // it only through a mock relay). Emptying the body leaves state=active.
        // メソッド自身が行う終了処理とキューの失敗処理を検証する。コーディネーターのテストはモックの
        // リレー経由でしかこれを扱わない。メソッド本体が空だと state=active のままになる。
        service.closeForSession(tenant, session);
        assertThat(jdbc.queryForObject("SELECT state FROM ma_client_files_binding", String.class))
                .isEqualTo("closed");
        assertThat(jdbc.queryForObject("SELECT state FROM ma_client_files_request WHERE request_id='1'",
                String.class)).isEqualTo("failed");
    }

    @Test
    void mcpAsyncTimeoutOutlivesTheRequestTtl() {
        // The DeferredResult ceiling is derived from the request TTL so it always
        // outlives the TTL that settles the future, even when the operator raises
        // request-ttl past a fixed safety net.
        // DeferredResult の上限は要求の TTL から求める。運用者が request-ttl を固定の保護時間より長くし
        // ても、future を確定する TTL より常に長く待てるようにする。
        properties.getClientFiles().setRequestTtl(Duration.ofMillis(250));
        assertThat(service.mcpAsyncTimeoutMillis()).isEqualTo(60_250L);
        properties.getClientFiles().setRequestTtl(Duration.ofSeconds(120));
        assertThat(service.mcpAsyncTimeoutMillis()).isEqualTo(180_000L);
    }

    @Test
    void refusedReRegisterRestoresTheAtomicallyCapturedWinnerNotAStalePreLockRead() {
        // The compensation must restore the binding registerCapturingPrevious
        // atomically replaced, not a pre-lock read taken before a concurrent
        // winner committed. Inject the winner's commit inside the loser's
        // registerCapturingPrevious so a pre-lock relay.find would have seen the
        // stale generation; a regression to the pre-lock read rewinds the accepted
        // winner to generation 1 and turns this red.
        // 補償処理は、registerCapturingPrevious が不可分に置き換えたバインディングを復元する。
        // 並行した成功側のコミットより前にロックなしで読んだ値は使わない。失敗側の
        // registerCapturingPrevious の途中で成功側をコミットさせ、ロック前の relay.find なら古い世代を
        // 返すようにする。ロック前の取得に戻すと、受理済みの成功側が世代1に巻き戻り検証が失敗する。
        String winnerHash = "w".repeat(64);
        ClientFilesRelayStore spyStore = spy(store);
        java.util.concurrent.atomic.AtomicInteger captures =
                new java.util.concurrent.atomic.AtomicInteger();
        doAnswer(invocation -> {
            if (captures.incrementAndGet() == 2) {
                // The loser's re-register: a concurrent winner commits gen 2
                // before the loser's atomic capture reads the current binding.
                // 失敗側の再登録。並行した成功側は、失敗側が現在のバインディングを不可分に取得する前に世代2
                // をコミットする。
                store.register(tenant, session, ACTOR, "local-files", winnerHash,
                        System.currentTimeMillis() + 60_000, System.currentTimeMillis(), "conn-winner");
            }
            return invocation.callRealMethod();
        }).when(spyStore).registerCapturingPrevious(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyLong(), anyLong(), anyString());
        ClientFilesRelayService svc = new ClientFilesRelayService(spyStore, agentService,
                workspaces, properties, harness, new ObjectMapper());
        svc.register(tenant, ACTOR, session, CONNECTION);
        when(harness.clientFilesOperation(anyString(), anyString(), any()))
                .thenThrow(new UnsupportedOperationException("hosted_turn_active"));
        assertThatThrownBy(() -> svc.register(tenant, ACTOR, session, CONNECTION))
                .hasFieldOrPropertyWithValue("code", "client_files_relay_unavailable");
        com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels.Binding current =
                store.find(tenant, session);
        assertThat(current.generation()).isEqualTo(2L);
        assertThat(current.active()).isTrue();
        assertThat(current.connectionId()).isEqualTo("conn-winner");
        assertThat(current.tokenHash()).isEqualTo(winnerHash);
    }

    private void mcpInBackground(String token, String body) {
        // mcp registers a waiter and returns immediately; no thread needed.
        // mcp は待機要求を登録してすぐ戻るため、スレッドは必要ない。
        service.mcp(tenant, session, token, body);
    }

    private List<QueuedRequest> awaitQueue(long generation, int expected) throws InterruptedException {
        long deadline = System.currentTimeMillis() + 5_000;
        while (System.currentTimeMillis() < deadline) {
            List<QueuedRequest> rows = service.requests(tenant, ACTOR, session, generation);
            if (rows.size() >= expected) {
                return rows;
            }
            Thread.sleep(20);
        }
        throw new AssertionError("queue never reached " + expected);
    }

    private static String request(String id) {
        return "{\"jsonrpc\":\"2.0\",\"id\":\"" + id + "\",\"method\":\"tools/list\"}";
    }

    private static SessionRecord session(String tenant, String session) {
        return new SessionRecord(tenant, session, "qwen-code", "1", "title", "ACTIVE",
                null, null, 0, 0, 0, 1, 1, null, 1,
                new ContextBinding(tenant, "ws", 1, "storage", ".", "hosted-workspace-files/1", 1),
                "default", "hosted-workspace-mcp/1");
    }
}
