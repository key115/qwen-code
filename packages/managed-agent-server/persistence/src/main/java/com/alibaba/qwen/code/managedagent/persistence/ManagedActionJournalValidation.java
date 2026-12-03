package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedUserQuestions;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.fasterxml.jackson.databind.JsonNode;

import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.Set;
import java.util.function.Function;

// 【補足】このファイルの役割: Action ジャーナル（Session の操作記録）に書き込まれる「ユーザーへの質問
// （ask_user_question ツール）」レコードの中身を厳密に検証する static ヘルパー群。
// JdbcManagedActionStore が import static して使う。不正なら require() が HTTP 400
// （managed_session_action_rejected）を投げ、記録を拒否する。
// 【補足】検証は「閉じた（closed）JSON オブジェクト」= 想定外のフィールドが 1 つでもあれば拒否、が基本方針。
// クライアントやランタイムから届く JSON を信用せず、保存済みリソースとのダイジェスト一致まで確認する。
final class ManagedActionJournalValidation {
    private ManagedActionJournalValidation() { }

    // 【補足】質問アクションの options が、保存済みリソース（ツール入力・承認継続データ）と矛盾しないか検証する。
    // 手順:
    //   1. options が ask_user_question ツールで、人の判断が必要（requiresHumanDecision = true）であること。
    //   2. inputRef が指すツール入力リソースを読み、harnessSessionId がこの Session と一致すること。
    //   3. 入力内の payloadJson から質問一覧を正規化し、options.questions と完全一致すること。
    //   4. continuationRef が指す承認継続（hosted-approval-continuation）リソースが、呼び出し 1 件・
    //      承認段階（stage = approval）で、actionId / promptId / callId などが options と全て一致すること。
    // resources は resourceId → 保存済みリソースの検索関数（Function は Java の関数型インターフェースそのもの）。
    static void validateQuestionResources(String sessionId, JsonNode options, Function<String, StoredResource> resources) {
        require("ask_user_question".equals(options.path("toolName").asText())
                && options.path("requiresHumanDecision").isBoolean() && options.path("requiresHumanDecision").booleanValue());
        JsonNode input = read(new String(resource(options.path("inputRef"), "managed-tool-input", resources).bytes(), StandardCharsets.UTF_8));
        closed(input, "harnessSessionId", "runtimeSessionId", "payloadJson");
        require(sessionId.equals(input.path("harnessSessionId").asText()) && text(input.path("payloadJson")));
        JsonNode payload = read(input.path("payloadJson").textValue());
        closed(payload, "toolName", "input");
        require("ask_user_question".equals(payload.path("toolName").asText()));
        try {
            require(ManagedUserQuestions.questionsFromInput(payload.get("input")).equals(options.path("questions")));
        } catch (IllegalArgumentException error) {
            require(false);
        }
        JsonNode continuation = read(new String(resource(options.path("continuationRef"), "hosted-approval-continuation", resources).bytes(), StandardCharsets.UTF_8));
        JsonNode call = continuation.path("calls").path(0);
        require(continuation.path("calls").size() == 1 && continuation.path("approvalOrdinal").asInt(-1) == 0
                && "approval".equals(continuation.path("stage").asText())
                && continuation.path("actionId").equals(options.path("requestId"))
                && continuation.path("promptId").equals(options.path("turnId"))
                && input.path("runtimeSessionId").equals(continuation.path("runtime").path("runtimeSessionId"))
                && call.path("inputRef").equals(options.path("inputRef"))
                && call.path("actionId").equals(options.path("requestId"))
                && call.path("call").path("callId").equals(options.path("functionCallId"))
                && "ask_user_question".equals(call.path("call").path("name").asText()));
    }

    // 【補足】ユーザーの回答 answers が、質問定義に照らして正規化（canonical）済みの形と完全一致するかを返す。
    // 正規化で形が変わる（余計な値・順序違い等）回答や、例外になる回答は false として拒否される。
    static boolean validAnswers(JsonNode options, JsonNode answers) {
        try {
            return ManagedUserQuestions.canonicalAnswers(options.path("questions"), answers, false).equals(answers);
        } catch (IllegalArgumentException error) {
            return false;
        }
    }

    // 【補足】リソース参照 ref（resourceId / kind / schemaVersion / byteLength / digest の 5 項目だけを持つ JSON）
    // を検証し、実体を取得して返す。参照側の宣言値と保存済みリソースの kind・バイト長・SHA-256 ダイジェスト
    // （16 進 64 文字）が一致しなければ拒否する。これにより参照のすり替えや改ざんを検出できる。
    static StoredResource resource(
            JsonNode ref, String kind, Function<String, StoredResource> resources) {
        closed(ref, "resourceId", "kind", "schemaVersion", "byteLength", "digest");
        require(
                text(ref.path("resourceId"))
                        && kind.equals(ref.path("kind").asText())
                        && safeNumber(ref.path("schemaVersion"))
                        && ref.path("schemaVersion").asLong() == 1
                        && safeNumber(ref.path("byteLength"))
                        && ref.path("digest").asText().matches("[0-9a-f]{64}"));
        StoredResource resource = resources.apply(ref.path("resourceId").asText());
        require(
                resource != null
                        && kind.equals(resource.kind())
                        && resource.schemaVersion() == 1
                        && resource.byteLength() == ref.path("byteLength").asLong()
                        && resource.digest().equals(ref.path("digest").asText()));
        return resource;
    }

    // 【補足】value がオブジェクトで、フィールド名の集合が fields と過不足なく一致することを要求する。
    static void closed(JsonNode value, String... fields) {
        require(value.isObject());
        Set<String> actual = new HashSet<>();
        value.fieldNames().forEachRemaining(actual::add);
        require(actual.equals(Set.of(fields)));
    }

    // 【補足】0 以上 2^53-1（JavaScript の Number.MAX_SAFE_INTEGER）以下の整数か。
    // TypeScript 側（ランタイム）が精度を失わずに扱える範囲に限定するための上限。
    static boolean safeNumber(JsonNode value) {
        return value.isIntegralNumber()
                && value.canConvertToLong()
                && value.asLong() >= 0
                && value.asLong() <= 9007199254740991L;
    }

    static boolean text(JsonNode value) {
        return value.isTextual() && !value.asText().isBlank();
    }

    static JsonNode read(String value) {
        JsonNode result = ManagedExtensionRecordStore.parse(value);
        require(result != null);
        return result;
    }

    // 【補足】このクラスの検証失敗はすべてここに集約され、詳細を伏せた同一の 400 エラーになる。
    static void require(boolean valid) {
        if (!valid) {
            throw new ManagedAgentException(
                    400,
                    "managed_session_action_rejected",
                    "The Action journal record is invalid.");
        }
    }
}
