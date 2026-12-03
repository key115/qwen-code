package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.WorkspaceCsiApplicationJson;
import com.alibaba.qwen.code.runtimebroker.CsiNativeActivationProof;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcCsiRetirementEvidence;
import com.alibaba.qwen.code.runtimebroker.transport.CsiFileFinalizeProtocol;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

import static com.alibaba.qwen.code.managedagent.contracts.persistence.WorkspaceCsiApplicationJson.closed;
import static com.alibaba.qwen.code.managedagent.contracts.persistence.WorkspaceCsiApplicationJson.require;

// 【補足】このファイルの役割: Workspace CSI の「アプリケーション退役（retirement）」処理で、ワーカー
// （ワークスペースのボリュームをマウントしているプロセス）から返ってきた観測結果（observation）JSON が、
// DB に保存済みの証拠（JdbcCsiRetirementEvidence.Evidence）と完全に一致するかを厳密に照合する検証器。
// WorkspaceCsiApplicationStore（observe 応答受信時・保存済み結果の再検証時）と
// WorkspaceCsiApplicationHistory から verify() が呼ばれる。
// 1 つでも食い違えば require() が IllegalArgumentException を投げ、退役処理は先へ進まない。
// これにより「ワーカーが静止（quiescent）していて、ツール実行やファイル状態が記録どおり」であることを
// 確認してからでないとワークスペースを最終確定（finalize）できない、という安全性を保証している。
// closed(node, fields) は「JSON オブジェクトのキー集合が fields と完全一致すること」を検証するヘルパー
// （WorkspaceCsiApplicationJson で定義、static import している）。
// このディレクトリはビルド対象外のアーカイブ（managed-kubernetes-archive/README.md 参照）。
final class WorkspaceCsiApplicationWorkerMatch {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final int MAX_BYTES = 32 * 1024 * 1024;
    private static final int MAX_ITEMS = 4096;
    // 【補足】MAX_BYTES は受け付ける JSON 1 件の最大サイズ（32 MiB）、MAX_ITEMS は配列要素数の上限。
    // 不正・巨大な入力でメモリを使い果たさないための防御。

    private WorkspaceCsiApplicationWorkerMatch() {
    }

    // 【補足】照合の手順（すべて不一致なら例外）:
    //   1. CsiFileFinalizeProtocol.response() で応答の形式自体を検証し、raw を JSON オブジェクトとして読む。
    //   2. execution: 状態が DRAINING かつ QUIESCENT（新しい処理を受け付けず、実行中の処理もない）、
    //      保留中の開始・呼び出しが 0、ブロッカー/履歴が空であること。
    //   3. secondary: MCP・フック・プロバイダー利用・バックグラウンド活動などが一切ないこと。
    //   4. entries: ワーカーが記録したツール実行（read_file / write_file / edit のみ許可）が、
    //      DB に記録されたネイティブ実行（evidence.executions()）と 1 対 1 で一致し、
    //      引数のダイジェスト（sha256）・入力・結果まで一致すること。
    //   5. preparations: ファイル履歴のバッチ準備状態が保存済みリソースと一致すること。
    //   6. files: verifyFiles() でマウント・バックアップ・作業ファイルの状態を照合する。
    // request は元のワーカー要求（マウント情報などを含む）で、ルートデバイス/inode の照合に使う。
    static void verify(JdbcCsiRetirementEvidence.Evidence evidence, byte[] raw,
            Map<String, Object> request) {
        CsiFileFinalizeProtocol.response(raw, request);
        JsonNode observation = WorkspaceCsiApplicationJson.object(raw, MAX_BYTES);
        var prefix = evidence.terminal().predecessorPrefix();
        require(prefix.fileHistory() != null);
        JsonNode execution = observation.path("execution");
        closed(execution, Set.of("state", "workState", "pendingStarts", "pendingInvocations", "blockers",
                "entries", "histories", "historyControls", "secondary"));
        require("DRAINING".equals(text(execution, "state")) && "QUIESCENT".equals(text(execution, "workState"))
                && number(execution.get("pendingStarts")) == 0 && number(execution.get("pendingInvocations")) == 0);
        for (String field : List.of("blockers", "histories", "historyControls")) {
            empty(execution.path(field));
        }
        JsonNode secondary = execution.path("secondary");
        closed(secondary, Set.of("captureConfigured", "mcpConfigured", "hooksConfigured", "supervisorConfigured",
                "ledgerConfigured", "providerUsed", "providerSessions", "closedSessions", "mcpCalls",
                "backgroundActivity", "monitorActivity"));
        for (String field : List.of("captureConfigured", "mcpConfigured", "hooksConfigured", "supervisorConfigured",
                "ledgerConfigured", "providerUsed", "backgroundActivity", "monitorActivity")) {
            require(secondary.path(field).isBoolean() && !secondary.path(field).booleanValue());
        }
        empty(secondary.path("providerSessions"));
        empty(secondary.path("closedSessions"));
        require(number(secondary.get("mcpCalls")) == 0);
        // 【補足】DB 側のツール実行記録から「callId → 実行記録」の期待値マップを作る。
        // callId の重複や、executionCallId の重複があれば不正とみなす（Set.add / Map.put の戻り値で検出）。
        Map<String, ToolExecutionRecord> expected = new HashMap<>();
        Set<String> executionCalls = new HashSet<>();
        for (var member : evidence.executions()) {
            JsonNode nativeRef = JSON.valueToTree(member.getReference());
            String nativeCall = text(nativeRef, "callId");
            require(nativeCall.equals(member.getToolCallId())
                    && executionCalls.add(member.getExecutionCallId())
                    && expected.put(nativeCall, member) == null);
        }
        require(executionCalls.equals(prefix.receipts().keySet()));
        // 【補足】ワーカー側の entries を 1 件ずつ期待値と突き合わせる。入力の実体は evidence のリソースから
        // 取り出し（resource()）、その sha256 が reference.argsDigest と一致することで改ざんがないことを確認する。
        Set<String> entries = new HashSet<>();
        require(execution.path("entries").isArray());
        for (JsonNode entry : execution.path("entries")) {
            closed(entry, Set.of("version", "reference", "toolName", "input", "inputJson", "state", "lastSequence",
                    "result", "v3Result", "v3Capture", "acknowledgement", "aborted"));
            require(number(entry.get("version")) == 2 && "settled".equals(text(entry, "state"))
                    && entry.path("aborted").isBoolean() && !entry.path("aborted").booleanValue()
                    && entry.path("v3Result").isNull() && entry.path("v3Capture").isNull()
                    && entry.path("acknowledgement").isNull());
            number(entry.get("lastSequence"));
            JsonNode reference = entry.path("reference");
            closed(reference, Set.of("sessionId", "promptId", "callId", "argsDigest"));
            String call = text(reference, "callId");
            require(entries.add(call) && expected.containsKey(call));
            var member = expected.get(call);
            JsonNode nativeRef = JSON.valueToTree(member.getReference());
            for (String field : List.of("sessionId", "promptId", "callId", "argsDigest")) {
                require(reference.path(field).equals(nativeRef.path(field)));
            }
            JsonNode wrapper = resource(evidence, nativeRef.path("inputRef"));
            closed(wrapper, Set.of("harnessSessionId", "runtimeSessionId", "payloadJson"));
            require(wrapper.path("harnessSessionId").equals(reference.path("sessionId"))
                    && wrapper.path("runtimeSessionId").equals(reference.path("sessionId")));
            String payloadJson = text(wrapper, "payloadJson");
            require(("sha256:" + CsiNativeActivationProof.sha256(payloadJson.getBytes(StandardCharsets.UTF_8)))
                    .equals(text(reference, "argsDigest")));
            JsonNode payload = object(payloadJson);
            closed(payload, Set.of("toolName", "input"));
            require(Set.of("read_file", "write_file", "edit").contains(text(payload, "toolName"))
                    && payload.path("toolName").equals(entry.path("toolName"))
                    && payload.path("input").isObject() && payload.path("input").equals(entry.path("input"))
                    && object(text(entry, "inputJson")).equals(payload.path("input")));
            JsonNode result = JSON.valueToTree(member.getResult());
            require(result.equals(entry.path("result"))
                    && result.equals(prefix.receipts().get(member.getExecutionCallId()).body().path("envelope")));
        }
        require(entries.equals(expected.keySet()));
        // 【補足】ファイル履歴のうち「準備済み（preparedRef あり）」のバッチを期待値とし、ワーカーが報告した
        // preparations と過不足なく一致するか確認する。
        Map<String, CsiNativeActivationProof.FrozenBatch> expectedPreparations = new HashMap<>();
        for (var batch : prefix.fileHistory().batches().values()) {
            if (batch.preparedRef() != null) {
                require(expectedPreparations.put(text(batch.intentRef(), "resourceId"), batch) == null);
            }
        }
        Set<String> preparations = new HashSet<>();
        require(observation.path("preparations").isArray());
        for (JsonNode preparation : observation.path("preparations")) {
            closed(preparation, Set.of("resourceId", "reference", "observation"));
            String id = text(preparation, "resourceId");
            require(preparations.add(id) && expectedPreparations.containsKey(id));
            var batch = expectedPreparations.get(id);
            require(batch.intentRef().equals(preparation.path("reference")));
            resource(evidence, batch.intentRef());
            JsonNode prepared = resource(evidence, batch.preparedRef());
            JsonNode actual = preparation.path("observation");
            closed(actual, Set.of("state", "backupDirectory", "retainedBackups"));
            for (String field : List.of("state", "backupDirectory", "retainedBackups")) {
                require(actual.path(field).equals(prepared.path(field)));
            }
        }
        require(preparations.equals(expectedPreparations.keySet()));
        verifyFiles(observation.path("files"), prefix.fileHistory().body(), request);
    }

    // 【補足】ファイルシステム状態の照合。history は DB に保存されたファイル履歴本体。
    //   - mount: 受付が閉じておらず、保留操作が 0、クローズ失敗なし。ルートのデバイス番号/inode が
    //     元の要求のマウント情報（rootDevice / rootInode）と一致すること（別ボリュームのすり替え防止）。
    //   - directories: "prefix" と "owner" の 2 つのみで、同じデバイス上にあること。
    //   - backups: 保持中バックアップ（retainedBackups）と名前・デバイス・inode が一致すること。
    //   - files: 履歴に載っている全パスについて、ピン（pin）の内容ダイジェスト・モードが一致すること
    //     （履歴で null ＝削除済みのファイルはピンも null）。
    // fds はファイルディスクリプター番号の重複検出用（同じ fd が 2 か所に出てきたら不正）。
    private static void verifyFiles(JsonNode files, JsonNode history, Map<String, Object> request) {
        closed(files, Set.of("history", "backend", "mount"));
        require(files.path("history").equals(history.path("state")));
        JsonNode backend = files.path("backend");
        closed(backend, Set.of("retained", "directories", "backups", "files"));
        JsonNode retained = backend.path("retained");
        closed(retained, Set.of("backupDirectory", "retainedBackups"));
        require(retained.path("backupDirectory").equals(history.path("backupDirectory"))
                && retained.path("retainedBackups").equals(history.path("retainedBackups")));
        JsonNode mount = files.path("mount");
        closed(mount, Set.of("admissionClosed", "pendingOperations", "closeFailed", "root"));
        require(mount.path("admissionClosed").isBoolean() && !mount.path("admissionClosed").booleanValue()
                && number(mount.get("pendingOperations")) == 0 && mount.path("closeFailed").isBoolean()
                && !mount.path("closeFailed").booleanValue());
        JsonNode root = mount.path("root");
        closed(root, Set.of("admissionClosed", "pendingOperations", "fd", "device", "inode"));
        JsonNode originalMount = object(WorkspaceCsiApplicationJson.encode(request.get("mount")));
        require(root.path("admissionClosed").isBoolean() && !root.path("admissionClosed").booleanValue()
                && number(root.get("pendingOperations")) == 0
                && root.path("device").equals(originalMount.path("rootDevice"))
                && root.path("inode").equals(originalMount.path("rootInode")));
        Set<Long> fds = new HashSet<>();
        require(fds.add(number(root.get("fd"))));
        JsonNode directory = retained.path("backupDirectory");
        require(directory.path("volumeDevice").equals(root.path("device")) && directory.path("volumeInode").equals(root.path("inode")));
        Map<String, JsonNode> directories = indexed(backend.path("directories"), "name");
        require(directories.keySet().equals(Set.of("prefix", "owner")));
        for (var entry : directories.values()) {
            descriptor(entry, fds, root.path("device"));
        }
        require(directories.get("owner").path("device").equals(directory.path("directoryDevice"))
                && directories.get("owner").path("inode").equals(directory.path("directoryInode")));
        Map<String, JsonNode> backups = indexed(backend.path("backups"), "name");
        Map<String, JsonNode> pins = indexed(retained.path("retainedBackups"), "name");
        require(backups.keySet().equals(pins.keySet()));
        for (var entry : backups.entrySet()) {
            descriptor(entry.getValue(), fds, root.path("device"));
            require(entry.getValue().path("device").equals(pins.get(entry.getKey()).path("device"))
                    && entry.getValue().path("inode").equals(pins.get(entry.getKey()).path("inode")));
        }
        Map<String, JsonNode> working = indexed(backend.path("files"), "path");
        Set<String> paths = new HashSet<>();
        history.path("state").path("files").fieldNames().forEachRemaining(paths::add);
        require(working.keySet().equals(paths));
        for (var entry : working.entrySet()) {
            closed(entry.getValue(), Set.of("path", "pin"));
            JsonNode pin = entry.getValue().path("pin");
            JsonNode fingerprint = history.path("state").path("files").path(entry.getKey());
            if (fingerprint.isNull()) {
                require(pin.isNull());
            } else {
                closed(pin, Set.of("path", "device", "inode", "byteLength", "digest", "mode"));
                require(entry.getKey().equals(text(pin, "path")) && pin.path("device").equals(root.path("device"))
                        && pin.path("digest").equals(fingerprint.path("digest")) && pin.path("mode").equals(fingerprint.path("mode")));
                decimal(pin.get("inode"));
                number(pin.get("byteLength"));
            }
        }
    }

    // 【補足】ディレクトリ/バックアップの記述子を検証する: キー集合が固定であること、
    // 同じデバイス上にあること、fd が重複しないこと、inode が 64 ビット以内の 10 進文字列であること。
    private static void descriptor(JsonNode value, Set<Long> fds, JsonNode device) {
        closed(value, Set.of("name", "fd", "device", "inode"));
        require(value.path("device").equals(device) && fds.add(number(value.get("fd"))));
        decimal(value.get("inode"));
    }

    // 【補足】JSON 配列を key フィールドの値で索引化した Map に変換する（キー重複・要素数超過は不正）。
    private static Map<String, JsonNode> indexed(JsonNode values, String key) {
        require(values.isArray() && values.size() <= MAX_ITEMS);
        Map<String, JsonNode> result = new HashMap<>();
        for (JsonNode value : values) {
            require(result.put(text(value, key), value) == null);
        }
        return result;
    }

    // 【補足】参照（ref）が指すリソース本体を evidence から取り出し、バイト長と sha256 ダイジェストが
    // 参照に記録された値と一致することを確認してから JSON として返す（内容の改ざん検出）。
    private static JsonNode resource(JdbcCsiRetirementEvidence.Evidence evidence, JsonNode ref) {
        closed(ref, Set.of("resourceId", "kind", "schemaVersion", "byteLength", "digest"));
        byte[] bytes = evidence.resources().apply(ref);
        require(bytes != null && bytes.length == number(ref.get("byteLength"))
                && CsiNativeActivationProof.sha256(bytes).equals(text(ref, "digest")));
        return object(bytes);
    }

    private static JsonNode object(String value) { return object(value.getBytes(StandardCharsets.UTF_8)); }
    private static JsonNode object(byte[] bytes) { return WorkspaceCsiApplicationJson.object(bytes, MAX_BYTES); }
    private static String text(JsonNode value, String field) {
        require(value.path(field).isTextual() && !value.path(field).textValue().isEmpty());
        return value.path(field).textValue();
    }
    // 【補足】0 以上 2^53-1（JavaScript の Number.MAX_SAFE_INTEGER）以下の整数のみ許可する。
    // ワーカー側が Node.js（JavaScript）で、数値が安全に表現できる範囲に制限しているため。
    // text() は空でない文字列、decimal() は 64 ビットに収まる 10 進文字列（inode 用）であることを検証する。
    private static long number(JsonNode value) {
        require(value != null && value.isIntegralNumber() && value.canConvertToLong()
                && value.longValue() >= 0 && value.longValue() <= 9_007_199_254_740_991L);
        return value.longValue();
    }
    private static void decimal(JsonNode value) {
        require(value != null && value.isTextual() && value.textValue().matches("0|[1-9][0-9]{0,19}")
                && new java.math.BigInteger(value.textValue()).bitLength() <= 64);
    }
    private static void empty(JsonNode value) { require(value.isArray() && value.isEmpty()); }
}
