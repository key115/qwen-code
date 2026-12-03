package com.alibaba.qwen.code.runtimebroker.protocol;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;

import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/** The prepared-invocation contract, separate from raw Tool v2 references. （生の Tool v2 参照とは別の、準備済み呼び出し（prepared invocation）の契約。） */
// 【補足】このファイルの役割: 管理サーバー（Runtime Broker）が Runtime プロバイダーへ送る制御操作
// （ツール呼び出しの準備・確認、ファイル履歴の巻き戻し等）の JSON 形を厳密に検証する。
// TypeScript 側の対応実装は packages/cli/src/serve/managed-runtime-provider-protocol.ts。
// 主な呼び出し元: runtime-broker の RuntimeBrokerService（control() を呼んで操作を Worker へ転送する前に検証）、
// RuntimeBrokerSupport / RuntimeToolAcknowledgements（isReference() / reference() で参照形式を判定）。
// 検証方針は「許可リスト方式」: 操作種別ごとに必須キー・任意キーを決め、それ以外のキーが 1 つでもあれば拒否する。
// 不正な入力はすべて 400 runtime_control_operation_invalid（invalid()）になる。
public final class ProviderRuntimeProtocol {
    public static final String NAME = "managed-runtime-provider/1";
    public static final String PATH = "/internal/managed-runtime/provider/v1/control";
    // 【補足】制御メッセージの最大サイズ。通常は 1 MiB、履歴系（bind-history / checkpoint / history）は
    // 会話履歴やスナップショットを含み大きくなるため 8 MiB。limit() で種別から選ぶ。
    public static final int CONTROL_LIMIT_BYTES = 1024 * 1024;
    public static final int HISTORY_LIMIT_BYTES = 8 * 1024 * 1024;
    // 【補足】identity はターン（1 回のプロンプト処理）単位の識別子群、reference はさらに
    // invocationId / argsDigest を加えた「特定のツール呼び出し」単位の識別子群。
    private static final Set<String> IDENTITY_FIELDS = Set.of("sessionId",
            "promptId", "callId", "capabilityDigest", "policyRevision");
    private static final Set<String> REFERENCE_FIELDS = Set.of("sessionId",
            "promptId", "callId", "capabilityDigest", "policyRevision",
            "invocationId", "argsDigest");
    // Mirrors SESSION_ID_PATTERN / DIGEST_PATTERN in core's
    // managed-tool-protocol.ts; the case-insensitive flag is load-bearing.
    // core の managed-tool-protocol.ts にある SESSION_ID_PATTERN / DIGEST_PATTERN と同じ内容。
    // 大文字小文字を区別しないフラグ（CASE_INSENSITIVE）は意味を持つので外してはいけない。
    // 【補足】SESSION_ID は UUID（バージョン 1〜5）形式。TS 側と判定が食い違うと、片方で通った ID が
    // もう片方で拒否されるため、両者を揃えている。
    private static final Pattern SESSION_ID = Pattern.compile(
            "[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}",
            Pattern.CASE_INSENSITIVE);
    private static final Pattern DIGEST = Pattern.compile("[a-f0-9]{64}");
    // 【補足】ツール実行の許可確認（「1 回だけ許可」「常に許可」「キャンセル」等）でユーザーが選べる結果の一覧。
    // CLI 側の ToolConfirmationOutcome の値に対応する【推測】。
    private static final Set<String> CONFIRM_OUTCOMES = Set.of("proceed_once",
            "proceed_once_and_switch_to_default", "proceed_always", "proceed_always_tool",
            "proceed_always_server", "proceed_always_project", "proceed_always_user",
            "cancel", "modify_with_editor");
    private static final Set<String> BINDING_FIELDS = Set.of("ownerSessionId",
            "ownerRuntimeSessionId", "executionCwd", "executionContext", "snapshots");
    private static final Set<String> PAYLOAD_FIELDS = Set.of("newContent", "cancelMessage",
            "permissionRules", "answers", "updatedInput");
    private static final Set<String> PAYLOAD_TEXT_FIELDS = Set.of("newContent", "cancelMessage");
    private static final Set<String> HISTORY_KINDS = Set.of("bind-history", "checkpoint",
            "history");

    private ProviderRuntimeProtocol() {
    }

    // 【補足】キー集合が REFERENCE_FIELDS とちょうど一致するか（過不足なし）で、準備済み呼び出しの参照かを判定する。
    // 生の Tool v2 参照と区別するために使われる。値の中身は検証しない（検証は reference()）。
    public static boolean isReference(Map<String, Object> reference) {
        return reference != null && reference.keySet().equals(REFERENCE_FIELDS);
    }

    public static void reference(Map<String, Object> reference, String sessionId) {
        identity(reference, REFERENCE_FIELDS, sessionId);
    }

    // 【補足】制御操作 1 件を検証する。不正なら RuntimeBrokerException（400）を投げ、正常なら何も返さない。
    // harnessSessionId は管理側の Session ID、sessionId は Runtime 側の Session ID。
    // 操作に含まれる ID がこの 2 つと一致するかを確かめ、他 Session への操作の紛れ込みを防ぐ。
    // 手順:
    // 1. JSON 全体が正しい Unicode か確認する。
    // 2. kind（と raw-file-history なら action）ごとに必須キー（required）と任意キー（optional）を決め、
    //    種別固有の値チェックを行う。
    // 3. 必須キーがすべてあり、許可外のキーが無いことを確認する。
    // 4. identity / reference / modification / mediaContext / payload が含まれていれば、それぞれの形を検証する。
    public static void control(Map<String, Object> operation, String harnessSessionId, String sessionId) {
        // The JSON writer would send an unpaired surrogate as '?', so a key or
        // string of the input could reach the Worker, and run, as another.
        // JSON 書き出し側は対になっていないサロゲートを '?' に置き換えて送ってしまう。そのため入力のキーや文字列が
        // 別の値に化けて Worker に届き、別物として実行され得る。だから最初に整形式かを検査する。
        if (!BrokerValues.isWellFormedJson(operation)) {
            throw invalid();
        }
        String kind = string(operation, "kind");
        Set<String> required;
        Set<String> optional = Set.of();
        // 【補足】Java 14 以降の「アロー形式の switch」（case X -> ...）。break 不要でフォールスルーしない。
        // 各 case で required / optional を必ず代入するので、switch 後に required は確実に初期化済みになる。
        switch (kind) {
            // 【補足】ファイル変更履歴（チェックポイントの記録・巻き戻し）の操作。bind は所有 Session が一致するかを確認。
            case "raw-file-history" -> {
                String action = string(operation, "action");
                switch (action) {
                    case "bind" -> {
                        required = Set.of("kind", "action", "state");
                        if (operation.get("state") != null
                                && !harnessSessionId.equals(object(operation.get("state")).get("ownerSessionId"))) {
                            throw invalid();
                        }
                    }
                    case "prepare" -> {
                        required = Set.of("kind", "action", "promptId", "paths");
                        if (string(operation, "promptId").length() > 128
                                || !(operation.get("paths") instanceof List<?> paths)
                                || paths.isEmpty() || paths.stream().anyMatch(value -> !(value instanceof String))) {
                            throw invalid();
                        }
                    }
                    case "rewind" -> {
                        required = Set.of("kind", "action", "promptId");
                        string(operation, "promptId");
                    }
                    case "snapshot" -> required = Set.of("kind", "action");
                    default -> throw invalid();
                }
            }
            case "manifest", "history", "workspace-context" -> required = Set.of("kind");
            case "begin-turn" -> required = Set.of("kind", "identity");
            // 【補足】ツール呼び出しの準備。modification はユーザーがエディタで内容を修正した場合、
            // mediaContext はモデルが受け付ける入力モダリティ（画像・PDF 等）の情報。
            case "prepare" -> {
                required = Set.of("kind", "identity", "toolName", "input");
                optional = Set.of("modification", "mediaContext");
                string(operation, "toolName");
                object(operation.get("input"));
            }
            case "confirmation", "preflight" ->
                required = Set.of("kind", "reference");
            // 【補足】許可確認への回答。phase は permission（権限確認）か preflight（事前チェック）のどちらか。
            case "confirm" -> {
                required = Set.of("kind", "reference", "outcome");
                optional = Set.of("payload", "phase");
                if (!CONFIRM_OUTCOMES.contains(string(operation, "outcome"))) {
                    throw invalid();
                }
                if (operation.containsKey("phase")
                        && !"permission".equals(operation.get("phase"))
                        && !"preflight".equals(operation.get("phase"))) {
                    throw invalid();
                }
            }
            // 【補足】会話履歴を Runtime の Session に紐付ける。binding 内の所有者 ID が両方とも一致しないと拒否。
            case "bind-history" -> {
                required = Set.of("kind", "binding");
                Map<String, Object> binding = object(operation.get("binding"));
                if (!sessionId.equals(string(binding, "ownerRuntimeSessionId"))
                        || !harnessSessionId.equals(string(binding, "ownerSessionId"))
                        || !BINDING_FIELDS.containsAll(binding.keySet())
                        || !(binding.get("executionCwd") instanceof String)
                        || !(binding.get("snapshots") instanceof List)) {
                    throw invalid();
                }
            }
            case "checkpoint" -> {
                required = Set.of("kind", "promptId");
                string(operation, "promptId");
            }
            default -> throw invalid();
        }
        if (!operation.keySet().containsAll(required)) {
            throw invalid();
        }
        for (String key : operation.keySet()) {
            if (!required.contains(key) && !optional.contains(key)) {
                throw invalid();
            }
        }
        if (operation.containsKey("identity")) {
            identity(object(operation.get("identity")), IDENTITY_FIELDS, sessionId);
        }
        if (operation.containsKey("reference")) {
            reference(object(operation.get("reference")), sessionId);
        }
        if (operation.containsKey("modification")) {
            Map<String, Object> modification = object(operation.get("modification"));
            if (!modification.keySet().equals(Set.of("source", "newContent"))
                    || !(modification.get("newContent") instanceof String)) {
                throw invalid();
            }
            reference(object(modification.get("source")), sessionId);
        }
        if (operation.containsKey("mediaContext")) {
            Map<String, Object> media = object(operation.get("mediaContext"));
            Map<String, Object> modalities = object(media.get("inputModalities"));
            if (!media.keySet().equals(Set.of("inputModalities"))
                    || !Set.of("image", "pdf", "audio", "video").containsAll(modalities.keySet())
                    || modalities.values().stream().anyMatch(value -> !(value instanceof Boolean))) {
                throw invalid();
            }
        }
        if (operation.containsKey("payload")) {
            Map<String, Object> payload = object(operation.get("payload"));
            if (!PAYLOAD_FIELDS.containsAll(payload.keySet())) {
                throw invalid();
            }
            for (String field : PAYLOAD_TEXT_FIELDS) {
                if (payload.containsKey(field) && !(payload.get(field) instanceof String)) {
                    throw invalid();
                }
            }
            if (payload.containsKey("permissionRules")) {
                if (!(payload.get("permissionRules") instanceof List<?> rules)
                        || rules.stream().anyMatch(value -> !(value instanceof String))) {
                    throw invalid();
                }
            }
            if (payload.containsKey("updatedInput")) {
                object(payload.get("updatedInput"));
            }
            if (payload.containsKey("answers")
                    && object(payload.get("answers")).values().stream()
                            .anyMatch(value -> !(value instanceof String))) {
                throw invalid();
            }
        }
    }

    // 【補足】操作種別に応じた最大バイト数を返す（履歴系は 8 MiB、それ以外は 1 MiB）。
    public static int limit(String kind) {
        return HISTORY_KINDS.contains(kind)
                ? HISTORY_LIMIT_BYTES : CONTROL_LIMIT_BYTES;
    }

    // 【補足】identity / reference の共通検証。キー集合が fields と完全一致し、全値が文字列で、
    // sessionId が呼び出し元の Session と一致する UUID であること、各長さ上限と SHA-256 16 進形式を確認する。
    private static void identity(Map<String, Object> identity,
            Set<String> fields, String sessionId) {
        if (identity == null || !identity.keySet().equals(fields)) {
            throw invalid();
        }
        for (String field : fields) {
            string(identity, field);
        }
        String identitySession = string(identity, "sessionId");
        String promptId = string(identity, "promptId");
        String policyRevision = string(identity, "policyRevision");
        String capabilityDigest = string(identity, "capabilityDigest");
        if (!sessionId.equals(identitySession)
                || !SESSION_ID.matcher(identitySession).matches()
                || promptId.length() > 128
                || policyRevision.length() > 256
                || !DIGEST.matcher(capabilityDigest).matches()) {
            throw invalid();
        }
        if (fields.contains("invocationId")) {
            String invocationId = string(identity, "invocationId");
            String argsDigest = string(identity, "argsDigest");
            if (invocationId.length() > 128 || !DIGEST.matcher(argsDigest).matches()) {
                throw invalid();
            }
        }
    }

    // 【補足】必須の文字列フィールドを取り出す。空・512 文字超・NUL 文字入り・不正な Unicode はすべて invalid。
    // `value instanceof String text` は Java 16 のパターンマッチング（型チェックと変数束縛を同時に行う）。
    // 512 文字はすべてのフィールド共通の上限で、promptId（128）や policyRevision（256）などの個別上限は
    // 呼び出し側でさらに絞り込んで適用される。
    private static String string(Map<String, Object> object, String field) {
        Object value = object == null ? null : object.get(field);
        if (!(value instanceof String text) || text.isEmpty()
                || text.length() > 512 || text.indexOf('\0') >= 0) {
            throw invalid();
        }
        try {
            return BrokerValues.requireWellFormed(text, field);
        } catch (IllegalArgumentException malformed) {
            throw invalid();
        }
    }

    // 【補足】JSON オブジェクト（Map）であることを確認して型を絞る。JSON パーサーは Map<String, Object> を返すが
    // 静的型は Object なので、未検査キャストの警告を @SuppressWarnings で抑止している。
    public static Map<String, Object> object(Object value) {
        if (!(value instanceof Map<?, ?>)) {
            throw invalid();
        }
        @SuppressWarnings("unchecked")
        Map<String, Object> result = (Map<String, Object>) value;
        return result;
    }

    private static RuntimeBrokerException invalid() {
        return new RuntimeBrokerException(400, "runtime_control_operation_invalid",
                "Runtime provider operation or identity is invalid.", false);
    }
}
