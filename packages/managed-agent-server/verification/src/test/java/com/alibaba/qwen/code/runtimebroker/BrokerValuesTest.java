package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONReader;
import com.alibaba.fastjson2.JSONWriter;
import org.junit.jupiter.api.Test;

import java.math.BigDecimal;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicLong;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: BrokerValues（contracts モジュールの入力値検証ユーティリティ）の単体テスト。
// Runtime Broker は ID や JSON 値を DB 列・JSON 列にそのまま保存するため、受け付ける前に次を保証している:
//   - 各種 ID の最大長（DB の列幅に一致: 64/128/256/512 文字など）、末尾空白の禁止、
//     単独サロゲート（\ud800 など、UTF-16 として壊れた文字）の禁止、null 禁止。
//     末尾空白は MySQL の照合順序で比較時に無視されうるため、別 ID が同一扱いになる事故を防ぐ。
//   - JSON 値として正しく往復（書き出し → 読み戻し）できること。fastjson2 は単独サロゲートを「?」に
//     変えてしまうため、保存前に拒否しないと保存値が黙って変化する。
//   - BigDecimal/BigInteger の桁数・scale が、JDBC コーデックで読み戻せる範囲（±2048 の scale、
//     10000 桁）に収まること。範囲外だと書き込みは成功しても読み出しで失敗し、データが取り出せなくなる。
// 各テストは「上限ちょうどは通る / 1 超えると拒否 / 末尾空白・壊れた文字・null は拒否」の型で並んでいる。
class BrokerValuesTest {
    @Test
    void bindingIdsUseThe128CharacterNoTrailingSpaceBudget() {
        String binding = "b".repeat(128);
        assertEquals(binding, BrokerValues.requireBindingId(binding, "bindingId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireBindingId("b".repeat(129), "bindingId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireBindingId("binding ", "bindingId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireBindingId("bind\ud800ng", "bindingId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireBindingId(null, "bindingId"));
    }

    @Test
    void operationIdsUseThe128CharacterNoTrailingSpaceBudget() {
        String operation = "o".repeat(128);
        assertEquals(operation, BrokerValues.requireOperationId(operation, "operationId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireOperationId("o".repeat(129), "operationId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireOperationId("operation ", "operationId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireOperationId("oper\ud800ation", "operationId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireOperationId(null, "operationId"));
    }

    @Test
    void childRunIdsUseThe256CharacterNoTrailingSpaceBudget() {
        String run = "r".repeat(256);
        assertEquals(run, BrokerValues.requireChildRunId(run, "childRunId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireChildRunId("r".repeat(257), "childRunId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireChildRunId("run ", "childRunId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireChildRunId("r\ud800un", "childRunId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireChildRunId(null, "childRunId"));
    }

    @Test
    void toolCallIdsUseThe128CharacterNoTrailingSpaceBudget() {
        String call = "c".repeat(128);
        assertEquals(call, BrokerValues.requireToolCallId(call, "toolCallId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireToolCallId("c".repeat(129), "toolCallId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireToolCallId("call ", "toolCallId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireToolCallId("c\ud800all", "toolCallId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireToolCallId(null, "toolCallId"));
    }

    @Test
    void runtimeIdentitiesUseThe128CharacterNoTrailingSpaceBudget() {
        String instance = "i".repeat(128);
        assertEquals(instance, BrokerValues.requireRuntimeIdentity(instance, "runtimeInstanceId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireRuntimeIdentity("i".repeat(129), "runtimeInstanceId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireRuntimeIdentity("instance ", "runtimeInstanceId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireRuntimeIdentity("inst\ud800ance", "runtimeInstanceId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireRuntimeIdentity(null, "runtimeInstanceId"));
    }

    @Test
    void idempotencyKeysUseThe128CharacterNoTrailingSpaceBudgetAndAllowUnicode() {
        String key = "k".repeat(128);
        assertEquals(key, BrokerValues.requireIdempotencyKey(key, "idempotencyKey"));
        // Queue keys are not forced to ASCII.
        // キューキーに ASCII の制限はない。
        assertEquals("clé-𝄞-键", BrokerValues.requireIdempotencyKey("clé-𝄞-键", "idempotencyKey"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireIdempotencyKey("k".repeat(129), "idempotencyKey"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireIdempotencyKey("key ", "idempotencyKey"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireIdempotencyKey("k\ud800ey", "idempotencyKey"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireIdempotencyKey(null, "idempotencyKey"));
    }

    @Test
    void workspaceIdsUseThe512CharacterNoTrailingSpaceBudget() {
        String workspace = "w".repeat(512);
        assertEquals(workspace, BrokerValues.requireWorkspaceId(workspace, "workspaceId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireWorkspaceId("w".repeat(513), "workspaceId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireWorkspaceId("workspace ", "workspaceId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireWorkspaceId("work\ud800space", "workspaceId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireWorkspaceId(null, "workspaceId"));
        assertThrows(IllegalArgumentException.class,
                () -> new RuntimeScope("tenant", "workspace ", "1",
                        "/workspace", "digest", "session"));
    }

    @Test
    void storageIdsUseThe256CharacterNoTrailingSpaceBudget() {
        String storage = "s".repeat(256);
        assertEquals(storage, BrokerValues.requireStorageId(storage, "storageId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireStorageId("s".repeat(257), "storageId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireStorageId("storage ", "storageId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireStorageId("stor\ud800age", "storageId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireStorageId(null, "storageId"));
    }

    @Test
    void shortIdsUseThe64CharacterNoTrailingSpaceBudget() {
        String shortId = "s".repeat(64);
        assertEquals(shortId, BrokerValues.requireShortId(shortId, "shortId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireShortId("s".repeat(65), "shortId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireShortId("short ", "shortId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireShortId("sh\ud800ort", "shortId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireShortId(null, "shortId"));
    }

    // 【補足】instanceId はプールのエンドポイント名にも使われるため、長さに加えて文字種（英数字と . : _ - など）
    // も制限される。そのため「é」のような通常の Unicode 文字や空文字も拒否される点が他の ID と異なる。
    @Test
    void instanceIdsUseThePoolEndpointCharsetBudget() {
        String instance = "i".repeat(128);
        assertEquals(instance, BrokerValues.requireInstanceId(instance, "instanceId"));
        assertEquals("pool-1.a:b_c", BrokerValues.requireInstanceId("pool-1.a:b_c", "instanceId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireInstanceId("i".repeat(129), "instanceId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireInstanceId("instance ", "instanceId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireInstanceId("inst\u00e9ance", "instanceId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireInstanceId("", "instanceId"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireInstanceId(null, "instanceId"));
    }

    @Test
    void workerOwnersUseThe128CharacterNoTrailingSpaceBudget() {
        String owner = "w".repeat(128);
        assertEquals(owner, BrokerValues.requireWorkerOwner(owner, "owner"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireWorkerOwner("w".repeat(129), "owner"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireWorkerOwner("worker ", "owner"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireWorkerOwner("wor\ud800ker", "owner"));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requireWorkerOwner(null, "owner"));
    }

    // 【補足】テナント ID は 36 文字（UUID の長さ）までで、スラッシュ・空白・非 ASCII は不可。
    // BrokerValues の判定と RuntimeScope のコンストラクターが同じ規則で拒否することもあわせて確認する。
    @Test
    void tenantIdsUseTheShared36CharacterBudget() {
        String tenant = "t".repeat(36);
        assertTrue(BrokerValues.isTenantId(tenant));
        assertEquals(tenant, BrokerValues.requireTenantId(tenant, "tenantId"));
        RuntimeScope scope = new RuntimeScope(tenant, "workspace", "1",
                "/workspace", "digest", "session");
        assertEquals(tenant, scope.getTenantId());
        for (String invalid : new String[] {null, "", "tenant/a", "tenant a",
                "é", "t".repeat(37)}) {
            assertFalse(BrokerValues.isTenantId(invalid));
            assertThrows(IllegalArgumentException.class,
                    () -> BrokerValues.requireTenantId(invalid, "tenantId"));
            assertThrows(IllegalArgumentException.class,
                    () -> new RuntimeScope(invalid, "workspace", "1",
                            "/workspace", "digest", "session"));
        }
    }

    // 【補足】isWellFormedJson が、文字列値・キー・ネストしたリスト/マップのどこに単独サロゲートがあっても
    // 検出することを確認する。逆に、正しいサロゲートペア（𝄞 や 😀）や null、数値・真偽値は受理する。
    // 配列・Set・char・数値キーの Map などは JSON の値型ではないので、安全側（fail closed）で拒否する。
    @Test
    void wellFormedJsonFindsALoneSurrogateInAnyStringOrKey() {
        for (String lone : List.of("\ud800", "\udbff", "\udc00", "\udfff", "a\udc00\ud800b")) {
            for (Object value : List.of(lone, Map.of("k", lone), Map.of(lone, "v"),
                    List.of("ok", lone), Map.of("k", List.of(Map.of("n", lone))))) {
                assertFalse(BrokerValues.isWellFormedJson(value), value::toString);
                // The writer the Broker uses changes each of them.
                // Broker のライターを使うと、どの値も変化する。
                assertNotEquals(value instanceof String ? lone : value,
                        JSON.parse(JSON.toJSONBytes(value, JSONWriter.Feature.WriteNulls)));
            }
        }
        java.util.Map<String, Object> nulls = new java.util.HashMap<>();
        nulls.put("n", null);
        for (Object value : java.util.Arrays.asList(null, "𝄞", "é", nulls,
                Map.of("键-𝄞", List.of("😀", 1, true, 2.5, new BigDecimal("1.5"))))) {
            assertTrue(BrokerValues.isWellFormedJson(value), String.valueOf(value));
        }
        // The writer serializes these too, and would change "\ud800" in them
        // to '?', but they are not JSON values, so they fail closed.
        // ライターはこれらもシリアライズし、その中の単独サロゲート U+D800 を「?」に変換する。
        // ただし JSON 値ではないため、安全側に倒して拒否する。
        for (Object value : List.of(new String[] {"a"}, java.util.Set.of("a"), 'a',
                Map.of(1, "v"), new StringBuilder("a"), new Object())) {
            assertFalse(BrokerValues.isWellFormedJson(value), value::toString);
        }
    }

    // 【補足】exactLong は JSON 数値が「正確に整数を表すとき」だけ long を返し、それ以外は null を返す。
    // 例: 4 / 4.0 / 4E0 は 4L。4.5 や long の範囲外、Float/Short/Byte（"4F"・"65540S"・"260B" は
    // fastjson2 の型接尾辞付きリテラル）は丸め・桁あふれの恐れがあるので null。
    @Test
    void exactLongReadsOnlyTheIntegerAJsonNumberDenotes() {
        for (String literal : List.of("4", "4.0", "4E0", "4L")) {
            assertEquals(4L, BrokerValues.exactLong(parse(literal)), literal);
        }
        assertEquals(Long.MIN_VALUE,
                BrokerValues.exactLong(parse("-9223372036854775808")));
        // A fraction, a value beyond a long, or a type that may round or
        // wrap, even when it holds 4.
        // 小数、long の範囲外の値、または、保持する値が 4 でも丸めや桁あふれが起こりうる型。
        for (String literal : List.of("4.5", "4.0000000000000001",
                "40000000000000001E-16", "4.0000000000000001D", "4F", "65540S",
                "260B", "9223372036854775808")) {
            assertNull(BrokerValues.exactLong(parse(literal)), literal);
        }
        // The exponent alone decides these, without expanding the digits.
        // 桁を展開しなくても指数だけでこれらの判定が決まる。
        assertNull(BrokerValues.exactLong(new BigDecimal("1E+1000000000")));
        assertNull(BrokerValues.exactLong(new BigDecimal("1E-1000000000")));
        assertNull(BrokerValues.exactLong(new AtomicLong(4)));
        assertNull(BrokerValues.exactLong("4"));
        assertNull(BrokerValues.exactLong(null));
    }

    // 【補足】exactInteger は exactLong と同じ規則だが long の上限がなく、BigDecimal で返す。
    // ストリームのカーソル（位置）のように、long に収まらない大きな整数も正確に扱う必要がある箇所向け。
    @Test
    void exactIntegerReadsTheSameRuleWithoutTheLongBound() {
        for (String literal : List.of("4", "4.0", "4E0", "4L")) {
            assertEquals(0, new BigDecimal(4).compareTo(
                    BrokerValues.exactInteger(parse(literal))), literal);
        }
        // A cursor of any magnitude stays exact: it is never narrowed.
        // カーソルの精度は値の大きさによらず保たれ、狭い型に変換されることはない。
        for (String literal : List.of("9223372036854775808",
                "18446744073709551616")) {
            assertEquals(0, new BigDecimal(literal).compareTo(
                    BrokerValues.exactInteger(parse(literal))), literal);
        }
        assertEquals(0, new BigDecimal("0.00").compareTo(
                BrokerValues.exactInteger(parse("0.00"))));
        assertEquals(0, new BigDecimal("1E+1000000000").compareTo(
                BrokerValues.exactInteger(new BigDecimal("1E+1000000000"))));
        // A fraction, or a type that may round or wrap, even when it holds 4.
        // 小数、または、保持する値が 4 でも丸めや桁あふれが起こりうる型。
        for (String literal : List.of("4.5", "4.0000000000000001",
                "40000000000000001E-16", "4.0000000000000001D", "4F",
                "65540S", "260B")) {
            assertNull(BrokerValues.exactInteger(parse(literal)), literal);
        }
        assertNull(BrokerValues.exactInteger(new BigDecimal("1E-1000000000")));
        assertNull(BrokerValues.exactInteger(new AtomicLong(4)));
        assertNull(BrokerValues.exactInteger("4"));
        assertNull(BrokerValues.exactInteger(null));
    }

    // 【補足】実際の Broker と同じ JsonCodec で {"value": literal} を解析し、得られた数値オブジェクトを取り出す
    // ヘルパー。リテラルがどの Java 型（Integer, BigDecimal, Float など）になるかをコーデックに任せるため。
    private static Object parse(String literal) {
        return JsonCodec.parseObject(("{\"value\":" + literal + "}")
                .getBytes(StandardCharsets.UTF_8), "test").get("value");
    }

    // 【補足】ここから下は immutableMap() が、保存後に読み戻せない大きさの数値を事前に拒否することの検証。
    // scale（小数点以下の桁数。負なら 10 の累乗倍）は ±2048 までが許容範囲。
    @Test
    void acceptsDecimalScalesWithinTheReadableRange() {
        assertDoesNotThrow(() -> BrokerValues.immutableMap(Map.of(
                "fraction", new BigDecimal("0." + "1".repeat(2048)),
                "limit", new BigDecimal("1E+2048"))));
    }

    @Test
    void rejectsDecimalScalesBeyondTheReadableRange() {
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.immutableMap(Map.of("fraction",
                        new BigDecimal("0." + "1".repeat(2049)))));
        // A negative scale is written in plain form as an integer with
        // -scale digits, which the same codec refuses to read back.
        // 負の scale で指数表記を使わず書き出すと、-scale 桁分を持つ整数になり、同じコーデックでは読み戻
        // せない。
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.immutableMap(Map.of("limit",
                        new BigDecimal("1E+2049"))));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.immutableMap(Map.of("limit",
                        new BigDecimal("1E+100000"))));
    }

    @Test
    void rejectsTheMinimumIntegerScaleBeforeSerializing() {
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.immutableMap(Map.of("scale",
                        new BigDecimal(BigInteger.ONE, Integer.MIN_VALUE))));
    }

    @Test
    void rejectsOutOfRangeScalesNestedInListsAndMaps() {
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.immutableMap(Map.of("list",
                        List.of(new BigDecimal("1E+100000")))));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.immutableMap(Map.of("map",
                        Map.of("scale", new BigDecimal("1E+100000")))));
    }

    // 【補足】上の拒否規則の根拠を示すテスト。実際に指数表記なしで書き出した JSON を fastjson2 で読むと
    // 「Number literal too long」で失敗する、というライブラリ側の挙動を固定している。
    @Test
    void plainFormOfANegativeScaleIsUnreadable() {
        // JdbcToolExecutionRepository writes BigDecimal values in plain
        // form, so 1E+100000 becomes a 100001-digit integer literal.
        // JdbcToolExecutionRepository は BigDecimal を指数表記なしで書くため、1E+100000 は 100001
        // 桁の整数リテラルになる。
        String json = JSON.toJSONString(
                Map.of("scale", new BigDecimal("1E+100000")),
                JSONWriter.Feature.WriteBigDecimalAsPlain);
        assertTrue(json.length() > 100000);
        Exception exception = assertThrows(Exception.class,
                () -> JSON.parseObject(json,
                        JSONReader.Feature.DisableReferenceDetect));
        assertTrue(exception.getMessage().contains(
                "Number literal too long"));
    }

    @Test
    void acceptsValuesWhosePlainFormFitsTheReaderDigitBudget() {
        assertDoesNotThrow(() -> BrokerValues.immutableMap(Map.of(
                "integer", BigInteger.TEN.pow(9999).negate(),
                "wide", new BigDecimal(new BigInteger("9".repeat(7952)), -2048),
                "mixed", new BigDecimal(new BigInteger("9".repeat(10000)), 2048))));
    }

    @Test
    void rejectsValuesWhosePlainFormExceedsTheReaderDigitBudget() {
        // Each clears the ±2048 scale bound but writes more than 10000
        // digits, which the JDBC codec then refuses to read back.
        // どちらも scale が ±2048 以内でも、書き出すと 10000 桁を超え、JDBC コーデックが読み戻しを拒否
        // する。
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.immutableMap(Map.of("integer",
                        BigInteger.TEN.pow(10000))));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.immutableMap(Map.of("integer",
                        BigInteger.TEN.pow(10000).negate())));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.immutableMap(Map.of("wide",
                        new BigDecimal(new BigInteger("9".repeat(7953)), -2048))));
        // The v2 wire literal "9{8000}E+2047" parses under
        // UseBigDecimalForDoubles to precision 8000, scale -2047.
        // v2 の通信形式のリテラル「9{8000}E+2047」は、UseBigDecimalForDoubles で解析すると精度 8000、
        // scale -2047 になる。
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.immutableMap(Map.of("wire",
                        new BigDecimal(new BigInteger("9".repeat(8000)), -2047))));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.immutableMap(Map.of("mixed",
                        new BigDecimal(new BigInteger("9".repeat(10001)), 2048))));
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.immutableMap(Map.of("list", List.of(
                        new BigDecimal(BigInteger.TEN.pow(10000))))));
    }

    // 【補足】BrokerValues の桁数上限（10000 桁）が fastjson2 の読み取り上限と一致していることを、
    // 境界値（上限ちょうど / 1 桁超え）で直接確かめる。ライブラリ更新で上限が変わったらここで検出できる。
    @Test
    void digitBudgetMatchesTheCodecReader() {
        for (Object value : List.of(BigInteger.TEN.pow(9999).negate(),
                new BigDecimal(new BigInteger("9".repeat(7952)), -2048),
                new BigDecimal(new BigInteger("9".repeat(10000)), 2048))) {
            String json = JSON.toJSONString(Map.of("v", value),
                    JSONWriter.Feature.WriteBigDecimalAsPlain);
            assertDoesNotThrow(() -> JSON.parseObject(json,
                    JSONReader.Feature.DisableReferenceDetect));
        }
        for (Object value : List.of(BigInteger.TEN.pow(10000),
                new BigDecimal(new BigInteger("9".repeat(7953)), -2048),
                new BigDecimal(new BigInteger("9".repeat(10001)), 2048))) {
            String json = JSON.toJSONString(Map.of("v", value),
                    JSONWriter.Feature.WriteBigDecimalAsPlain);
            assertThrows(Exception.class, () -> JSON.parseObject(json,
                    JSONReader.Feature.DisableReferenceDetect));
        }
    }
}
