package com.alibaba.qwen.code.managedagent.contracts.persistence;

import com.fasterxml.jackson.core.JsonFactory;
import com.fasterxml.jackson.core.StreamReadFeature;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.networknt.schema.Schema;
import com.networknt.schema.SchemaRegistry;
import com.networknt.schema.SpecificationVersion;
import org.apache.commons.codec.digest.DigestUtils;

import java.io.IOException;
import java.io.InputStream;
import java.math.BigDecimal;
import java.math.BigInteger;
import java.nio.ByteBuffer;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.text.Normalizer;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Set;

// 【補足】このファイルの役割: 「ツール公開（tool publication）」プロトコル managed-tool-publication/1 の
// メッセージ（JSON）を厳密に検証する契約（contract）クラス。ツール公開とは、ランタイムで実行した
// Shell / Monitor ツールの出力（標準出力・標準エラーなど）を、管理サーバー側のストレージへ
// 逐次アップロードして保存する仕組み。内部 API /internal/managed-tool-publications/v1/... で使われる。
// 主な利用元: persistence/.../ToolPublicationStore（request / grant の検証）、
// server/.../api/ToolPublicationController、persistence/.../JdbcManagedToolResultStore など。
// TypeScript 側（packages/cli）にも同じ規則の実装があり、両者が同じ入力を受理・拒否するよう揃えている。
// 方針: 未知のキーは一切許さない（closed）、数値・ID・ダイジェストの形式と範囲を厳密に確認し、
// 違反はすべて ContractViolationException（IllegalArgumentException のサブクラス）にする。
public final class ToolPublicationContract {
    // 【補足】プロトコル名と版。各メッセージの "publication" フィールドがこれと一致する必要がある。
    public static final String PROTOCOL = "managed-tool-publication/1";
    /** The tool families a capture publication may bind to. Every reserve-path
     * gate must take the family list from here — a second hard-coded copy is
     * how the Monitor reserve came to be refused one layer below the payload
     *
     * 日本語
     * キャプチャーの公開時に紐付けられるツールのファミリー。予約経路のすべてのゲートがここから一覧を取得する。他の箇所にも一覧を
     * 直接記述したために、ペイロード契約の 1 層下で Monitor の予約が拒否されたことがある（#13533、A1）。
     * contract (#13533, A1). */
    public static final Set<String> PUBLISHABLE_TOOL_NAMES = Set.of(
            "run_shell_command", "monitor");
    // 【補足】サイズ・個数の上限:
    //   MAX_BODY_BYTES    … 1 メッセージ（JSON）の最大 64KiB
    //   MAX_CAPTURE_BYTES … 取得する出力の最大 2TiB（1 << 41）
    //   PRODUCER_BYTES / ADMISSION_BYTES … メタデータ用に割り当てる固定バイト数（grant で一致を確認）
    //   MAX_COUNT         … JavaScript の安全な整数の上限（2^53-1）未満。TS 側と数値を正確にやり取りするため
    public static final int MAX_BODY_BYTES = 64 * 1024;
    public static final long MAX_CAPTURE_BYTES = 1L << 41;
    public static final long PRODUCER_BYTES = 2_686_976;
    public static final long ADMISSION_BYTES = 2_097_152;
    public static final long MAX_COUNT = 9_007_199_254_740_990L;
    // 【補足】重複キー（{"a":1,"a":2}）をエラーにする設定の JSON パーサー。重複キーは実装ごとに
    // 解釈（先勝ち・後勝ち）が違い、検証をすり抜ける原因になるため拒否する。
    private static final ObjectMapper JSON = new ObjectMapper(JsonFactory.builder()
            .enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION).build());
    // 【補足】binding（公開物とツール実行の紐付け情報）が持つべきキーの完全な集合。
    private static final Set<String> BINDING_KEYS = Set.of("publication",
            "publicationId", "sessionKey", "turnId", "executionCallId",
            "modelCallId", "runtimeBindingId", "reference", "bindingGeneration",
            "captureId", "revision", "captureScope", "capturePolicy", "argsRef",
            "requestDigest", "writerId", "writerGeneration", "activationId",
            "activationEpoch", "intentSequence", "checkpointRef");
    // 【補足】ツール結果（manifest / page / result）を検証する JSON Schema。クラスロード時に
    // リソース /contracts/managed-tool-result-v1.schema.json から一度だけ読み込む。
    private static final JsonNode RESULT_SCHEMA = resultSchema();

    private ToolPublicationContract() {
    }

    public static JsonNode parseBytes(String kind, byte[] bytes) {
        require(bytes.length <= MAX_BODY_BYTES, "Publication body is too large");
        return parse(kind, readJson(bytes));
    }

    // 【補足】kind（binding / request / grant）に応じて検証し、問題なければ複製（deepCopy）を返す。
    // 複製を返すのは、呼び出し元が後で元の JsonNode を変更しても検証済みの値に影響しないようにするため。
    public static JsonNode parse(String kind, JsonNode value) {
        require(value != null && value.toString().getBytes(StandardCharsets.UTF_8)
                .length <= MAX_BODY_BYTES, "Publication body is too large");
        switch (kind) {
            case "binding" -> binding(value);
            case "request" -> request(value);
            case "grant" -> grant(value);
            default -> throw new ContractViolationException("Unknown publication record");
        }
        return value.deepCopy();
    }

    // 【補足】binding の検証。公開物（publicationId）を、どのセッション・ターン・ツール呼び出し・
    // ランタイムに紐づけるかを表す。主な確認: スコープキー（tenant/workspace/session）、各種 ID、
    // ツール引数のダイジェスト（argsDigest / requestDigest は "sha256:<hex>" 形式）、
    // bindingGeneration（1 以上で long に収まる 10 進数文字列）、取得ポリシー（process_pipes /
    // complete_required のみ対応）、引数とチェックポイントへの参照（ref）、各種カウンター。
    private static void binding(JsonNode b) {
        closed(b, BINDING_KEYS);
        protocol(b);
        token(b.get("publicationId"));
        scope(b.get("sessionKey"));
        for (String key : List.of("turnId", "executionCallId", "modelCallId",
                "runtimeBindingId", "writerId", "activationId")) {
            id(b.get(key));
        }
        JsonNode reference = b.get("reference");
        closed(reference, Set.of("sessionId", "promptId", "callId", "argsDigest"));
        for (String key : List.of("sessionId", "promptId", "callId")) {
            id(reference.get(key));
        }
        wireDigest(reference.get("argsDigest"));
        wireDigest(b.get("requestDigest"));
        String generation = id(b.get("bindingGeneration"));
        require(generation.matches("[1-9][0-9]{0,18}")
                && new BigInteger(generation).compareTo(BigInteger.valueOf(Long.MAX_VALUE))
                <= 0, "Invalid binding generation");
        token(b.get("captureId"));
        require(count(b.get("revision"), 1) == 1, "Invalid revision");
        require("process_pipes".equals(text(b, "captureScope"))
                && "complete_required".equals(text(b, "capturePolicy")),
                "Unsupported capture policy");
        ref(b.get("argsRef"), "managed-tool-input");
        ref(b.get("checkpointRef"), "managed-checkpoint");
        for (String key : List.of("writerGeneration", "activationEpoch", "intentSequence")) {
            count(b.get(key), MAX_COUNT);
        }
    }

    // 【補足】ランタイムからの要求の検証。operation は次のいずれか:
    //   reserve           … 公開枠の予約。binding と取得予定バイト数を含み、binding の所有者
    //                       （sessionKey / writerId / writerGeneration）が要求の owner と一致すること
    //   renew             … 予約の延長
    //   fence             … 以後の書き込みを締め切る
    //   close_not_started … 開始しないまま閉じる
    // owner（writerId と世代）は、古い世代のランタイムからの要求を排除するために使う。
    private static void request(JsonNode r) {
        String op = text(r, "operation");
        if ("reserve".equals(op)) {
            closed(r, Set.of("publication", "operation", "sessionKey", "owner",
                    "binding", "captureBytes"));
            binding(r.get("binding"));
            count(r.get("captureBytes"), MAX_CAPTURE_BYTES);
        } else {
            require(Set.of("renew", "fence", "close_not_started").contains(op),
                    "Invalid publication operation");
            closed(r, Set.of("publication", "operation", "sessionKey", "owner",
                    "publicationId"));
            token(r.get("publicationId"));
        }
        protocol(r);
        scope(r.get("sessionKey"));
        JsonNode owner = r.get("owner");
        closed(owner, Set.of("writerId", "writerGeneration"));
        id(owner.get("writerId"));
        count(owner.get("writerGeneration"), MAX_COUNT);
        if ("reserve".equals(op)) {
            JsonNode b = r.get("binding");
            require(b.get("sessionKey").equals(r.get("sessionKey"))
                    && b.get("writerId").equals(owner.get("writerId"))
                    && b.get("writerGeneration").decimalValue()
                    .compareTo(owner.get("writerGeneration").decimalValue()) == 0,
                    "Reservation owner conflicts");
        }
    }

    // 【補足】サーバーがランタイムに返す許可（grant）の検証。state が OPEN のときだけ有効期限
    // （expiresAt、ミリ秒の時刻）を持ち、FENCED / NOT_STARTED では null。メタデータ用の割り当てバイト数が
    // 定数と一致することも確認する。
    private static void grant(JsonNode g) {
        closed(g, Set.of("publication", "publicationId", "bindingDigest", "state",
                "expiresAt", "captureBytes", "producerBytes", "admissionBytes"));
        protocol(g);
        token(g.get("publicationId"));
        digest(g.get("bindingDigest"));
        String state = text(g, "state");
        require(Set.of("OPEN", "FENCED", "NOT_STARTED").contains(state),
                "Invalid publication state");
        if ("OPEN".equals(state)) {
            count(g.get("expiresAt"), 8_640_000_000_000_000L);
        } else {
            require(g.get("expiresAt").isNull(), "Closed grant has an expiry");
        }
        count(g.get("captureBytes"), MAX_CAPTURE_BYTES);
        require(count(g.get("producerBytes"), MAX_COUNT) == PRODUCER_BYTES
                && count(g.get("admissionBytes"), MAX_COUNT) == ADMISSION_BYTES,
                "Metadata allocation conflicts");
    }

    // 【補足】ツール呼び出しの元のペイロード（{"toolName":..,"input":{..}}、256KiB まで）が binding と整合するか検証する。
    //   1. ツール名が公開可能なもの（Shell / Monitor）で、入力がそのツールの許可された形であること
    //   2. ペイロードのバイト列の SHA-256 が binding.requestDigest と一致すること
    //   3. 入力を正規化（キーをソート、数値を整数化）した JSON の SHA-256 が binding.reference.argsDigest と一致すること
    // これにより「binding に書かれた呼び出し」と「実際の呼び出し内容」のすり替えを防ぐ。
    public static void requirePayload(JsonNode binding, String payload) {
        binding(binding);
        byte[] bytes = payload.getBytes(StandardCharsets.UTF_8);
        require(bytes.length <= 256 * 1024 && payload.equals(new String(bytes,
                StandardCharsets.UTF_8)), "Invalid payload encoding");
        JsonNode body = readJson(bytes);
        closed(body, Set.of("toolName", "input"));
        require(body.get("input") != null && body.get("input").isObject(),
                "Shell input is invalid");
        JsonNode input = body.get("input");
        String toolName = text(body, "toolName");
        // H3: the detached capture family publishes background Shell and
        // Monitor payloads beside the foreground Shell; each family keeps its
        // own closed input shape. Admission takes the family list from one
        // place — the store's checkpoint gate reads the same constant, and a
        // second hard-coded copy is what refused the Monitor reserve one layer
        // below this contract (#13533).
        //
        // 日本語
        // H3。分離実行用のキャプチャーで、フォアグラウンド Shell に
        // 加えてバックグラウンド Shell と Monitor のペイロードを
        // 公開する。各ファミリーに許す入力形式は個別に定義する。
        // 受理時のファミリー一覧は一元化し、ストアのチェックポイントゲートも
        // 同じ定数を参照する。以前は別の箇所でも一覧を直接記述していたため、
        // この契約の 1 層下で Monitor の予約が拒否された（#13533）。
        require(PUBLISHABLE_TOOL_NAMES.contains(toolName),
                "Only Shell and Monitor payloads can publish");
        if ("run_shell_command".equals(toolName)) {
            requireShellInput(input);
        } else if ("monitor".equals(toolName)) {
            requireMonitorInput(input);
        } else {
            throw new IllegalArgumentException("Publishable tool lacks a contract arm");
        }
        require(("sha256:" + sha256(bytes)).equals(text(binding, "requestDigest")),
                "Original payload digest conflicts");
        require(("sha256:" + sha256(canonicalText(canonical(input)).getBytes(StandardCharsets.UTF_8)))
                .equals(text(binding.path("reference"), "argsDigest")),
                "Canonical Shell input digest conflicts");
    }

    // 【補足】run_shell_command の入力: command（必須、空文字不可）、timeout（1〜600000 ミリ秒）、
    // description、is_background、directory（空文字不可）以外のキーは不可。
    private static void requireShellInput(JsonNode input) {
        require(input.has("command") && input.get("command").isTextual()
                && !input.get("command").textValue().isEmpty(), "Shell command is invalid");
        input.fieldNames().forEachRemaining(name -> require(
                Set.of("command", "timeout", "description", "is_background", "directory")
                        .contains(name), "Shell input field is invalid"));
        boundedIntField(input, "timeout", 600_000, "Shell timeout is invalid");
        require(!input.has("description") || input.get("description").isTextual(),
                "Shell description is invalid");
        require(!input.has("is_background") || input.get("is_background").isBoolean(),
                "Shell background flag is invalid");
        require(!input.has("directory") || input.get("directory").isTextual()
                && !input.get("directory").textValue().isEmpty(), "Shell directory is invalid");
    }

    // 【補足】monitor ツールの入力: command（必須）、description、max_events（1〜10000）、
    // idle_timeout_ms（1〜600000）、directory、is_monitor 以外のキーは不可。
    private static void requireMonitorInput(JsonNode input) {
        require(input.has("command") && input.get("command").isTextual()
                && !input.get("command").textValue().isEmpty(), "Monitor command is invalid");
        input.fieldNames().forEachRemaining(name -> require(
                Set.of("command", "description", "max_events", "idle_timeout_ms", "directory",
                        "is_monitor")
                        .contains(name), "Monitor input field is invalid"));
        require(!input.has("description") || input.get("description").isTextual(),
                "Monitor description is invalid");
        require(!input.has("is_monitor") || input.get("is_monitor").isBoolean(),
                "Monitor marker is invalid");
        boundedIntField(input, "max_events", 10_000, "Monitor max_events is invalid");
        boundedIntField(input, "idle_timeout_ms", 600_000, "Monitor idle timeout is invalid");
        require(!input.has("directory") || input.get("directory").isTextual()
                && !input.get("directory").textValue().isEmpty(), "Monitor directory is invalid");
    }

    /**
     * An optional integral-valued numeric field bounded below by 1. Integral
     * doubles (6e5, 600000.0) are the same integer the TypeScript mirror
     * accepts after JSON.parse normalization — the wire spelling is pinned
     * again by the request digest, so accepting the integral form here keeps
     * the two implementations' accepted families identical.
     *
     * 日本語
     * 1 以上の整数値を取る任意の数値フィールド。6e5 や 600000.0 など、整数に等しい double も、
     * TypeScript 側で JSON.parse が正規化した後に受け付ける整数と同じ値。
     * 通信上の表記は要求ダイジェストで別途固定されるため、ここで整数値を受け付ければ両実装が同じ範囲を受理する。
     */
    private static void boundedIntField(JsonNode input, String key, long maximum, String reason) {
        JsonNode value = input.get(key);
        if (value == null) {
            return;
        }
        BigDecimal number = value.isNumber() && Double.isFinite(value.doubleValue())
                ? value.decimalValue() : null;
        require(number != null && number.stripTrailingZeros().scale() <= 0
                && number.compareTo(BigDecimal.ONE) >= 0
                && number.compareTo(BigDecimal.valueOf(maximum)) <= 0, reason);
    }

    // 【補足】binding を検証・正規化した JSON の SHA-256（16 進）。grant の bindingDigest として、
    // 許可がどの binding に対するものかを示すのに使う。
    public static String bindingDigest(JsonNode binding) {
        return sha256(canonicalText(canonical(parse("binding", binding)))
                .getBytes(StandardCharsets.UTF_8));
    }

    // 【補足】公開用トークン（256 ビットの乱数を Base64URL・パディングなしで 43 文字にしたもの）を検証し、
    // その SHA-256 を返す。DB にはトークン自体ではなくハッシュだけを保存する（漏洩時の悪用を防ぐ）【推測】。
    public static String tokenHash(String token) {
        require(token != null && token.matches("[A-Za-z0-9_-]{43}"),
                "Invalid publication token");
        byte[] bytes = Base64.getUrlDecoder().decode(token);
        require(bytes.length == 32 && Base64.getUrlEncoder()
                .withoutPadding().encodeToString(bytes).equals(token),
                "Publication token must encode 256 bits");
        return sha256(token.getBytes(StandardCharsets.UTF_8));
    }

    public static JsonNode readJson(byte[] bytes) {
        return readJson(bytes, 0, bytes.length);
    }

    // 【補足】バイト列を厳密に JSON として読む。不正な UTF-8 はエラーにし（置換文字で黙って直さない）、
    // JSON の後ろに余計なトークンが続く場合もエラーにする（FAIL_ON_TRAILING_TOKENS）。
    public static JsonNode readJson(byte[] bytes, int offset, int length) {
        try {
            String text = StandardCharsets.UTF_8.newDecoder()
                    .onMalformedInput(CodingErrorAction.REPORT)
                    .onUnmappableCharacter(CodingErrorAction.REPORT)
                    .decode(ByteBuffer.wrap(bytes, offset, length)).toString();
            return JSON.reader().with(DeserializationFeature
                    .FAIL_ON_TRAILING_TOKENS).readTree(text);
        } catch (IOException error) {
            throw new ContractViolationException("Invalid publication JSON", error);
        }
    }

    // 【補足】ツール結果のレコード（manifest / page / result のいずれか）を JSON Schema（Draft 2020-12）で検証する。
    // 全体スキーマの $defs から kind に対応する定義だけを $ref で参照する小さなスキーマを組み立てて使う。
    public static JsonNode parseToolResult(String kind, byte[] bytes, int maxBytes) {
        require(Set.of("manifest", "page", "result").contains(kind)
                && bytes != null && bytes.length <= maxBytes, "Invalid tool-result record size");
        JsonNode value = readJson(bytes);
        ObjectNode selected = JSON.createObjectNode().put("$schema", "https://json-schema.org/draft/2020-12/schema")
                // 【補足】例: kind="page" なら {"$ref":"#/$defs/page","$defs":{...全定義...}} というスキーマになる。
                .put("$ref", "#/$defs/" + kind);
        selected.set("$defs", RESULT_SCHEMA.path("$defs"));
        Schema schema = SchemaRegistry.withDefaultDialect(SpecificationVersion.DRAFT_2020_12).getSchema(selected);
        require(schema.validate(value).isEmpty(), "Invalid tool-result " + kind);
        return value;
    }

    private static JsonNode resultSchema() {
        try (InputStream stream = ToolPublicationContract.class.getResourceAsStream(
                "/contracts/managed-tool-result-v1.schema.json")) {
            if (stream == null) {
                throw new IllegalStateException("Tool-result schema is missing");
            }
            return JSON.readTree(stream);
        } catch (IOException error) {
            throw new IllegalStateException("Tool-result schema could not be read", error);
        }
    }

    public static String sha256(byte[] bytes) {
        return DigestUtils.sha256Hex(bytes);
    }

    // 【補足】JSON を正規化する: オブジェクトのキーを辞書順に並べ、数値は整数（long）に揃える。
    // ダイジェストが表記の違い（キー順や 6e5 と 600000 など）に左右されないようにするため。
    // 【補足】配列の中身は再帰的に正規化しない（Shell / Monitor の入力に配列がない前提と【推測】）。
    private static JsonNode canonical(JsonNode node) {
        if (!node.isObject()) {
            return node.isNumber() ? JSON.getNodeFactory().numberNode(node.longValue()) : node;
        }
        ObjectNode result = JSON.createObjectNode();
        List<String> names = new ArrayList<>();
        node.fieldNames().forEachRemaining(names::add);
        names.sort(String::compareTo);
        names.forEach(name -> result.set(name, canonical(node.get(name))));
        return result;
    }

    // 【補足】正規化した JSON を、TypeScript の JSON.stringify と同じ文字列表現にする（空白なし、
    // 制御文字は \b \t \n \f \r か \uXXXX、対になっていないサロゲートも \uXXXX でエスケープ）。
    // Java と TypeScript で同じダイジェストを得るため、Jackson の出力に頼らず自前で文字列化している。
    private static String canonicalText(JsonNode node) {
        if (node.isTextual()) {
            String value = node.textValue();
            StringBuilder result = new StringBuilder("\"");
            for (int i = 0; i < value.length(); i++) {
                char c = value.charAt(i);
                if (c == '"' || c == '\\') {
                    result.append('\\').append(c);
                } else if (c == '\b') {
                    result.append("\\b");
                } else if (c == '\t') {
                    result.append("\\t");
                } else if (c == '\n') {
                    result.append("\\n");
                } else if (c == '\f') {
                    result.append("\\f");
                } else if (c == '\r') {
                    result.append("\\r");
                } else if (c < 0x20 || Character.isSurrogate(c)
                        && !(Character.isHighSurrogate(c) && i + 1 < value.length()
                                && Character.isLowSurrogate(value.charAt(i + 1)))
                        && !(Character.isLowSurrogate(c) && i > 0
                                && Character.isHighSurrogate(value.charAt(i - 1)))) {
                    result.append("\\u");
                    for (int shift = 12; shift >= 0; shift -= 4) {
                        result.append(Character.forDigit((c >> shift) & 15, 16));
                    }
                } else {
                    result.append(c);
                }
            }
            return result.append('"').toString();
        }
        if (node.isObject()) {
            List<String> fields = new ArrayList<>();
            node.fieldNames().forEachRemaining(fields::add);
            List<String> parts = new ArrayList<>();
            for (String field : fields) {
                parts.add(canonicalText(JSON.getNodeFactory().textNode(field)) + ":"
                        + canonicalText(node.get(field)));
            }
            return "{" + String.join(",", parts) + "}";
        }
        if (node.isArray()) {
            List<String> parts = new ArrayList<>();
            node.forEach(item -> parts.add(canonicalText(item)));
            return "[" + String.join(",", parts) + "]";
        }
        return node.toString();
    }

    // 【補足】別に保存したリソース（ツール引数やチェックポイント）への参照を検証する。
    // 種類・スキーマ版・サイズ（種類ごとの上限以内）・ダイジェストを確認する。
    private static void ref(JsonNode r, String kind) {
        closed(r, Set.of("resourceId", "kind", "schemaVersion", "byteLength", "digest"));
        id(r.get("resourceId"));
        require(kind.equals(text(r, "kind")) && count(r.get("schemaVersion"), 1) == 1,
                "Invalid publication resource kind");
        count(r.get("byteLength"), ManagedSessionStoreModels.inlineResourceBytes(kind));
        digest(r.get("digest"));
    }

    private static void protocol(JsonNode r) {
        require(PROTOCOL.equals(text(r, "publication")), "Invalid publication protocol");
    }

    private static void scope(JsonNode key) {
        closed(key, Set.of("tenantId", "workspaceId", "sessionId"));
        key.forEach(ToolPublicationContract::id);
    }

    // 【補足】node がオブジェクトで、keys とちょうど同じキーの集合を持つこと（不足も余分も不可）。
    private static void closed(JsonNode node, Set<String> keys) {
        require(node != null && node.isObject() && node.size() == keys.size(),
                "Invalid publication fields");
        node.fieldNames().forEachRemaining(key -> require(keys.contains(key),
                "Unknown publication field"));
    }

    // 【補足】ID 文字列の検証: 空でない、制御文字（C0 / DEL / C1）を含まない、サロゲートが正しく対になっている、
    // UTF-8 で 512 バイト以下、Unicode 正規化形式 NFC である（見た目が同じで別のバイト列になる ID を防ぐ）。
    private static String id(JsonNode node) {
        require(node != null && node.isTextual() && !node.textValue().isEmpty(),
                "Invalid publication ID");
        String value = node.textValue();
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            require(c > 31 && (c < 127 || c > 159), "Control character in ID");
            if (Character.isHighSurrogate(c)) {
                require(++i < value.length() && Character.isLowSurrogate(value.charAt(i)),
                        "Invalid ID surrogate");
            } else {
                require(!Character.isLowSurrogate(c), "Invalid ID surrogate");
            }
        }
        require(value.getBytes(StandardCharsets.UTF_8).length <= 512
                && Normalizer.isNormalized(value, Normalizer.Form.NFC), "Invalid ID encoding");
        return value;
    }

    private static void token(JsonNode node) {
        require(id(node).matches("[a-z0-9_-]{1,128}"), "Invalid publication token ID");
    }

    private static void digest(JsonNode node) {
        require(node != null && node.isTextual() && node.textValue().matches("[0-9a-f]{64}"),
                "Invalid publication digest");
    }

    private static void wireDigest(JsonNode node) {
        require(node != null && node.isTextual()
                && node.textValue().matches("sha256:[0-9a-f]{64}"), "Invalid wire digest");
    }

    // 【補足】1 以上 maximum 以下の整数値であることを確認して long で返す。600000.0 のような
    // 整数に等しい小数表記も受け付ける（TypeScript 側の JSON.parse 後の値と範囲を揃えるため）。
    private static long count(JsonNode node, long maximum) {
        BigDecimal value = node != null && node.isNumber()
                && Double.isFinite(node.doubleValue()) ? node.decimalValue() : null;
        require(value != null && value.stripTrailingZeros().scale() <= 0
                && value.compareTo(BigDecimal.ONE) >= 0
                && value.compareTo(BigDecimal.valueOf(maximum)) <= 0,
                "Invalid publication count");
        return value.longValueExact();
    }

    // 【補足】フィールドを文字列で取り出す。存在しなければ空文字（null を返さない）。
    public static String text(JsonNode node, String key) {
        return node == null ? "" : node.path(key).asText("");
    }

    /**
     * Plaintext tenant/workspace/session segments of a publication scope key,
     * joined for OSS object paths. SQL scope keys keep the hashed form; only
     * externalized object keys use this layout.
     *
     * 日本語
     * 公開スコープキーを成すテナント、Workspace、Session の平文セグメント。OSS オブジェクトのパス用に
     * 連結する。SQL のスコープキーはハッシュ形式で保持し、外部に保存するオブジェクトのキーだけがこの構成を使う。
     */
    public static String ossScope(JsonNode key) {
        return text(key, "tenantId") + "/" + text(key, "workspaceId") + "/" + text(key, "sessionId");
    }

    // 【補足】契約違反を表す例外。コンストラクタが private なので、このクラス内（require 等）からしか作れない。
    public static final class ContractViolationException extends IllegalArgumentException {
        private ContractViolationException(String message) {
            super(message);
        }

        private ContractViolationException(String message, Throwable cause) {
            super(message, cause);
        }
    }

    public static void require(boolean condition, String reason) {
        if (!condition) {
            throw new ContractViolationException(reason);
        }
    }
}
