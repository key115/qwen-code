package com.alibaba.qwen.code.managedagent.contracts.persistence;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.nio.charset.StandardCharsets;

import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: ManagedHostedRecoveryRecords（contracts/persistence）の検証ロジックをテストする。
// Hosted（サーバー管理下）で動くエージェントのターンを、サーバー再起動や中断の後に「続きから再開」するための
// 内部レコード（Session Store にリソースとして保存される JSON）を検証する。主な種類:
//   - hosted-approval-continuation: ツール実行の承認待ちなどで止まったターンの継続情報（どのツール呼び出しを、
//     どのランタイムで、どの定義で再開するか）
//   - hosted-turn-cleanup: ターン終了後に必要な後片付けの記述子
//   - hosted-model-request: 再送可能なモデル（LLM）呼び出しの準備済みリクエスト
// レコードは他のリソース（定義・ルートスナップショット・ツール入力など）を resourceId + kind + バイト長 + ダイジェストの
// 型付き参照で指し、validateResource() は参照先まで（閉包 closure）たどって整合性を確認する。
// 再開時に誤ったセッション・ツール・ランタイムで処理を続けるのは危険なので、余計なフィールドや型の自動変換、
// 他スコープの値をすべて拒否する。ヘルパー stored() / reference() でリソースとその参照を作る。
class ManagedHostedRecoveryRecordsTest {
    private final ObjectMapper json = new ObjectMapper();

    // 【補足】メモリ系ツール（context_search など）の承認継続は、ランタイム（runtime: null）無しでも受理されることを検証する
    // （ワークスペースの実行環境を必要としないツールのため）。一方で次は拒否する:
    //   - prepareKey が別プロンプトのもの → "correlation"（呼び出しとの対応付けが崩れる）
    //   - ツール名がシェル実行など別のツール → "another tool"（ランタイム無しで実行環境が要るツールを再開させない）
    //   - runtime キー自体が無い → "exactly"（キーは null でも明示的に存在しなければならない）
    @ParameterizedTest
    @ValueSource(strings = {"context_search", "context_remember", "context_get", "context_forget"})
    void acceptsMemoryContinuationWithoutRuntimeAndRejectsOtherTools(String tool) {
        var resources = new java.util.HashMap<String, ManagedSessionStoreModels.StoredResource>();
        for (var entry : java.util.Map.of("definition", "managed-definition", "root", "managed-root",
                "assistant", "managed-message", "input", "managed-tool-input", "tool", "managed-tool-definition").entrySet()) {
            resources.put(entry.getKey(), stored(entry.getKey(), entry.getValue(), json.createObjectNode()));
        }
        ObjectNode body = json.createObjectNode().put("v", 1).put("promptId", "prompt").putNull("runtime")
                .put("batchId", "batch").put("model", "fixture").put("round", 0)
                .put("stage", "final").put("approvalOrdinal", 0).putNull("actionId");
        body.putObject("sessionKey").put("tenantId", "tenant").put("workspaceId", "workspace").put("sessionId", "session");
        body.putObject("sourceActivation").put("activationId", "activation").put("epoch", 1);
        body.set("definitionRef", reference(resources.get("definition")));
        body.set("rootSnapshotRef", reference(resources.get("root")));
        body.set("assistantRef", reference(resources.get("assistant")));
        ObjectNode call = body.putArray("calls").addObject().put("runtimeCallId", "call")
                .put("requestDigest", "a".repeat(64)).put("argsDigest", "sha256:" + "a".repeat(64))
                .put("prepareKey", "prompt:call").put("partIndex", 0).putNull("refusal").putNull("actionId");
        call.putObject("call").put("name", tool).put("callId", "call").putObject("args");
        call.putObject("prepareReference").put("sessionId", "prompt").put("promptId", "prompt")
                .put("callId", "call").put("argsDigest", "a".repeat(64));
        call.set("inputRef", reference(resources.get("input")));
        call.set("definitionRef", reference(resources.get("tool")));
        org.assertj.core.api.ThrowableAssert.ThrowingCallable validate = () ->
                ManagedHostedRecoveryRecords.validateResource(stored("continuation", "hosted-approval-continuation", body),
                        "tenant", "workspace", "session", resources::get);
        assertThatCode(validate).doesNotThrowAnyException();
        call.put("prepareKey", "foreign:call");
        assertThatThrownBy(validate).hasMessageContaining("correlation");
        call.put("prepareKey", "prompt:call");
        ((ObjectNode) call.get("call")).put("name", "run_shell_command");
        assertThatThrownBy(validate).hasMessageContaining("another tool");
        ((ObjectNode) call.get("call")).put("name", tool);
        body.remove("runtime");
        assertThatThrownBy(validate).hasMessageContaining("exactly");
    }

    // 【補足】妥当なターン後片付け記述子（cleanup）の本文を作るヘルパー。プロンプト ID、ランタイムセッション ID、
    // バインディング ID、世代番号（文字列で持つ long）、ファイル履歴のターン ID とセッションキーを持つ。
    private ObjectNode cleanup() {
        ObjectNode body = json.createObjectNode().put("v", 1).put("promptId", "prompt")
                .put("runtimeSessionId", "prompt").put("bindingId", "binding")
                .put("generation", "1").put("workspaceGeneration", "1").put("fileHistoryTurnId", "prompt");
        body.putObject("sessionKey").put("tenantId", "tenant").put("workspaceId", "workspace").put("sessionId", "session");
        return body;
    }

    // 【補足】本文を指定 kind のリソースとして validateResource() にかけるヘルパー。
    // cleanup 記述子は他のリソースを参照しないので、参照先の読み込みが呼ばれたら AssertionError にする。
    private void validate(String kind, ObjectNode body) {
        byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
        ManagedHostedRecoveryRecords.validateResource(new ManagedSessionStoreModels.StoredResource(
                "resource", kind, 1, bytes.length, "a".repeat(64), bytes), "tenant", "workspace", "session",
                id -> { throw new AssertionError("No nested resource belongs to this cleanup descriptor"); });
    }

    // 【補足】どの種類のレコードも必須キーが欠けていれば拒否し（全 KINDS でループ）、
    // 未知のキーがあっても拒否する（閉じた形式 closed envelope）ことを検証する。完全な cleanup は受理される。
    @Test
    void requiresCompleteClosedRecoveryEnvelopes() {
        for (String kind : ManagedHostedRecoveryRecords.KINDS) {
            ObjectNode incomplete = cleanup();
            incomplete.remove("bindingId");
            assertThatThrownBy(() -> validate(kind, incomplete)).isInstanceOf(RuntimeException.class);
        }
        ObjectNode extra = cleanup().put("unexpected", true);
        assertThatThrownBy(() -> validate("hosted-turn-cleanup", extra)).isInstanceOf(RuntimeException.class);
        assertThatCode(() -> validate("hosted-turn-cleanup", cleanup())).doesNotThrowAnyException();
    }

    // 【補足】次を拒否することを検証する: バージョン v が文字列 "1" や小数 1.5（型の自動変換を許さない）、
    // 別セッションのセッションキー、プロンプト ID と対応しないランタイムセッション ID（所有者違い）、
    // long の範囲を超える世代番号（9223372036854775808 = Long.MAX_VALUE + 1）。
    @Test
    void rejectsCoercedVersionsForeignScopesAndWrongOwners() {
        assertThatThrownBy(() -> validate("hosted-turn-cleanup", cleanup().put("v", "1"))).isInstanceOf(RuntimeException.class);
        assertThatThrownBy(() -> validate("hosted-turn-cleanup", cleanup().put("v", 1.5))).isInstanceOf(RuntimeException.class);
        ObjectNode foreign = cleanup();
        ((ObjectNode) foreign.get("sessionKey")).put("sessionId", "foreign");
        assertThatThrownBy(() -> validate("hosted-turn-cleanup", foreign)).isInstanceOf(RuntimeException.class);
        assertThatThrownBy(() -> validate("hosted-turn-cleanup", cleanup().put("runtimeSessionId", "other"))).isInstanceOf(RuntimeException.class);
        assertThatThrownBy(() -> validate("hosted-turn-cleanup", cleanup().put("generation", "9223372036854775808"))).isInstanceOf(RuntimeException.class);
    }

    // 【補足】参照自体の形式（必須項目の欠落、未対応の schemaVersion）は、ストレージから読む前に検証して拒否することを検証する。
    // 読み込み関数が呼ばれたら AssertionError になるようにして「ストレージに到達していない」ことを確かめている。
    @Test
    void validatesTypedReferencesBeforeResolvingThem() {
        var partial = json.createObjectNode().put("resourceId", "missing").put("kind", "hosted-model-request");
        assertThatThrownBy(() -> ManagedHostedRecoveryRecords.reference(partial, "hosted-model-request", "tenant", "workspace", "session",
                id -> {
                    throw new AssertionError("Malformed ref reached storage");
                })).isInstanceOf(RuntimeException.class);
        var ref = partial.put("schemaVersion", 2).put("byteLength", 2).put("digest", "a".repeat(64));
        assertThatThrownBy(() -> ManagedHostedRecoveryRecords.reference(ref, "hosted-model-request", "tenant", "workspace", "session",
                id -> {
                    throw new AssertionError("Unsupported ref reached storage");
                })).isInstanceOf(RuntimeException.class);
    }

    // 【補足】起床（wake）で始まったターン（プロンプト ID "monitor:wake:run"）では、ランタイムセッション ID が
    // "wake-" + プロンプト ID の SHA-256 という正規形でなければならないことを検証する（プロンプト ID そのままは拒否）。
    @Test
    void acceptsCanonicalWakeRuntimeOwner() {
        String prompt = "monitor:wake:run";
        ObjectNode body = cleanup().put("promptId", prompt).put("fileHistoryTurnId", prompt)
                .put("runtimeSessionId", "wake-" + ToolPublicationContract.sha256(prompt.getBytes(StandardCharsets.UTF_8)));
        assertThatCode(() -> validate("hosted-turn-cleanup", body)).doesNotThrowAnyException();
        assertThatThrownBy(() -> validate("hosted-turn-cleanup", body.put("runtimeSessionId", prompt)))
                .isInstanceOf(RuntimeException.class);
    }

    // 【補足】ユーザーへの質問ツール（ask_user_question）の継続は、プロバイダー指定（provisionerKind）無しの旧形式でも、
    // local-process を固定（pin）した形式でも受理されること、通常ツール（read_file）も受理されることを検証する。
    @Test
    void acceptsLegacyQuestionsAndLocalQuestionProviderPins() {
        ObjectNode body = nativeContinuation("ask_user_question");
        assertThatCode(() -> validateNativeContinuation(body)).doesNotThrowAnyException();
        ((ObjectNode) body.get("runtime")).put("provisionerKind", "local-process");
        assertThatCode(() -> validateNativeContinuation(body)).doesNotThrowAnyException();
        assertThatCode(() -> validateNativeContinuation(nativeContinuation("read_file"))).doesNotThrowAnyException();
    }

    // 【補足】拡張コンポーネント用・MCP 用の永続的なランタイム所有者（"<接頭辞>" + 64 桁の 16 進）では、
    // フック結果（hookResults: PreToolUse → PermissionRequest の順のフック実行結果のダイジェスト）を持てることを検証する。
    // 同じイベントの重複（順序違反）、不正なダイジェスト、複数のツール呼び出しにまたがるフック結果は拒否される。
    @ParameterizedTest
    @ValueSource(strings = {"extensions-components-", "mcp-"})
    void acceptsDurableRuntimeOwnersWithHookResults(String prefix) {
        ObjectNode body = nativeContinuation("read_file");
        setNativeRuntimeOwner(body, prefix + "a".repeat(64));
        ObjectNode call = (ObjectNode) body.path("calls").get(0);
        var results = call.putArray("hookResults");
        results.addObject().put("event", "PreToolUse").put("resultDigest", "b".repeat(64));
        results.addObject().put("event", "PermissionRequest").put("resultDigest", "c".repeat(64));
        assertThatCode(() -> validateNativeContinuation(body)).doesNotThrowAnyException();

        results.add(results.get(0).deepCopy());
        assertThatThrownBy(() -> validateNativeContinuation(body)).hasMessageContaining("Hook result order");
        results.remove(2);
        ((ObjectNode) results.get(0)).put("resultDigest", "invalid");
        assertThatThrownBy(() -> validateNativeContinuation(body)).hasMessageContaining("Hook result digest");
        ((ObjectNode) results.get(0)).put("resultDigest", "b".repeat(64));
        ((com.fasterxml.jackson.databind.node.ArrayNode) body.get("calls"))
                .add(nativeContinuation("read_file").path("calls").get(0));
        assertThatThrownBy(() -> validateNativeContinuation(body)).hasMessageContaining("Hook results");
    }

    // 【補足】ランタイム所有者と準備キー（prepareKey = "<ランタイムセッション ID>:<呼び出し ID>"）の整合性を検証する:
    //   - MCP ツールを永続的な所有者 ID で再開するのは OK、prepareKey がずれていれば "Runtime correlation" で拒否
    //   - 形式が不正な所有者 ID、フック結果を持つのにアクティベーション単位（非永続）の所有者、
    //     質問ツールを local-process 固定と MCP 所有者の組み合わせで再開しようとする場合は "Runtime owner" で拒否
    @Test
    void enforcesDurableNativeOwnerAndPrepareCorrelation() {
        ObjectNode body = nativeContinuation("mcp_" + "a".repeat(32));
        String owner = "mcp-" + "1".repeat(64);
        setNativeRuntimeOwner(body, owner);
        assertThatCode(() -> validateNativeContinuation(body)).doesNotThrowAnyException();
        ObjectNode call = (ObjectNode) body.path("calls").get(0);
        call.put("prepareKey", "different:call");
        assertThatThrownBy(() -> validateNativeContinuation(body)).hasMessageContaining("Runtime correlation");
        setNativeRuntimeOwner(body, "mcp-not-a-durable-id");
        assertThatThrownBy(() -> validateNativeContinuation(body)).hasMessageContaining("Runtime owner");

        ObjectNode activationScoped = nativeContinuation("read_file");
        ((ObjectNode) activationScoped.path("calls").get(0)).putArray("hookResults");
        assertThatThrownBy(() -> validateNativeContinuation(activationScoped)).hasMessageContaining("Runtime owner");

        ObjectNode question = nativeContinuation("ask_user_question");
        setNativeRuntimeOwner(question, owner);
        ((ObjectNode) question.get("runtime")).put("provisionerKind", "local-process");
        assertThatThrownBy(() -> validateNativeContinuation(question)).hasMessageContaining("Runtime owner");
    }

    // 【補足】シェル実行（run_shell_command）の継続では、ツール公開 ID（publicationId: 出力を公開ストレージへ保存するときの ID）の
    // 有無が、固定された定義と一致しなければならないことを検証する。
    //   - 定義に captureBytes がある（公開あり）→ publicationId が必須
    //   - 定義に captureBytes が無い（公開なし）→ publicationId は null 必須
    // 逆の組み合わせやキー自体の欠落は "publication identity" で拒否される。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void validatesVersionZeroShellIdentityAgainstPinnedDefinition(boolean publicationLane) {
        String publicationId = "01234567-89ab-cdef-0123-456789abcdef";
        ObjectNode body = nativeContinuation("run_shell_command");
        ObjectNode definition = json.createObjectNode().put("toolProfile", "hosted-workspace-shell/1");
        ObjectNode call = (ObjectNode) body.path("calls").get(0);
        if (publicationLane) {
            definition.put("captureBytes", 1024);
            call.put("publicationId", publicationId);
        } else {
            call.putNull("publicationId");
        }
        assertThatCode(() -> validateNativeContinuation(body, definition)).doesNotThrowAnyException();

        if (publicationLane) {
            call.putNull("publicationId");
        } else {
            call.put("publicationId", publicationId);
        }
        assertThatThrownBy(() -> validateNativeContinuation(body, definition)).hasMessageContaining("publication identity");
        call.remove("publicationId");
        assertThatThrownBy(() -> validateNativeContinuation(body, definition)).hasMessageContaining("publication identity");
    }

    // 【補足】publicationId キーを持てるのは、ツールプロファイルが公開シェル（hosted-workspace-shell）で、
    // かつツールがシェル実行の場合だけであることを検証する（ファイル系プロファイルや read_file では拒否）。
    @Test
    void requiresPublicShellProfileAndToolForPublicationIdentity() {
        ObjectNode definition = json.createObjectNode().put("toolProfile", "hosted-workspace-files/1");
        ObjectNode body = nativeContinuation("run_shell_command");
        ObjectNode call = (ObjectNode) body.path("calls").get(0);
        call.putNull("publicationId");
        assertThatThrownBy(() -> validateNativeContinuation(body, definition)).hasMessageContaining("public Shell profile");

        definition.put("toolProfile", "hosted-workspace-shell/1");
        ((ObjectNode) call.get("call")).put("name", "read_file");
        assertThatThrownBy(() -> validateNativeContinuation(body, definition)).hasMessageContaining("publication identity");
    }

    // 【補足】質問ツールの継続で固定できるプロバイダーは local-process だけで、それ以外（SSH、外部、static、空、似た名前）は拒否することを検証する。
    @ParameterizedTest
    @ValueSource(strings = {"ssh-process", "external-workspace", "static", "", "local-process-extra"})
    void rejectsUnsupportedNativeQuestionProviders(String provider) {
        ObjectNode body = nativeContinuation("ask_user_question");
        ((ObjectNode) body.get("runtime")).put("provisionerKind", provider);
        assertThatThrownBy(() -> validateNativeContinuation(body)).isInstanceOf(RuntimeException.class);
    }

    // 【補足】プロバイダー固定（provisionerKind）は「質問ツールの呼び出しが 1 つだけ」の継続でのみ使えることを検証する:
    //   - 値が null・真偽値、runtime に未知のキー → 拒否
    //   - 通常ツール（read_file）だけ、質問 + 通常ツールの混在、拡張コマンドの手順（commandStep）付き → 拒否
    @Test
    void requiresProviderPinsToNameOnlyOneNativeQuestion() {
        ObjectNode invalidType = nativeContinuation("ask_user_question");
        ObjectNode runtime = (ObjectNode) invalidType.get("runtime");
        runtime.putNull("provisionerKind");
        assertThatThrownBy(() -> validateNativeContinuation(invalidType)).isInstanceOf(RuntimeException.class);
        runtime.put("provisionerKind", true);
        assertThatThrownBy(() -> validateNativeContinuation(invalidType)).isInstanceOf(RuntimeException.class);
        runtime.put("provisionerKind", "local-process").put("unexpected", true);
        assertThatThrownBy(() -> validateNativeContinuation(invalidType)).isInstanceOf(RuntimeException.class);

        ObjectNode ordinary = nativeContinuation("read_file");
        ((ObjectNode) ordinary.get("runtime")).put("provisionerKind", "local-process");
        assertThatThrownBy(() -> validateNativeContinuation(ordinary)).isInstanceOf(RuntimeException.class)
                .hasMessageContaining("Native Runtime provider pin requires a single question.");

        ObjectNode mixed = nativeContinuation("ask_user_question");
        ((ObjectNode) mixed.get("runtime")).put("provisionerKind", "local-process");
        ((com.fasterxml.jackson.databind.node.ArrayNode) mixed.get("calls"))
                .add(nativeContinuation("read_file").get("calls").get(0));
        assertThatThrownBy(() -> validateNativeContinuation(mixed)).isInstanceOf(RuntimeException.class)
                .hasMessageContaining("Native Runtime provider pin requires a single question.");

        ObjectNode command = nativeContinuation("ask_user_question");
        ((ObjectNode) command.get("runtime")).put("provisionerKind", "local-process");
        command.putObject("commandStep").put("toolStageId", "stage").put("toolName", "shell")
                .put("configRevision", 1).set("inputRef", reference(stored("command", "managed-extension-command-input", json.createObjectNode())));
        assertThatThrownBy(() -> validateNativeContinuation(command)).isInstanceOf(RuntimeException.class)
                .hasMessageContaining("Native Runtime provider pin requires a single question.");
    }

    // 【補足】ランタイム付き（native）の承認継続レコードを、指定ツールの呼び出し 1 件で作るヘルパー。
    // ランタイムセッション ID は "prompt"（アクティベーション単位の所有者）で、prepareKey も "prompt:call" と対応している。
    private ObjectNode nativeContinuation(String toolName) {
        ObjectNode body = json.createObjectNode().put("v", 1).put("promptId", "prompt")
                .put("batchId", "batch").put("model", "model").put("round", 0).put("stage", "approval")
                .put("approvalOrdinal", 0).put("actionId", "action");
        body.set("sessionKey", cleanup().get("sessionKey"));
        body.putObject("sourceActivation").put("activationId", "activation").put("epoch", 1);
        body.putObject("runtime").put("runtimeSessionId", "prompt").put("bindingId", "binding")
                .put("generation", "1").put("workspaceGeneration", "1");
        body.set("definitionRef", reference(stored("definition", "managed-definition", json.createObjectNode())));
        body.set("rootSnapshotRef", reference(stored("root", "managed-root", json.createObjectNode())));
        body.set("assistantRef", reference(stored("assistant", "managed-message", json.createObjectNode())));
        ObjectNode call = body.putArray("calls").addObject().put("runtimeCallId", "call")
                .put("requestDigest", "sha256:" + "a".repeat(64)).put("argsDigest", "sha256:" + "b".repeat(64))
                .put("prepareKey", "prompt:call").put("partIndex", 0).putNull("refusal").put("actionId", "action");
        call.putObject("call").put("name", toolName).put("callId", "call").put("prompt_id", "prompt");
        call.putObject("prepareReference").put("sessionId", "prompt").put("promptId", "prompt")
                .put("callId", "call").put("argsDigest", "sha256:" + "a".repeat(64));
        call.set("inputRef", reference(stored("input", "managed-tool-input", json.createObjectNode())));
        call.set("definitionRef", reference(stored("tool", "managed-tool-definition", json.createObjectNode())));
        return body;
    }

    // 【補足】ランタイム所有者を差し替えるヘルパー。整合性を保つため、prepareKey と prepareReference.sessionId も同時に更新する。
    private static void setNativeRuntimeOwner(ObjectNode body, String runtimeSessionId) {
        ((ObjectNode) body.get("runtime")).put("runtimeSessionId", runtimeSessionId);
        ObjectNode call = (ObjectNode) body.path("calls").get(0);
        call.put("prepareKey", runtimeSessionId + ":" + call.path("runtimeCallId").asText());
        ((ObjectNode) call.get("prepareReference")).put("sessionId", runtimeSessionId);
    }

    private void validateNativeContinuation(ObjectNode body) {
        validateNativeContinuation(body, json.createObjectNode());
    }

    // 【補足】継続レコードを検証するヘルパー。固定する定義（pinnedDefinition）の本文から定義リソースを作って参照を張り直し、
    // 参照先の読み込みでは定義以外のリソースを kind に合わせた空 JSON として返す。
    private void validateNativeContinuation(ObjectNode body, ObjectNode pinnedDefinition) {
        var definition = stored("definition", "managed-definition", pinnedDefinition);
        body.set("definitionRef", reference(definition));
        var kinds = java.util.Map.of("definition", "managed-definition", "root", "managed-root",
                "assistant", "managed-message", "input", "managed-tool-input", "tool", "managed-tool-definition");
        ManagedHostedRecoveryRecords.validateResource(stored("continuation", "hosted-approval-continuation", body),
                "tenant", "workspace", "session",
                id -> id.equals("definition") ? definition : stored(id, kinds.get(id), json.createObjectNode()));
    }

    // 【補足】複数のルート（ここでは 12 個の managed-action-options）が同じ入れ子リソースを参照する場合、
    // 検証済みメモ（seen）を共有してストレージ読み込みは 1 回で済むことを検証する（性能のための最適化）。
    // ただしメモ済みでも、同じ ID なのにダイジェストが異なる参照は矛盾として拒否する（読み込みは増えない）。
    @ParameterizedTest
    @ValueSource(ints = {3, 4})
    void sharesClosureMemoAcrossRootsAndStillRejectsConflictingMetadata(int version) {
        byte[] bytes = "{}".getBytes(StandardCharsets.UTF_8);
        var nested = new ManagedSessionStoreModels.StoredResource("shared", "managed-definition", 1,
                bytes.length, "a".repeat(64), bytes);
        var ref = json.createObjectNode().put("resourceId", "shared").put("kind", nested.kind())
                .put("schemaVersion", 1).put("byteLength", bytes.length).put("digest", nested.digest());
        var seen = new java.util.HashMap<String, com.fasterxml.jackson.databind.JsonNode>();
        var reads = new java.util.concurrent.atomic.AtomicInteger();
        java.util.function.Function<String, ManagedSessionStoreModels.StoredResource> reader = id -> {
            reads.incrementAndGet();
            return nested;
        };
        for (int i = 0; i < 12; i++) {
            ObjectNode rootBody = json.createObjectNode().put("v", version);
            rootBody.set("definitionRef", ref);
            rootBody.set("continuationRef", ref);
            byte[] root = rootBody.toString().getBytes(StandardCharsets.UTF_8);
            ManagedHostedRecoveryRecords.validateResource(new ManagedSessionStoreModels.StoredResource(
                    "root-" + i, "managed-action-options", 1, root.length, "b".repeat(64), root),
                    "tenant", "workspace", "session", reader, seen);
        }
        org.assertj.core.api.Assertions.assertThat(reads.get()).isEqualTo(1);
        assertThatThrownBy(() -> ManagedHostedRecoveryRecords.reference(ref.deepCopy().put("digest", "c".repeat(64)),
                "managed-definition", "tenant", "workspace", "session", reader, seen))
                .isInstanceOf(RuntimeException.class);
        org.assertj.core.api.Assertions.assertThat(reads.get()).isEqualTo(1);
    }

    // 【補足】定義リソースの中の agentDefinition.skillsRef（スキル一覧リソースへの参照）まで閉包としてたどることを検証する:
    // スキル一覧が読めれば OK、読めなければその例外が伝わり、メタデータ（ダイジェスト）が参照と食い違えば
    // "Hosted nested resource conflicts" で拒否される。
    @Test
    void validatesAgentSkillReferencesInsideTheManagedDefinitionClosure() {
        byte[] bytes = "[{\"name\":\"review\",\"description\":\"Review\",\"body\":\"Read the diff.\"}]"
                .getBytes(StandardCharsets.UTF_8);
        var skills = new ManagedSessionStoreModels.StoredResource("skills", "managed-agent-skills", 1,
                bytes.length, ToolPublicationContract.sha256(bytes), bytes);
        ObjectNode agent = json.createObjectNode();
        agent.set("skillsRef", reference(skills));
        ObjectNode body = json.createObjectNode();
        body.set("agentDefinition", agent);
        var definition = stored("definition", "managed-definition", body);
        var ref = reference(definition);
        java.util.function.Function<String, ManagedSessionStoreModels.StoredResource> reader = id -> {
            if (id.equals(definition.resourceId())) {
                return definition;
            }
            if (id.equals(skills.resourceId())) {
                return skills;
            }
            throw new IllegalStateException("Missing nested resource");
        };
        assertThatCode(() -> ManagedHostedRecoveryRecords.reference(ref, "managed-definition",
                "tenant", "workspace", "session", reader)).doesNotThrowAnyException();
        assertThatThrownBy(() -> ManagedHostedRecoveryRecords.reference(ref, "managed-definition",
                "tenant", "workspace", "session", id -> {
                    if (id.equals(definition.resourceId())) {
                        return definition;
                    }
                    throw new IllegalStateException("Missing skills");
                })).hasMessageContaining("Missing skills");
        assertThatThrownBy(() -> ManagedHostedRecoveryRecords.reference(ref, "managed-definition",
                "tenant", "workspace", "session", id -> id.equals(definition.resourceId()) ? definition
                        : new ManagedSessionStoreModels.StoredResource("skills", skills.kind(), 1,
                                skills.byteLength(), "0".repeat(64), bytes)))
                .hasMessageContaining("Hosted nested resource conflicts");
    }

    // 【補足】後片付けイベント（hosted.cleanup）の cleanupId を検証する。プロンプト ID が最大長（512 文字）の場合、
    // "hosted-cleanup:<prompt>:<prompt>" をそのまま ID にすると 512 UTF-8 バイトの上限を超えるので、
    // その SHA-256 ダイジェストを使った "hosted-cleanup:<ダイジェスト>" 形式を受理し（owed / confirmed の両状態）、
    // 上限を超える生の形式は "512 UTF-8 bytes" で拒否することを確認する。
    @Test
    void acceptsDigestCleanupIdentityForTheMaximumStablePrompt() {
        String prompt = "a".repeat(512);
        String original = "hosted-cleanup:" + prompt + ":" + prompt;
        String cleanupId = "hosted-cleanup:" + ToolPublicationContract.sha256(original.getBytes(StandardCharsets.UTF_8));
        ObjectNode body = cleanup().put("promptId", prompt).put("runtimeSessionId", prompt).put("fileHistoryTurnId", prompt);
        var resource = stored("cleanup", "hosted-turn-cleanup", body);
        ObjectNode payload = json.createObjectNode().put("cleanupId", cleanupId).put("state", "owed");
        payload.set("descriptorRef", reference(resource));
        for (String state : java.util.List.of("owed", "confirmed")) {
            payload.put("state", state);
            assertThatCode(() -> ManagedHostedRecoveryRecords.validateEvent("hosted.cleanup", payload,
                    "tenant", "workspace", "session", id -> resource)).doesNotThrowAnyException();
        }
        payload.put("cleanupId", original);
        assertThatThrownBy(() -> ManagedHostedRecoveryRecords.validateEvent("hosted.cleanup", payload,
                "tenant", "workspace", "session", id -> resource)).hasMessageContaining("512 UTF-8 bytes");
    }

    // 【補足】準備済みモデルリクエストの再試行方針 allowPersistentRetry は、キー無し（旧形式）でも true/false でも受理されることを検証する。
    @Test
    void acceptsLegacyAndBooleanPreparedRetryPolicies() {
        ObjectNode legacy = modelRequest();
        assertThatCode(() -> validateModel(legacy)).doesNotThrowAnyException();
        for (boolean allow : new boolean[] {true, false}) {
            ObjectNode body = modelRequest();
            ((ObjectNode) body.get("prepared")).put("allowPersistentRetry", allow);
            assertThatCode(() -> validateModel(body)).doesNotThrowAnyException();
        }
    }

    // 【補足】contextPrefixLength（履歴の先頭何件がコンテキストの固定部分か）は 0〜5 を受理し、
    // 履歴にその件数以上のエントリがあれば OK であることを検証する。未知のキーを足すと "exactly" で拒否される。
    @ParameterizedTest
    @ValueSource(ints = {0, 1, 2, 3, 4, 5})
    void acceptsOptionalPreparedContextBoundaries(int prefixLength) {
        for (boolean allow : new boolean[] {true, false}) {
            ObjectNode body = modelRequest();
            ObjectNode prepared = (ObjectNode) body.get("prepared");
            prepared.put("allowPersistentRetry", allow).put("contextPrefixLength", prefixLength);
            for (int i = 0; i < prefixLength; i++) {
                prepared.withArray("history").addObject().put("role", "user").putArray("parts");
            }
            assertThatCode(() -> validateModel(body)).doesNotThrowAnyException();
            prepared.put("unexpected", true);
            assertThatThrownBy(() -> validateModel(body)).hasMessageContaining("exactly");
        }
    }

    // 【補足】contextPrefixLength に範囲外（-1, 6）・小数・文字列・真偽値・null・オブジェクト・配列を入れた場合や、
    // 履歴の件数より大きい値（履歴 0 件で 1）の場合に拒否することを検証する。
    @Test
    void rejectsInvalidPreparedContextBoundaries() {
        for (var value : java.util.List.of(json.getNodeFactory().numberNode(-1),
                json.getNodeFactory().numberNode(6), json.getNodeFactory().numberNode(0.5),
                json.getNodeFactory().textNode("0"), json.getNodeFactory().booleanNode(false),
                json.getNodeFactory().nullNode(), json.createObjectNode(), json.createArrayNode())) {
            ObjectNode body = modelRequest();
            ((ObjectNode) body.get("prepared")).set("contextPrefixLength", value);
            assertThatThrownBy(() -> validateModel(body)).hasMessageContaining("contextPrefixLength");
        }
        ObjectNode shortHistory = modelRequest();
        ((ObjectNode) shortHistory.get("prepared")).put("contextPrefixLength", 1);
        assertThatThrownBy(() -> validateModel(shortHistory)).hasMessageContaining("contextPrefixLength");
    }

    // 【補足】モデル呼び出しのラウンド番号 round は、0 から安全なカウンタの最大値（MAX_SAFE_COUNTER）まで受理することを検証する。
    @ParameterizedTest
    @ValueSource(longs = {0, 15, 16, 20, ManagedSessionStoreModels.MAX_SAFE_COUNTER})
    void acceptsNonnegativeSafeModelRoundCounters(long round) {
        assertThatCode(() -> validateModel(modelRequest().put("round", round))).doesNotThrowAnyException();
    }

    // 【補足】round に負数・小数・文字列・最大値 +1 を入れると拒否することを検証する。
    @Test
    void rejectsInvalidModelRoundCounters() {
        for (var value : java.util.List.of(json.getNodeFactory().numberNode(-1),
                json.getNodeFactory().numberNode(1.5), json.getNodeFactory().textNode("16"),
                json.getNodeFactory().numberNode(ManagedSessionStoreModels.MAX_SAFE_COUNTER + 1))) {
            ObjectNode body = modelRequest();
            body.set("round", value);
            assertThatThrownBy(() -> validateModel(body)).hasMessageContaining("round");
        }
    }

    // 【補足】allowPersistentRetry が真偽値以外（null・文字列 "true"・数値・オブジェクト・配列）なら "retry policy" で拒否し、
    // 旧形式・新形式のどちらでも prepared に未知のキーがあれば "exactly" で拒否することを検証する。
    @Test
    void rejectsInvalidPreparedRetryTypesAndUnknownFields() {
        for (var value : java.util.List.of(json.getNodeFactory().nullNode(), json.getNodeFactory().textNode("true"),
                json.getNodeFactory().numberNode(1), json.createObjectNode(), json.createArrayNode())) {
            ObjectNode body = modelRequest();
            ((ObjectNode) body.get("prepared")).set("allowPersistentRetry", value);
            assertThatThrownBy(() -> validateModel(body)).hasMessageContaining("retry policy");
        }
        ObjectNode legacyExtra = modelRequest();
        ((ObjectNode) legacyExtra.get("prepared")).put("unexpected", true);
        assertThatThrownBy(() -> validateModel(legacyExtra)).hasMessageContaining("exactly");
        ObjectNode currentExtra = modelRequest();
        ((ObjectNode) currentExtra.get("prepared")).put("allowPersistentRetry", true).put("unexpected", true);
        assertThatThrownBy(() -> validateModel(currentExtra)).hasMessageContaining("exactly");
    }

    // 【補足】妥当な旧形式のモデルリクエスト（hosted-model-request）本文を作るヘルパー。prepared には
    // ルート選択子・プロバイダー固定値・実際のリクエスト（model/contents/config）・履歴・完了済みツール呼び出し ID を持つ。
    private ObjectNode modelRequest() {
        ObjectNode body = json.createObjectNode().put("v", 1).put("promptId", "prompt")
                .put("sourceBootId", "boot").put("sourceEventEpoch", "epoch").put("messageId", "message")
                .put("round", 0).put("throughSequence", 1).put("pendingToolResults", false).putNull("workspaceContext");
        body.putObject("sessionKey").put("tenantId", "tenant").put("workspaceId", "workspace").put("sessionId", "session");
        body.set("definitionRef", reference(stored("definition", "managed-definition", json.createObjectNode())));
        body.set("rootSnapshotRef", reference(stored("root", "managed-root", json.createObjectNode())));
        body.putObject("sourceActivation").put("activationId", "activation").put("epoch", 1);
        ObjectNode prepared = body.putObject("prepared").put("routeSelector", "openai:fixture")
                .put("providerPin", "a".repeat(64)).put("promptTokensForClamp", 0);
        ObjectNode request = prepared.putObject("request").put("model", "fixture");
        request.putArray("contents");
        request.putObject("config");
        prepared.putArray("history");
        prepared.putArray("completedToolCallIds");
        return body;
    }

    // 【補足】prepared の SHA-256 を requestDigest に設定してから（改ざん検出用のダイジェストを本文と一致させる）、
    // 定義・ルートの参照先を用意してモデルリクエストを検証するヘルパー。
    private void validateModel(ObjectNode body) {
        body.put("requestDigest", ToolPublicationContract.sha256(body.get("prepared").toString().getBytes(StandardCharsets.UTF_8)));
        var resources = java.util.Map.of(
                "definition", stored("definition", "managed-definition", json.createObjectNode()),
                "root", stored("root", "managed-root", json.createObjectNode()));
        ManagedHostedRecoveryRecords.validateResource(stored("request", "hosted-model-request", body),
                "tenant", "workspace", "session", resources::get);
    }

    // 【補足】JSON 本文から保存済みリソース（ID・種別・スキーマ版 1・バイト長・SHA-256・本文バイト列）を作るヘルパー。
    // reference() はそのリソースを指す型付き参照（resourceId/kind/schemaVersion/byteLength/digest）を作る。
    private ManagedSessionStoreModels.StoredResource stored(String id, String kind, ObjectNode body) {
        byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
        return new ManagedSessionStoreModels.StoredResource(id, kind, 1, bytes.length, ToolPublicationContract.sha256(bytes), bytes);
    }

    private ObjectNode reference(ManagedSessionStoreModels.StoredResource resource) {
        return json.createObjectNode().put("resourceId", resource.resourceId()).put("kind", resource.kind())
                .put("schemaVersion", resource.schemaVersion()).put("byteLength", resource.byteLength()).put("digest", resource.digest());
    }
}
