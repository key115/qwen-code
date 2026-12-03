package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.ApiExceptionHandler;
import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.api.ManagedArtifactController;
import com.alibaba.qwen.code.managedagent.api.ManagedToolDetailsController;
import com.alibaba.qwen.code.managedagent.api.RequestIdFilter;
import com.alibaba.qwen.code.managedagent.api.TenantContextArgumentResolver;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.artifact.ManagedArtifactService;
import com.alibaba.qwen.code.managedagent.artifact.ManagedToolDetailsService;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ManagedArtifactPolicy;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealWriterRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellEvent;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedActionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedToolDetailsStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationArtifactReader;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.boot.context.properties.bind.Bindable;
import org.springframework.boot.context.properties.bind.Binder;
import org.springframework.boot.context.properties.source.MapConfigurationPropertySource;
import org.springframework.http.MediaType;
import org.springframework.http.converter.json.MappingJackson2HttpMessageConverter;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.Base64;
import java.util.Map;
import java.util.Set;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

// 【補足】このファイルの役割: ツール実行結果（tool result）と、その出力の成果物（artifact = stdout/stderr 等のバイト列）を
// 読み出す HTTP API の結合テスト。対象コントローラーは ManagedArtifactController（公開 API /v1/agents/...）と
// ManagedToolDetailsController（Web Shell 向け /api/agent/web-shell/v1/tool-details/get）。
// 前提データは ToolPublicationStoreTest.apiFixture() が作る: tenant-1 / session-1 に、run_shell_command の
// 結果 1 件（stdout="abc"、stderr=空）が公開（publication）済みの状態。
// 主な観点:
// 1. 認証（actor 必須）・ワークスペース権限・テナント分離。権限が無い場合は 403 ではなく 404 にして存在自体を隠す。
// 2. 元のバイト列の読み出し（HTTP Range / If-Match / If-Range による部分取得、Repr-Digest によるハッシュ提示）。
// 3. 隔離（quarantine）・削除中セッションでは中身を隠すが、実行結果の事実（成功/失敗など）は残す。
// 4. ツール詳細（入力引数・出力テキスト・構造化シェル結果）のサイズ上限・切り詰め・非公開フィールド除去。
// 5. レスポンスが OpenAPI 定義（managed-agent-public-api.openapi.json）に適合すること（contract()）。
// MockMvcBuilders.standaloneSetup で、Spring コンテキスト全体を起動せずコントローラーだけを組み立てている。
// サブクラス ManagedToolDetailsMySqlIT が dataSource() を上書きし、同じテストを MySQL で再実行する。
class ManagedArtifactApiIntegrationTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String ROOT = "/v1/agents/sessions/session-1";
    ToolPublicationStoreTest.ApiFixture fixture;
    ManagedAgentService sessions;
    MockMvc mvc;
    JsonNode stdout;
    JsonNode stderr;
    String itemId;

    // 【補足】各テストの前に、フィクスチャ（テスト用 DB とサンプルの公開済みツール結果）を作り直し、API を組み立て、
    // stdout/stderr の成果物記述子（descriptor: id, revision, sha256 等）と、ツール呼び出しメッセージの itemId を取り出しておく。
    @BeforeEach
    void setup() {
        var source = dataSource();
        fixture = source == null ? ToolPublicationStoreTest.apiFixture() : ToolPublicationStoreTest.apiFixture(source);
        configureApi();
        var artifacts = fixture.results().listArtifacts("tenant-1", "session-1", null, null, null, 100).artifacts();
        stdout = artifacts.stream().filter(a -> "stdout".equals(a.streamId())).findFirst().orElseThrow().descriptor();
        stderr = artifacts.stream().filter(a -> "stderr".equals(a.streamId())).findFirst().orElseThrow().descriptor();
        itemId = fixture.sessions().findMessagePage("tenant-1", "session-1", null, 100, false)
                .items().getFirst().itemId();
    }

    // 【補足】null なら H2 のフィクスチャを使う。MySQL 版のサブクラスがこのメソッドを上書きして実 DB を差し込む（テンプレートメソッドパターン）。
    protected javax.sql.DataSource dataSource() {
        return null;
    }

    // 【補足】API の組み立て。
    // 1. ワークスペース workspace-1 を作り、reader と metadata-reader に READER 権限を付与する。
    // 2. 一時的な Spring コンテキストを refresh→close している。【推測】Bean 定義が依存関係を満たして起動できることの確認のため。
    // 3. 成果物ポリシー: 公開は常に許可、ただし元データの読み出し（readOriginal）は "reader" だけに許可する。
    //    metadata-reader は「メタデータは見られるが中身は読めない」役として使う。
    // 4. alwaysDo で、全レスポンスに「JSON の 200 応答は Cache-Control: private, no-store」を自動検査させる
    //    （個人データを共有キャッシュやブラウザに残さないため）。
    void configureApi() {
        fixture.jdbc().update("INSERT INTO ma_workspace (tenant_id, workspace_id,"
                + " workspace_generation, storage_id, display_name, config_ref, policy_ref, state)"
                + " VALUES ('tenant-1', 'workspace-1', 1, 'storage-1', 'Test', 'config', 'policy', 'ACTIVE')");
        for (String actor : new String[] {"reader", "metadata-reader"}) {
            fixture.jdbc().update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id,"
                    + " role) VALUES ('tenant-1', 'workspace-1', ?, 'READER')",
                    actor.getBytes(StandardCharsets.UTF_8));
        }
        sessions = new ManagedAgentService(fixture.sessions(), new RequestDigests(),
                mock(HarnessCoordinator.class), mock(HarnessConnector.class),
                new JdbcManagedWorkspaceRegistry(fixture.jdbc()), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var context = new org.springframework.context.annotation.AnnotationConfigApplicationContext();
        context.registerBean(com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties.class,
                fixture::properties);
        context.registerBean(ToolPublicationArtifactReader.class,
                fixture::reader);
        context.registerBean(JdbcManagedActionStore.class,
                () -> mock(JdbcManagedActionStore.class));
        context.registerBean("managedAgentClock", java.time.Clock.class, () -> java.time.Clock.systemUTC());
        context.registerBean(ManagedAgentService.class, () -> sessions);
        context.refresh();
        context.close();
        ManagedArtifactPolicy policy = new ManagedArtifactPolicy() {
            public String version() { return fixture.policy().version(); }
            public boolean publishOriginal(String tenant, String workspace, String session) { return true; }
            public boolean publishPreview(String tenant, String workspace, String session) { return true; }
            public boolean readOriginal(String tenant, String actor, String workspace, String session) {
                return "reader".equals(actor);
            }
        };
        var service = new ManagedArtifactService(sessions, fixture.results(), fixture.reader(),
                policy, fixture.properties(), new JdbcManagedWorkspaceRegistry(fixture.jdbc()));
        var details = new ManagedToolDetailsService(sessions,
                new JdbcManagedToolDetailsStore(fixture.jdbc(), new JdbcManagedExtensionRecordStore(fixture.jdbc()), JSON));
        mvc = MockMvcBuilders.standaloneSetup(new ManagedArtifactController(service), new ManagedToolDetailsController(details))
                .setCustomArgumentResolvers(new TenantContextArgumentResolver())
                .setControllerAdvice(new ApiExceptionHandler())
                .setMessageConverters(new MappingJackson2HttpMessageConverter(JSON))
                .addFilters(new RequestIdFilter(), new TenantContextFilter(JSON))
                .alwaysDo(exchange -> {
                    var response = exchange.getResponse();
                    if (response.getStatus() == 200 && response.getContentType() != null
                            && response.getContentType().startsWith("application/json")) {
                        assertThat(response.getHeader("Cache-Control")).isEqualTo("private, no-store");
                    }
                }).build();
    }

    // 【補足】read_file が失敗した場合（エラー文のみ）でも、成果物（ma_artifact）や出力キャプチャが無くても、
    // コミット済みのジャーナルからツール詳細を読めることを確認する。入力は file_path だけ公開され、offset/limit は返さない。
    @Test
    void readsCommittedFileErrorsWithoutAnArtifactPublication() throws Exception {
        savedDetails("read_file", "error", "Path must be relative to the Workspace.",
                JSON.createObjectNode().put("file_path", "/tmp/pr-14599.diff").put("offset", 10).put("limit", 100));
        fixture.jdbc().update("DELETE FROM ma_artifact");
        fixture.jdbc().update("DELETE FROM ma_output_capture");
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.input.file_path").value("/tmp/pr-14599.diff"))
                .andExpect(jsonPath("$.input.offset").doesNotExist())
                .andExpect(jsonPath("$.input.limit").doesNotExist())
                .andExpect(jsonPath("$.output").value("Path must be relative to the Workspace."))
                .andExpect(jsonPath("$.truncated").value(false))
                .andExpect(response -> contract("getWebShellToolDetails", "WebShellToolDetails",
                        response.getResponse().getContentAsString()));
    }

    // 【補足】保存済みのシェル出力テキストがそのまま返ること、出力が空文字の場合も null ではなく "" として区別されることを確認する。
    @Test
    void preservesSavedShellTextAndDistinguishesEmptyOutput() throws Exception {
        String text = "Command: printf sentinel\nDirectory: /workspace\nOutput: sentinel\nExit Code: 0";
        savedDetails("run_shell_command", "output", text);
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.input.command").value("printf sentinel"))
                .andExpect(jsonPath("$.output").value(text));
        fixture.jdbc().update("DELETE FROM ma_resource WHERE resource_id IN (?, ?)", "details-call", "details-result");
        savedDetails("run_shell_command", "output", "");
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.output").value(""));
    }

    // 【補足】output と error の両方がある場合、空行で連結して両方とも返す（どちらかを捨てない）ことを確認する。
    @Test
    void preservesBothSavedShellOutputAndFailureText() throws Exception {
        savedDetails("run_shell_command", JSON.createObjectNode().put("command", "false"),
                JSON.createObjectNode().put("output", "saved stdout").put("error", "saved failure"));
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.output").value("saved stdout\n\nsaved failure"));
    }

    // 【補足】上流（Harness 側）で既にプレビューが切り詰められていた場合、テキストが短くても truncated=true を保つ。
    // previewTruncated フラグが直下にある形式と、capture オブジェクト内にある形式の両方を試す。
    @Test
    void preservesUpstreamTruncationForShortSavedShellPreviews() throws Exception {
        for (boolean nested : new boolean[] {false, true}) {
            var response = JSON.createObjectNode().put("output", "short preview");
            if (nested) {
                response.set("capture", JSON.createObjectNode().put("previewTruncated", true));
            } else {
                response.put("previewTruncated", true);
            }
            savedDetails("run_shell_command", JSON.createObjectNode().put("command", "printf sentinel"), response);
            mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                    .andExpect(jsonPath("$.output").value("short preview"))
                    .andExpect(jsonPath("$.truncated").value(true));
            fixture.jdbc().update("DELETE FROM ma_resource WHERE resource_id IN (?, ?)", "details-call", "details-result");
        }
    }

    // 【補足】構造化シェル結果（resultDisplay の type=shell_result, version=1）があれば shellResult として返す。
    // 終了コード・PID・シグナル・結果種別・通知・出力ファイルなどを含み、内部用の privateCaptureRef は外に出さない。
    @Test
    void readsSavedStructuredShellResultsThroughTheExistingDetailsRoute() throws Exception {
        var display = savedShellDisplay();
        display.put("privateCaptureRef", "must-not-leave-history");
        savedDetails("run_shell_command", JSON.createObjectNode().put("command", "exit 7"),
                JSON.createObjectNode().put("output", "legacy text"), display, "model-1");
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.output").value("legacy text"))
                .andExpect(jsonPath("$.shellResult.type").value("shell_result"))
                .andExpect(jsonPath("$.shellResult.version").value(1))
                .andExpect(jsonPath("$.shellResult.output").value("saved stdout"))
                .andExpect(jsonPath("$.shellResult.directory").value("/workspace/project"))
                .andExpect(jsonPath("$.shellResult.exitCode").value(7))
                .andExpect(jsonPath("$.shellResult.pid").value(123))
                .andExpect(jsonPath("$.shellResult.signal").value(org.hamcrest.Matchers.nullValue()))
                .andExpect(jsonPath("$.shellResult.outcome").value("failed"))
                .andExpect(jsonPath("$.shellResult.error").value("saved failure"))
                .andExpect(jsonPath("$.shellResult.notices[0]").value("saved notice"))
                .andExpect(jsonPath("$.shellResult.outputFiles[0]").value("/tmp/saved.log"))
                .andExpect(jsonPath("$.shellResult.truncated").value(false))
                .andExpect(jsonPath("$.shellResult.privateCaptureRef").doesNotExist())
                .andExpect(response -> contract("getWebShellToolDetails", "WebShellToolDetails",
                        response.getResponse().getContentAsString()));
    }

    // 【補足】タイムアウト（timed_out）・シグナル 15（SIGTERM）・上流での切り詰めを保持し、旧形式テキストが無ければ
    // 表示用テキスト（text）を output に使うことを確認する。
    @Test
    void structuredShellResultsPreserveTimeoutSignalAndUpstreamTruncationWithoutLegacyText() throws Exception {
        var display = savedShellDisplay().put("outcome", "timed_out").put("signal", 15).put("truncated", true);
        display.putNull("exitCode").putNull("pid");
        savedDetails("run_shell_command", JSON.createObjectNode(), JSON.createObjectNode(), display, "model-1");
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.output").value("saved display text"))
                .andExpect(jsonPath("$.shellResult.outcome").value("timed_out"))
                .andExpect(jsonPath("$.shellResult.signal").value(15))
                .andExpect(jsonPath("$.shellResult.truncated").value(true))
                .andExpect(jsonPath("$.truncated").value(true));
    }

    // 【補足】構造化シェル結果のテキスト系フィールド（text/output/error/notices）の合計を 8192 バイト・200 行以内に切り詰めつつ、
    // 終了コードなどの実行メタデータは落とさないことを確認する。マルチバイト文字「界」を使い、UTF-8 の途中で切って
    // 置換文字（U+FFFD）が出ていないことも確認している。
    @Test
    void boundsCombinedStructuredShellTextWithoutDroppingExecutionMetadata() throws Exception {
        var display = savedShellDisplay().put("text", "界\n".repeat(3000)).put("output", "界".repeat(5000))
                .put("error", "error\n".repeat(3000));
        display.putArray("notices").add("notice\n".repeat(3000));
        savedDetails("run_shell_command", JSON.createObjectNode(), JSON.createObjectNode().put("output", "legacy"), display, "model-1");
        String body = mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.shellResult.exitCode").value(7))
                .andExpect(jsonPath("$.shellResult.truncated").value(true))
                .andExpect(jsonPath("$.truncated").value(false))
                .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
        JsonNode result = JSON.readTree(body).path("shellResult");
        int bytes = 0;
        int lines = 0;
        for (String field : new String[] {"text", "output", "error"}) {
            String value = result.path(field).textValue();
            bytes += value.getBytes(StandardCharsets.UTF_8).length;
            lines += (int) value.lines().count();
            assertThat(value).doesNotContain("\uFFFD");
        }
        for (JsonNode value : result.path("notices")) {
            bytes += value.textValue().getBytes(StandardCharsets.UTF_8).length;
            lines += (int) value.textValue().lines().count();
        }
        assertThat(bytes).isLessThanOrEqualTo(8192);
        assertThat(lines).isLessThanOrEqualTo(200);
    }

    // 【補足】構造化シェル結果が不正・未対応・不一致の場合は、shellResult を出さずに旧形式テキストへフォールバックする。
    // 不正例: 未知のバージョン、巨大な数値、型違い、JS の安全な整数（2^53）超え、未知の outcome、上限超えの文字列・配列、
    // 必須フィールド欠落。さらに呼び出し ID（callId）不一致や、シェル以外のツール（read_file）でも採用しない。
    @Test
    void malformedUnsupportedAndMismatchedShellDisplaysFallBackToText() throws Exception {
        var invalid = new java.util.ArrayList<JsonNode>();
        invalid.add(savedShellDisplay().put("version", 2));
        invalid.add(savedShellDisplay().put("version", new java.math.BigInteger("18446744073709551617")));
        invalid.add(savedShellDisplay().put("exitCode", "7"));
        invalid.add(savedShellDisplay().put("signal", 9007199254740992L));
        invalid.add(savedShellDisplay().put("outcome", "unknown"));
        invalid.add(savedShellDisplay().put("output", 42));
        invalid.add(savedShellDisplay().put("directory", "x".repeat(8193)));
        var oversizedList = savedShellDisplay();
        for (int index = 0; index < 33; index++) {
            oversizedList.withArray("notices").add("notice");
        }
        invalid.add(oversizedList);
        invalid.add(savedShellDisplay().set("outputFiles", JSON.createArrayNode().add(123)));
        var missingError = savedShellDisplay();
        missingError.remove("error");
        invalid.add(missingError);
        for (JsonNode display : invalid) {
            assertShellDisplayFallback("run_shell_command", display, "model-1");
        }
        assertShellDisplayFallback("run_shell_command", savedShellDisplay(), "other-call");
        assertShellDisplayFallback("read_file", savedShellDisplay(), "model-1");
    }

    // 【補足】ヘルパー: 前回のリソースを消して指定の表示データで保存し直し、旧テキストが返って shellResult が無いことを確認する。
    private void assertShellDisplayFallback(String tool, JsonNode display, String callId) throws Exception {
        fixture.jdbc().update("DELETE FROM ma_resource WHERE resource_id IN (?, ?)", "details-call", "details-result");
        savedDetails(tool, JSON.createObjectNode(), JSON.createObjectNode().put("output", "legacy text"), display, callId);
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.output").value("legacy text"))
                .andExpect(jsonPath("$.shellResult").doesNotExist());
    }

    // 【補足】ヘルパー: 正しい形式の構造化シェル結果（shell_result v1）のサンプルを作る。各テストはこれを一部書き換えて使う。
    private com.fasterxml.jackson.databind.node.ObjectNode savedShellDisplay() {
        var display = JSON.createObjectNode().put("type", "shell_result").put("version", 1)
                .put("text", "saved display text").put("output", "saved stdout").put("directory", "/workspace/project")
                .put("exitCode", 7).putNull("signal").put("pid", 123).put("error", "saved failure")
                .put("outcome", "failed").put("truncated", false);
        display.putArray("notices").add("saved notice");
        display.putArray("outputFiles").add("/tmp/saved.log");
        return display;
    }

    // 【補足】ツール詳細 API の認可: actor 無しは 401、他テナント・権限なしは 404（存在を隠す）、
    // READER 権限があれば 200。権限を剥奪すると即座に 404 になる（キャッシュされた権限で読めてしまわない）。
    @Test
    void toolDetailsRequireActorAndCurrentWorkspaceGrant() throws Exception {
        savedDetails("read_file", "error", "private error");
        mvc.perform(toolDetails().header(TenantContextFilter.HEADER, "tenant-1"))
                .andExpect(status().isUnauthorized());
        mvc.perform(asActor(toolDetails(), "other-tenant", "reader")).andExpect(status().isNotFound());
        mvc.perform(asActor(toolDetails(), "tenant-1", "no-grant")).andExpect(status().isNotFound());
        mvc.perform(asActor(toolDetails(), "tenant-1", "metadata-reader"))
                .andExpect(status().isOk());
        fixture.jdbc().update("DELETE FROM ma_workspace_access WHERE actor_id = ?", "reader".getBytes(StandardCharsets.UTF_8));
        mvc.perform(asReader(toolDetails())).andExpect(status().isNotFound());
    }

    // 【補足】廃止済みの設定 tool-details-enabled=false を Binder で後から流し込んでも、ツール詳細は引き続き読めることを確認する
    // （古い設定ファイルが残っていても機能が勝手に止まらない）。
    @Test
    void toolDetailsIgnoreObsoleteDisableConfiguration() throws Exception {
        savedDetails("read_file", "error", "saved error");
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.output").value("saved error"));
        var source = new MapConfigurationPropertySource(Map.of(
                "qwen.managed-agent.harness.tool-details-enabled", "false"));
        new Binder(source).bind("qwen.managed-agent", Bindable.ofInstance(fixture.properties()));
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.output").value("saved error"));
    }

    // 【補足】入力引数が大きすぎる場合は input を null にして省くが、出力が完全なら truncated=false のまま。
    // 「入力の省略」と「出力の切り詰め」を混同しないことの確認。
    @Test
    void oversizedArgumentsDoNotMarkCompleteOutputAsTruncated() throws Exception {
        savedDetails("run_shell_command", "output", "complete output",
                JSON.createObjectNode().put("command", "x".repeat(5000)));
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.input").value(org.hamcrest.Matchers.nullValue()))
                .andExpect(jsonPath("$.output").value("complete output"))
                .andExpect(jsonPath("$.truncated").value(false));
    }

    // 【補足】入力引数は許可リスト方式で公開: 型が合わない timeout や内部用 captureRef は返さない。
    // また対応外のツール（MCP ツール mcp__private など）は詳細自体を 404 にする。
    @Test
    void toolDetailsExcludeUnsupportedToolsAndPrivateArgumentFields() throws Exception {
        savedDetails("run_shell_command", "output", "saved output",
                JSON.createObjectNode().put("command", "true").put("timeout", "not-a-number")
                        .put("captureRef", "private"));
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.input.command").value("true"))
                .andExpect(jsonPath("$.input.timeout").doesNotExist())
                .andExpect(jsonPath("$.input.captureRef").doesNotExist());
        fixture.jdbc().update("UPDATE ma_message SET attributes_json = ? WHERE item_id = ?",
                JSON.createObjectNode().put("name", "mcp__private").put("toolCallId", "model-1").toString(), itemId);
        mvc.perform(asReader(toolDetails())).andExpect(status().isNotFound());
    }

    // 【補足】ジャーナル上の記録が別プロンプトのもの（prompt_id 不一致）なら、似た記録で代用せず 404。
    // 削除中（DELETING）のセッションも 404 にする。
    @Test
    void toolDetailsDoNotSubstituteAnotherPromptOrExposeDeletingSessions() throws Exception {
        savedDetails("read_file", "error", "private error");
        fixture.jdbc().update("UPDATE ma_turn SET prompt_id = ?", "other-prompt");
        mvc.perform(asReader(toolDetails())).andExpect(status().isNotFound());
        fixture.jdbc().update("UPDATE ma_session SET status='DELETING'");
        mvc.perform(asReader(toolDetails())).andExpect(status().isNotFound());
    }

    // 【補足】長い出力は 8192 バイト以内に切り詰めて truncated=true。保存済みバイト列が改ざん・破損して
    // ハッシュと一致しなければ 409 Conflict で拒否する（壊れたデータを黙って返さない）。
    @Test
    void boundsToolDetailsAndRejectsCorruptCommittedBytes() throws Exception {
        savedDetails("read_file", "output", "界".repeat(4000));
        String body = mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.truncated").value(true)).andReturn().getResponse().getContentAsString();
        assertThat(JSON.readTree(body).path("output").asText().getBytes(StandardCharsets.UTF_8).length)
                .isLessThanOrEqualTo(8192);
        fixture.jdbc().update("UPDATE ma_resource SET inline_bytes = ? WHERE resource_id = ?",
                "changed".getBytes(StandardCharsets.UTF_8), "details-result");
        mvc.perform(asReader(toolDetails())).andExpect(status().isConflict());
    }

    // 【補足】64KiB を超えるメッセージは複数チャンク（managed-message-chunks）に分割保存されるが、それも読めること、
    // ジャーナル行が 8MiB を超えると 413 Payload Too Large で拒否すること（メモリ枯渇の防止）を確認する。
    @Test
    void readsChunkedToolMessagesAndRefusesOversizedJournalRows() throws Exception {
        savedDetails("read_file", "output", "saved chunk\n".repeat(7000));
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.truncated").value(true));
        byte[] oversized = new byte[8 * 1024 * 1024 + 1];
        fixture.jdbc().update("UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = ?, record_digest = ?",
                oversized, oversized.length, org.apache.commons.codec.digest.DigestUtils.sha256Hex(oversized));
        mvc.perform(asReader(toolDetails())).andExpect(status().isPayloadTooLarge());
    }

    // 【補足】ツール呼び出しと結果が別々のジャーナルトランザクション（リビジョン）にまたがり、メッセージ側が
    // 古い方のシーケンス番号（sourceSequence）を保持しているケースの回帰テスト。【推測】O3 は投影（projection）処理の段階名。
    // 1. 古いリビジョンには呼び出し行だけを残し、結果は新しいリビジョンにある状態にする。
    // 2. sourceSequence を古い値にし、公開イベントの source_key から新しいシーケンスを辿れるようにする → 結果が読める。
    // 3. sourceSequence を新しい値にし、公開イベントを消しても → 結果が読める。
    @Test
    void readsTheLaterCommittedMessageWhenO3KeptAnEarlierItemSequence() throws Exception {
        savedDetails("read_file", "error", "saved file error");
        long first = fixture.jdbc().queryForObject("SELECT MIN(journal_revision) FROM ma_session_journal_tx", Long.class);
        long last = fixture.jdbc().queryForObject("SELECT MAX(journal_revision) FROM ma_session_journal_tx", Long.class);
        assertThat(last).isGreaterThan(first);
        long earlier = fixture.jdbc().queryForObject("SELECT first_sequence FROM ma_session_journal_tx WHERE journal_revision = ?",
                Long.class, first);
        long later = fixture.jdbc().queryForObject("SELECT last_sequence FROM ma_session_journal_tx WHERE journal_revision = ?",
                Long.class, last);
        byte[] full = fixture.jdbc().queryForObject("SELECT record_bytes FROM ma_session_journal_tx WHERE journal_revision = ?",
                byte[].class, last);
        byte[] call = new String(full, StandardCharsets.UTF_8).split("\n")[0].getBytes(StandardCharsets.UTF_8);
        fixture.jdbc().update("UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = ?, record_digest = ?"
                        + " WHERE journal_revision < ?", call, call.length,
                org.apache.commons.codec.digest.DigestUtils.sha256Hex(call), last);
        var attributes = (com.fasterxml.jackson.databind.node.ObjectNode) JSON.readTree(fixture.jdbc().queryForObject(
                "SELECT attributes_json FROM ma_message WHERE item_id = ?", String.class, itemId));
        attributes.put("sourceSequence", earlier);
        fixture.jdbc().update("UPDATE ma_message SET attributes_json = ? WHERE item_id = ?", attributes.toString(), itemId);
        fixture.jdbc().update("UPDATE ma_public_event SET event_type = 'item.tool_call.updated', source_key = ?",
                "boot:epoch:" + later);
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.output").value("saved file error"));
        attributes.put("sourceSequence", later);
        fixture.jdbc().update("UPDATE ma_message SET attributes_json = ? WHERE item_id = ?", attributes.toString(), itemId);
        fixture.jdbc().update("DELETE FROM ma_public_event");
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.output").value("saved file error"));
    }

    // 【補足】ヘルパー: Web Shell のツール詳細取得リクエスト（POST + JSON ボディ）を組み立てる。
    private MockHttpServletRequestBuilder toolDetails() {
        return post("/api/agent/web-shell/v1/tool-details/get").contentType(MediaType.APPLICATION_JSON)
                .content(JSON.createObjectNode().put("sessionId", "session-1").put("itemId", itemId).toString());
    }

    // 【補足】savedDetails は 4 つのオーバーロードで段階的に引数を補い、最終的に一番下のメソッドがテストデータを保存する。
    // 保存内容: ツール呼び出し（functionCall）と結果（functionResponse）を Qwen Code の会話記録形式で作り、
    // message.committed イベントとしてジャーナル行（ma_session_journal_tx）の record_bytes を上書きする。
    // display を渡すと toolCallResult.resultDisplay（構造化シェル結果）も付ける。
    private void savedDetails(String tool, String field, String output) throws Exception {
        var input = JSON.createObjectNode();
        input.put("read_file".equals(tool) ? "file_path" : "command",
                "read_file".equals(tool) ? "/tmp/pr-14599.diff" : "printf sentinel");
        savedDetails(tool, field, output, input);
    }

    private void savedDetails(String tool, String field, String output, JsonNode input) throws Exception {
        savedDetails(tool, input, JSON.createObjectNode().put(field, output));
    }

    private void savedDetails(String tool, JsonNode input, JsonNode result) throws Exception {
        savedDetails(tool, input, result, null, null);
    }

    private void savedDetails(String tool, JsonNode input, JsonNode result, JsonNode display, String displayCallId) throws Exception {
        String prompt = fixture.jdbc().queryForObject("SELECT prompt_id FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                String.class, "tenant-1", "session-1");
        var attributes = (com.fasterxml.jackson.databind.node.ObjectNode) JSON.readTree(fixture.jdbc().queryForObject(
                "SELECT attributes_json FROM ma_message WHERE item_id = ?", String.class, itemId));
        attributes.put("name", tool);
        fixture.jdbc().update("UPDATE ma_message SET attributes_json = ? WHERE item_id = ?", attributes.toString(), itemId);
        var call = JSON.createObjectNode().put("id", "model-1").put("name", tool).set("args", input);
        var response = JSON.createObjectNode().put("id", "model-1").put("name", tool)
                .set("response", result);
        var callRecord = JSON.createObjectNode().put("uuid", "details-call").put("daemonPromptId", prompt);
        callRecord.putObject("message").putArray("parts").addObject().set("functionCall", call);
        var resultRecord = JSON.createObjectNode().put("uuid", "details-result").put("daemonPromptId", prompt);
        resultRecord.putObject("message").putArray("parts").addObject().set("functionResponse", response);
        if (display != null) {
            resultRecord.putObject("toolCallResult").put("callId", displayCallId).set("resultDisplay", display);
        }
        String records = detailsEvent("assistant", callRecord) + "\n" + detailsEvent("tool_result", resultRecord);
        byte[] bytes = records.getBytes(StandardCharsets.UTF_8);
        fixture.jdbc().update("UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = ?, record_digest = ?",
                bytes, bytes.length, org.apache.commons.codec.digest.DigestUtils.sha256Hex(bytes));
    }

    // 【補足】ヘルパー: 会話記録 1 件を ma_resource に保存し、それを参照する message.committed イベント JSON（1 行）を返す。
    // 64KiB を超える場合は 60KiB ごとのパートに分割し、パート一覧（manifest）を別リソースとして保存する。
    private String detailsEvent(String role, JsonNode record) throws Exception {
        String id = record.path("uuid").asText();
        byte[] bytes = JSON.writeValueAsBytes(record);
        JsonNode ref;
        if (bytes.length > 64 * 1024) {
            var manifest = JSON.createObjectNode();
            var parts = manifest.putArray("parts");
            for (int offset = 0; offset < bytes.length; offset += 60 * 1024) {
                parts.add(detailsResource(id + "-" + offset, "managed-message-part",
                        java.util.Arrays.copyOfRange(bytes, offset, Math.min(offset + 60 * 1024, bytes.length))));
            }
            ref = detailsResource(id, "managed-message-chunks", JSON.writeValueAsBytes(manifest));
        } else {
            ref = detailsResource(id, "managed-message", bytes);
        }
        var event = JSON.createObjectNode().put("kind", "message.committed");
        event.putObject("sessionKey").put("tenantId", "tenant-1").put("workspaceId", "workspace-1").put("sessionId", "session-1");
        event.putObject("payload").put("role", role).put("messageId", id).set("contentRef", ref);
        return JSON.createObjectNode().set("managedSession", event).toString();
    }

    // 【補足】ヘルパー: バイト列を DB インライン（MYSQL_INLINE）のリソースとして SHA-256 付きで保存し、その参照（contentRef）を返す。
    private JsonNode detailsResource(String id, String kind, byte[] bytes) {
        String digest = org.apache.commons.codec.digest.DigestUtils.sha256Hex(bytes);
        fixture.jdbc().update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id,"
                        + " resource_id, kind, schema_version, byte_length, sha256, storage_kind, inline_bytes, state, gmt_create)"
                        + " VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'MYSQL_INLINE', ?, 'REFERENCED', 1)",
                "tenant-1", "workspace-1", "session-1",
                id, kind, bytes.length, digest, bytes);
        return JSON.createObjectNode().put("resourceId", id).put("kind", kind)
                .put("schemaVersion", 1).put("byteLength", bytes.length).put("digest", digest);
    }

    // 【補足】ワークスペースに紐付かない（unbound）セッションでは、成果物機能を capabilities で false と公開し、
    // 公開 API・Web Shell API のすべての成果物系ルートが artifact_not_found（404）になることを確認する。
    @Test
    void unboundReadableSessionHasNoArtifactCapabilityOrRoutes() throws Exception {
        fixture.jdbc().update("UPDATE ma_session SET workspace_id=NULL, workspace_generation=NULL, workspace_storage_id=NULL, cwd_relative=NULL, context_config_ref=NULL, context_revision=NULL, workspace_config_ref=NULL, workspace_policy_ref=NULL");
        assertThat(sessions.getPublicSession("tenant-1", "reader", "session-1").capabilities().artifacts()).isFalse();
        assertThat(sessions.getWebShellSession("tenant-1", "reader", "session-1").capabilities().artifacts()).isFalse();
        for (String path : new String[] {"/items/" + itemId + "/tool-result", "/artifacts",
                "/artifacts/" + stdout.path("id").asText(), "/artifacts/" + stdout.path("id").asText() + "/content"}) {
            mvc.perform(asReader(get(ROOT + path))).andExpect(status().isNotFound())
                    .andExpect(jsonPath("$.error.code").value("artifact_not_found"));
        }
        for (String route : new String[] {"tool-results/get", "artifacts/get", "artifacts/query"}) {
            var body = JSON.createObjectNode().put("sessionId", "session-1");
            if (route.equals("tool-results/get")) {
                body.put("itemId", itemId);
            } else if (route.equals("artifacts/get")) {
                body.put("artifactId", stdout.path("id").asText());
            }
            mvc.perform(asReader(post("/api/agent/web-shell/v1/" + route))
                    .contentType(MediaType.APPLICATION_JSON).content(body.toString()))
                    .andExpect(status().isNotFound()).andExpect(jsonPath("$.error.code").value("artifact_not_found"));
        }
    }

    // 【補足】中身の読み出し時に、成果物カタログの存在確認（reader.available）は 1 回だけ行い、
    // 権限ポリシー（readOriginal）は受付時とチャンク送出時の両方で（2 回以上）チェックされることを spy で確認する。
    // 読み出し途中で権限が剥奪された場合にも止められるようにするため。
    @Test
    void contentAdmissionChecksCatalogOnceAndChunkGuardsStillRun() throws Exception {
        var reader = org.mockito.Mockito.spy(fixture.reader());
        var policy = org.mockito.Mockito.spy(fixture.policy());
        var service = new ManagedArtifactService(sessions, fixture.results(), reader, policy, fixture.properties(),
                new JdbcManagedWorkspaceRegistry(fixture.jdbc()));
        var response = new org.springframework.mock.web.MockHttpServletResponse();
        service.content(new com.alibaba.qwen.code.managedagent.model.TenantContext("tenant-1", "reader"),
                "session-1", stdout.path("id").asText(), stdout.path("revision").asText(), "bytes=0-2", null, null, response);
        assertThat(response.getContentAsByteArray()).isEqualTo("abc".getBytes(StandardCharsets.UTF_8));
        org.mockito.Mockito.verify(reader, org.mockito.Mockito.times(1)).available(org.mockito.ArgumentMatchers.any());
        org.mockito.Mockito.verify(policy, org.mockito.Mockito.atLeast(2)).readOriginal("tenant-1", "reader", "workspace-1", "session-1");
    }

    // 【補足】成果物の読み出し可否が capabilities.artifacts として公開され、セッションが削除中になると false に変わること、
    // READER には sessionClose（セッション終了）権限が無いことを確認する。
    @Test
    void advertisesConfiguredArtifactReadsUntilSessionDeletion() {
        assertThat(sessions.getPublicSession("tenant-1", "reader", "session-1").capabilities().artifacts()).isTrue();
        assertThat(sessions.getWebShellSession("tenant-1", "reader", "session-1").capabilities().artifacts()).isTrue();
        assertThat(sessions.getPublicSession("tenant-1", "reader", "session-1").capabilities().sessionClose()).isFalse();
        assertThat(sessions.getWebShellSession("tenant-1", "reader", "session-1").capabilities().sessionClose()).isFalse();
        fixture.jdbc().update("UPDATE ma_session SET status = 'DELETING' WHERE session_id = 'session-1'");
        assertThat(sessions.getPublicSession("tenant-1", "reader", "session-1").capabilities().artifacts()).isFalse();
        assertThat(sessions.getWebShellSession("tenant-1", "reader", "session-1").capabilities().artifacts()).isFalse();
    }

    // 【補足】最も包括的なシナリオ。書き込み権を封印（seal）してセッションを CLOSED にした後でも、
    // コミット済みの元バイト列を読めることを確認する。
    // 1. tool-result: 実行・キャプチャ・配信状態が返り、内部識別子（publicationId, writerToken 等）は漏れない。
    // 2. artifacts 一覧: stdout/stderr の 2 件。
    // 3. content: Range で部分取得（206, Content-Range, Repr-Digest）、全体取得（200）、空の stderr（長さ 0）、
    //    If-Match 不一致は 412、範囲外は 416。nosniff や no-transform ヘッダーも検査。
    // 4. 読み出しで状態（SEALED）やイベント数が変化しない（読み取りは副作用なし）。
    // 5. 応答をまとめた JSON を、Web Shell クライアント側のテストが使うフィクスチャファイル
    //    （web-shell/client/components/managed/managed-tool-result.java-fixture.json）と比較し、
    //    Java サーバーと TypeScript クライアントの間で形式がずれていないことを保証する。
    //    システムプロパティ qwen.o3.fixture-output を指定すると、そのフィクスチャを再生成できる。
    @Test
    void exposesOriginalCommittedBytesAfterWriterSealAndSessionClose() throws Exception {
        new TransactionTemplate(fixture.manager()).executeWithoutResult(ignored ->
                com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(fixture.jdbc()).sealWriter("tenant-1", "session-1", "a".repeat(32),
                        new SealWriterRequest("workspace-1", "writer-1", 1)));
        assertThat(fixture.jdbc().queryForObject("SELECT state FROM ma_session_head", String.class))
                .isEqualTo("SEALED");
        assertThat(fixture.sessions().requireSession("tenant-1", "session-1").status()).isEqualTo("CLOSED");

        var result = mvc.perform(asReader(get(ROOT + "/items/" + itemId + "/tool-result")))
                .andExpect(status().isOk()).andExpect(header().string("Cache-Control", "private, no-store")).andExpect(jsonPath("$.result.turn_id").value("turn_public_1"))
                .andExpect(jsonPath("$.result.execution_status").value("success"))
                .andExpect(jsonPath("$.result.capture_status").value("complete"))
                .andExpect(jsonPath("$.result.delivery_status").value("committed"))
                .andExpect(jsonPath("$.access.can_read_content").value(true))
                .andExpect(response ->
                                        contract(
                                                "getToolResult",
                                                "ToolResultResponse", response.getResponse().getContentAsString()))
                .andReturn().getResponse().getContentAsString();
        assertThat(result).doesNotContain("publicationId", "manifestRef", "object_key", "writerToken", "runtime-call-1");
        var list = mvc.perform(asReader(get(ROOT + "/artifacts"))).andExpect(status().isOk()).andExpect(header().string("Cache-Control", "private, no-store"))
                .andExpect(jsonPath("$.data.length()").value(2))
                .andExpect(response ->
                                        contract(
                                                "listArtifacts",
                                                "PublicArtifactList", response.getResponse().getContentAsString()))
                .andReturn().getResponse().getContentAsString();
        mvc.perform(asReader(bytes(stdout)).header("Range", "bytes=1-2")
                        .header("If-Match", "\"" + stdout.path("sha256").asText() + "\""))
                .andExpect(status().isPartialContent()).andExpect(content().bytes(new byte[] {'b', 'c'}))
                .andExpect(header().string("Content-Range", "bytes 1-2/3"))
                .andExpect(header().string("Content-Length", "2"))
                .andExpect(header().string("Repr-Digest", reprDigest()))
                .andExpect(response -> binaryContract(response.getResponse()))
                .andExpect(header().string("X-Content-Type-Options", "nosniff"))
                .andExpect(header().string("Cache-Control", "private, no-store, no-transform"));
        mvc.perform(asReader(bytes(stdout))).andExpect(status().isOk())
                .andExpect(content().bytes("abc".getBytes(StandardCharsets.UTF_8)))
                .andExpect(header().string("Repr-Digest", reprDigest()))
                .andExpect(response -> binaryContract(response.getResponse()));
        mvc.perform(asReader(bytes(stderr))).andExpect(status().isOk()).andExpect(content().bytes(new byte[0]))
                .andExpect(header().string("Content-Length", "0"));
        mvc.perform(asReader(bytes(stdout)).header("If-Match", "\"outdated\""))
                .andExpect(status().isPreconditionFailed());
        mvc.perform(asReader(bytes(stdout)).header("Range", "bytes=3-"))
                .andExpect(status().isRequestedRangeNotSatisfiable()).andExpect(header().string("Content-Range", "bytes */3"));
        assertThat(fixture.jdbc().queryForObject("SELECT state FROM ma_session_head", String.class))
                .isEqualTo("SEALED");
        assertThat(fixture.sessions().findEvents("tenant-1", "session-1", 0, 100)).hasSize(1);

        var fixtureJson = JSON.createObjectNode();
        fixtureJson.set("toolResult", JSON.readTree(result));
        fixtureJson.set("artifactList", JSON.readTree(list));
        fixtureJson.set("transcript", JSON.valueToTree(sessions.transcript("tenant-1", "reader", "session-1", null, 100)));
        var events = fixture.sessions().findEvents("tenant-1", "session-1", 0, 100);
        fixtureJson.set("events", JSON.valueToTree(events.stream().map(event -> new WebShellEvent(
                event.schemaVersion(), event.projectionVersion(), event.sequence(), event.eventId(),
                event.sessionId(), event.turnId(), event.itemId(), event.contentPartId(), event.type(),
                event.createdAt(), event.data(), event.terminal())).toList()));
        String output = System.getProperty("qwen.o3.fixture-output");
        if (output != null) {
            Files.writeString(Path.of(output), JSON.writerWithDefaultPrettyPrinter().writeValueAsString(fixtureJson));
        }
        JsonNode committed =
                JSON.readTree(
                        Files.readString(
                                VerificationFixtures.moduleRoot().resolve("../web-shell/client/components/managed/managed-tool-result.java-fixture.json")));
        assertThat(JSON.readTree(normalizeTimes(fixtureJson).toString()))
                .isEqualTo(JSON.readTree(normalizeTimes(committed).toString()));
    }

    // 【補足】3 段階のアクセス制御を区別して確認する:
    // 1. 信頼できる actor（認証済み主体）が無い → 401 actor_required
    // 2. ワークスペース権限が無い・他テナント・別セッション → 404（ETag も返さず存在を隠す）
    // 3. 権限はあるが中身読み出しポリシーで不許可（metadata-reader）→ メタデータは 200、中身は 403
    //    （不正な Range ヘッダーよりも権限チェックが先に評価される）
    @Test
    void distinguishesTrustedActorWorkspaceGrantAndOriginalContentPolicy() throws Exception {
        mvc.perform(bytes(stdout).header(TenantContextFilter.HEADER, "tenant-1"))
                .andExpect(status().isUnauthorized()).andExpect(jsonPath("$.error.code").value("actor_required"));
        mvc.perform(asActor(bytes(stdout), "tenant-1", "no-grant"))
                .andExpect(status().isNotFound()).andExpect(header().doesNotExist("ETag"));
        mvc.perform(asActor(bytes(stdout), "other-tenant", "reader"))
                .andExpect(status().isNotFound());
        mvc.perform(asReader(get("/v1/agents/sessions/other-session/artifacts/" + stdout.path("id").asText())))
                .andExpect(status().isNotFound());
        mvc.perform(asActor(get(ROOT + "/artifacts/" + stdout.path("id").asText()), "tenant-1", "metadata-reader"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.access.can_read_content").value(false))
                .andExpect(response ->
                                contract(
                                        "getArtifact",
                                        "ArtifactResponse", response.getResponse().getContentAsString()));
        mvc.perform(asActor(bytes(stdout), "tenant-1", "metadata-reader").header("Range", "malformed"))
                .andExpect(status().isForbidden()).andExpect(jsonPath("$.error.code").value("artifact_content_forbidden"))
                .andExpect(header().doesNotExist("Content-Range"));
        fixture.jdbc().update("DELETE FROM ma_workspace_access WHERE actor_id = ?",
                "reader".getBytes(StandardCharsets.UTF_8));
        mvc.perform(asReader(bytes(stdout))).andExpect(status().isNotFound());
    }

    // 【補足】Web Shell 向けルート（POST + JSON）が公開 API と同じ保存データを返すこと、
    // 一覧のページング（limit=1 → nextCursor → 次ページ）で重複なく取得できることを確認する。
    @Test
    void webShellRoutesUseTheSameStoredResultsAndBoundedCursor() throws Exception {
        mvc.perform(asReader(post("/api/agent/web-shell/v1/tool-results/get"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(JSON.writeValueAsString(java.util.Map.of("sessionId", "session-1", "itemId", itemId))))
                .andExpect(status().isOk()).andExpect(jsonPath("$.result.item_id").value(itemId))
                .andExpect(response ->
                                contract(
                                        "getWebShellToolResult",
                                        "ToolResultResponse", response.getResponse().getContentAsString()));
        mvc.perform(asReader(post("/api/agent/web-shell/v1/artifacts/get"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(JSON.writeValueAsString(java.util.Map.of("sessionId", "session-1", "artifactId", stdout.path("id").asText()))))
                .andExpect(status().isOk()).andExpect(jsonPath("$.artifact.byte_length").value(3))
                .andExpect(response ->
                                contract(
                                        "getWebShellArtifact",
                                        "ArtifactResponse", response.getResponse().getContentAsString()));
        var first = mvc.perform(asReader(post("/api/agent/web-shell/v1/artifacts/query"))
                        .contentType(MediaType.APPLICATION_JSON).content("{\"sessionId\":\"session-1\",\"limit\":1}"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.hasMore").value(true))
                .andExpect(response ->
                                        contract(
                                                "queryWebShellArtifacts",
                                                "WebShellArtifactPage", response.getResponse().getContentAsString())).andReturn();
        JsonNode firstPage = JSON.readTree(first.getResponse().getContentAsString());
        var second = mvc.perform(asReader(post("/api/agent/web-shell/v1/artifacts/query"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(JSON.writeValueAsString(java.util.Map.of("sessionId", "session-1", "limit", 1,
                                "cursor", firstPage.path("nextCursor").asText()))))
                .andExpect(status().isOk()).andExpect(jsonPath("$.hasMore").value(false))
                .andExpect(response ->
                                        contract(
                                                "queryWebShellArtifacts",
                                                "WebShellArtifactPage", response.getResponse().getContentAsString())).andReturn();
        assertThat(JSON.readTree(second.getResponse().getContentAsString()).path("data").get(0).path("artifact").path("id"))
                .isNotEqualTo(firstPage.path("data").get(0).path("artifact").path("id"));
    }

    // 【補足】最初の投影（projection）前に出力が隔離（quarantine: 安全でない等の理由で中身を公開停止）された場合、
    // 実行結果の事実（成功・完了・コミット済み）は返すが、成果物・プレビューは空で、中身の読み出しも不可になることを確認する。
    @Test
    void quarantineBeforeFirstProjectionPreservesExecutionFactsWithoutContent() throws Exception {
        fixture = ToolPublicationStoreTest.quarantinedApiFixture();
        configureApi();
        mvc.perform(asReader(get(ROOT + "/items/" + itemId + "/tool-result")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.result.execution_status").value("success"))
                .andExpect(jsonPath("$.result.capture_status").value("complete"))
                .andExpect(jsonPath("$.result.delivery_status").value("committed"))
                .andExpect(jsonPath("$.result.artifacts").isEmpty())
                .andExpect(jsonPath("$.result.preview").doesNotExist())
                .andExpect(jsonPath("$.access.can_read_content").value(false));
        mvc.perform(asReader(get(ROOT + "/artifacts"))).andExpect(status().isOk()).andExpect(header().string("Cache-Control", "private, no-store"))
                .andExpect(jsonPath("$.data").isEmpty());
        assertThat(fixture.jdbc().queryForObject("SELECT is_quarantined FROM ma_output_capture", Boolean.class))
                .isTrue();
    }

    // 【補足】公開後に隔離されると、成果物は unavailable・中身は 503 になるが、実行結果は success のまま。
    // さらにセッションが削除中になると一覧・中身とも 404 になる。
    @Test
    void deletionAndQuarantineHideContentWithoutChangingExecutionFacts() throws Exception {
        fixture.jdbc().update("UPDATE ma_output_capture SET is_quarantined = TRUE WHERE publication_id = 'pub-1'");
        mvc.perform(asReader(get(ROOT + "/artifacts/" + stdout.path("id").asText())))
                .andExpect(status().isOk()).andExpect(jsonPath("$.artifact.availability").value("unavailable"))
                .andExpect(jsonPath("$.access.can_read_content").value(false));
        mvc.perform(asReader(bytes(stdout))).andExpect(status().isServiceUnavailable());
        mvc.perform(asReader(get(ROOT + "/items/" + itemId + "/tool-result")))
                .andExpect(status().isOk()).andExpect(jsonPath("$.result.execution_status").value("success"));
        fixture.jdbc().update("UPDATE ma_session SET status = 'DELETING' WHERE session_id = 'session-1'");
        mvc.perform(asReader(get(ROOT + "/artifacts"))).andExpect(status().isNotFound());
        mvc.perform(asReader(bytes(stdout))).andExpect(status().isNotFound());
    }

    // 【補足】入力検証のエラーコードが安定していること（クライアントがコードで分岐できるように）を確認する:
    // limit 範囲外 → invalid_limit、壊れたカーソルや他テナント用カーソル → invalid_cursor、
    // 不正な Range → invalid_range、複数範囲 → unsupported_range、revision 未指定 → revision_required。
    // カーソルは Base64URL の JSON で、テナント等を埋め込んで他テナントでの流用を防いでいる。
    @Test
    void rejectsInvalidCursorLimitsAndRangesWithStableCodes() throws Exception {
        for (String limit : new String[] {"0", "101"}) {
            mvc.perform(asReader(get(ROOT + "/artifacts").param("limit", limit)))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.error.code").value("invalid_limit"));
        }
        for (String cursor :
                new String[] {
                    "invalid",
                    Base64.getUrlEncoder()
                            .withoutPadding()
                            .encodeToString(
                                    JSON.createObjectNode()
                                            .put("v", 1)
                                            .put("tenant", "other-tenant")
                                            .put("session", "session-1")
                                            .put("watermark", 1)
                                            .put("before", 1)
                                            .put("id", stdout.path("id").asText())
                                            .toString()
                                            .getBytes(StandardCharsets.UTF_8))
                }) {
            mvc.perform(asReader(get(ROOT + "/artifacts").param("cursor", cursor)))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.error.code").value("invalid_cursor"));
        }
        for (String[] range :
                new String[][] {{"bad", "invalid_range"}, {"bytes=0-1,2-2", "unsupported_range"}}) {
            mvc.perform(asReader(bytes(stdout)).header("Range", range[0]))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.error.code").value(range[1]));
        }
        mvc.perform(asReader(get(ROOT + "/artifacts/" + stdout.path("id").asText() + "/content")))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("revision_required"));
    }

    // 【補足】HTTP の If-Range: 指定した ETag が一致すれば Range どおり部分応答（206）、
    // 一致しなければ（内容が変わった可能性があるので）全体を 200 で返す、という RFC 9110 の仕様どおりかを確認する。
    @Test
    void ifRangeUsesTheWholeRepresentationWhenItsValidatorDoesNotMatch() throws Exception {
        mvc.perform(
                        asReader(bytes(stdout))
                                .header("Range", "bytes=1-2")
                                .header("If-Range", "\"" + stdout.path("sha256").asText() + "\""))
                .andExpect(status().isPartialContent())
                .andExpect(content().bytes(new byte[] {'b', 'c'}));
        mvc.perform(
                        asReader(bytes(stdout))
                                .header("Range", "bytes=1-2")
                                .header("If-Range", "\"old\""))
                .andExpect(status().isOk())
                .andExpect(content().bytes("abc".getBytes(StandardCharsets.UTF_8)))
                .andExpect(header().doesNotExist("Content-Range"));
    }

    // 【補足】権限の無い actor や他テナントには、成果物の存在だけでなくセッションの存在も隠す（session_not_found）。
    @Test
    void hidesMetadataFromActorsWithoutGrantsAndAllWebBodyRoutesFromForeignTenants()
            throws Exception {
        for (String path :
                new String[] {
                    ROOT + "/items/" + itemId + "/tool-result",
                    ROOT + "/artifacts",
                    ROOT + "/artifacts/" + stdout.path("id").asText()
                }) {
            mvc.perform(asActor(get(path), "tenant-1", "no-grant"))
                    .andExpect(status().isNotFound())
                    .andExpect(jsonPath("$.error.code").value("session_not_found"));
        }
        for (String route : new String[] {"tool-results/get", "artifacts/get", "artifacts/query"}) {
            var body = JSON.createObjectNode().put("sessionId", "session-1");
            if (route.equals("tool-results/get")) {
                body.put("itemId", itemId);
            }
            if (route.equals("artifacts/get")) {
                body.put("artifactId", stdout.path("id").asText());
            }
            mvc.perform(
                            asActor(
                                            post("/api/agent/web-shell/v1/" + route),
                                            "other-tenant",
                                            "reader")
                                    .contentType(MediaType.APPLICATION_JSON)
                                    .content(body.toString()))
                    .andExpect(status().isNotFound())
                    .andExpect(jsonPath("$.error.code").value("session_not_found"));
        }
    }

    // 【補足】OpenAPI 定義側の検証: capture_scope / reason_code に未知の値を入れると、スキーマ検証でエラーになる
    // （列挙値が定義に明記されている）ことを確認する。
    @Test
    void contractRejectsUnknownCaptureScopesAndReasons() throws Exception {
        var result = fixture.results().findResult("tenant-1", "session-1", itemId).orElseThrow();
        var contract = OpenApiContract.load();
        for (String field : new String[] {"capture_scope", "reason_code"}) {
            var changed = result.deepCopy();
            ((com.fasterxml.jackson.databind.node.ObjectNode) changed).put(field, "unknown");
            assertThat(contract.validate("/components/schemas/PublicToolResult", changed)).isNotEmpty();
        }
    }

    // 【補足】中身の読み出し準備（lease 取得）中にセッションが削除された競合ケース。内部エラー
    // tool_output_session_retired（409）をそのまま返さず、外部には 404 として見せることを確認する（内部状態を漏らさない）。
    @Test
    void deletionDuringLeaseAdmissionPreservesPublicNotFound() {
        var reader = org.mockito.Mockito.spy(fixture.reader());
        org.mockito.Mockito.doAnswer(call -> {
            fixture.jdbc().update("UPDATE ma_session SET status = 'DELETED' WHERE session_id = 'session-1'");
            throw new com.alibaba.qwen.code.managedagent.exception.ManagedAgentException(409,
                    "tool_output_session_retired", "Retired during lease admission");
        }).when(reader).lease(org.mockito.ArgumentMatchers.any());
        var service = new ManagedArtifactService(sessions, fixture.results(), reader, fixture.policy(), fixture.properties(),
                new JdbcManagedWorkspaceRegistry(fixture.jdbc()));
        assertThatThrownBy(() -> service.content(new com.alibaba.qwen.code.managedagent.model.TenantContext("tenant-1", "reader"),
                "session-1", stdout.path("id").asText(), stdout.path("revision").asText(), null, null, null,
                new org.springframework.mock.web.MockHttpServletResponse()))
                .isInstanceOfSatisfying(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class,
                        error -> assertThat(error.getStatus()).isEqualTo(org.springframework.http.HttpStatus.NOT_FOUND.value()));
    }

    // 【補足】ヘルパー: 成果物の中身取得リクエスト（GET .../content?revision=...）を作る。revision は必須パラメータ。
    private static MockHttpServletRequestBuilder bytes(JsonNode artifact) {
        return get(ROOT + "/artifacts/" + artifact.path("id").asText() + "/content")
                .param("revision", artifact.path("revision").asText());
    }

    // 【補足】ヘルパー: OpenAPI 定義で operationId の 200 応答スキーマが期待のコンポーネントを参照していること、
    // 実際の JSON 応答がそのスキーマに適合することを検証する。
    private static void contract(String operationId, String component, String json)
            throws Exception {
        var contract = OpenApiContract.load();
        String response = contract.responsePointer(contract.operation(operationId), 200);
        String schema = response + "/content/application~1json/schema";
        assertThat(contract.node(schema).path("$ref").asText())
                .isEqualTo("#/components/schemas/" + component);
        assertThat(contract.validate(schema, JSON.readTree(json))).isEmpty();
    }

    // 【補足】ヘルパー: バイナリ応答が OpenAPI 定義の必須ヘッダー（ETag, Repr-Digest 等）を備えていることを検証する。
    // 206（部分応答）では Content-Range あり、200 では Content-Range なしで Connection: close になる。
    private static void binaryContract(
            org.springframework.mock.web.MockHttpServletResponse response) {
        var contract = OpenApiContract.load();
        String pointer =
                contract.responsePointer(
                        contract.operation("getArtifactContent"), response.getStatus());
        assertThat(
                        contract.node(pointer + "/content/application~1octet-stream/schema/format")
                                .asText())
                .isEqualTo("binary");
        for (String name :
                Set.of(
                        "ETag",
                        "Repr-Digest",
                        "Content-Length",
                        "Content-Disposition",
                        "Accept-Ranges",
                        "Cache-Control")) {
            assertThat(contract.node(pointer + "/headers/" + name).isMissingNode())
                    .as(name)
                    .isFalse();
            assertThat(response.getHeader(name)).as(name).isNotBlank();
        }
        assertThat(contract.node(pointer + "/headers/Content-Range").isMissingNode())
                .isEqualTo(response.getStatus() == 200);
        if (response.getStatus() == 206) {
            assertThat(response.getHeader("Content-Range")).isNotBlank();
            assertThat(response.getHeader("Connection")).isNull();
        } else {
            assertThat(response.getHeader("Content-Range")).isNull();
            assertThat(response.getHeader("Connection")).isEqualTo("close");
        }
    }

    // 【補足】"abc" の SHA-256 を RFC 9530 の Repr-Digest ヘッダー形式（sha-256=:Base64:）で返す。
    private static String reprDigest() throws Exception {
        return "sha-256=:"
                + Base64.getEncoder()
                        .encodeToString(
                                MessageDigest.getInstance("SHA-256")
                                        .digest("abc".getBytes(StandardCharsets.UTF_8)))
                + ":";
    }

    // 【補足】フィクスチャ比較用に、毎回変わる時刻とイベント ID を固定値に置き換える（再帰的に JSON 全体を走査）。
    private static JsonNode normalizeTimes(JsonNode value) {
        JsonNode copy = value.deepCopy();
        if (copy.isObject()) {
            for (var field : copy.properties()) {
                if (Set.of("created_at", "createdAt", "updatedAt").contains(field.getKey())) {
                    ((com.fasterxml.jackson.databind.node.ObjectNode) copy).put(field.getKey(), 0);
                } else if ("eventId".equals(field.getKey())) {
                    assertThat(field.getValue().asText()).matches("evt_[0-9a-f]{32}");
                    ((com.fasterxml.jackson.databind.node.ObjectNode) copy)
                            .put(field.getKey(), "evt_fixture");
                } else {
                    ((com.fasterxml.jackson.databind.node.ObjectNode) copy)
                            .set(field.getKey(), normalizeTimes(field.getValue()));
                }
            }
        } else if (copy.isArray()) {
            for (int index = 0; index < copy.size(); index++) {
                ((com.fasterxml.jackson.databind.node.ArrayNode) copy)
                        .set(index, normalizeTimes(copy.get(index)));
            }
        }
        return copy;
    }

    // 【補足】ヘルパー: tenant-1 の reader（中身まで読める権限）としてリクエストする。
    private static MockHttpServletRequestBuilder asReader(MockHttpServletRequestBuilder request) {
        return asActor(request, "tenant-1", "reader");
    }

    // 【補足】ヘルパー: テナントヘッダーと認証済み actor（Principal）を付ける。
    private static MockHttpServletRequestBuilder asActor(MockHttpServletRequestBuilder request, String tenant, String actor) {
        return request.header(TenantContextFilter.HEADER, tenant).principal(new AuthenticatedTenantActor() {
            public String getName() { return actor; }
            public String tenantId() { return tenant; }
            public String actorId() { return actor; }
        });
    }
}
