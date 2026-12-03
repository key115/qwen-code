package com.alibaba.qwen.code.runtimebroker;

import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;

// 【補足】このファイルの役割: RuntimeExecutionStatus.from()（ランタイムから返るツール実行状態の Map を検証・正規化する処理）の単体テスト。
// ランタイム（Node.js 側の qwen-code プロセス）から JSON で届く {"state": ..., "result": ...} は信頼できない入力なので、
// 形が少しでも崩れていれば IllegalArgumentException で拒否し、正しければ不変（immutable）なスナップショットとして保持する。
// 不変条件: state が "settled"（完了）のときだけ result（Map）を持ち、それ以外の状態では result キー自体が存在しない。
class RuntimeExecutionStatusTest {
    // 【補足】完了（SETTLED）以外のすべての状態（prepared/executing/cancel_requested/unknown）が、
    // result なしで受理されることを確認する。enum の値を全列挙するので、将来状態が増えても自動的に検証対象になる。
    @Test
    void acceptsEveryNonTerminalStateWithoutAResult() {
        for (RuntimeExecutionStatus.State state : RuntimeExecutionStatus.State.values()) {
            if (state == RuntimeExecutionStatus.State.SETTLED) {
                continue;
            }
            var status = RuntimeExecutionStatus.from(Map.of("state", state.wireName()));
            assertEquals(state, status.state());
            assertNull(status.result());
        }
    }

    // 【補足】result を入れ子（Map の中の List の中の Map）まで再帰的にコピーした不変スナップショットとして保持することを確認する。
    // 手順: (1) 可変な Map/List で result を作って from() に渡す → (2) 渡した後に元のオブジェクトを書き換える
    // → (3) status 側の値は変わっていない → (4) status 側を書き換えようとすると UnsupportedOperationException。
    // 無いと困ること: 呼び出し元が後で Map を変更すると、保存済みの実行結果が知らないうちに変わってしまう。
    @Test
    @SuppressWarnings("unchecked")
    void takesARecursiveImmutableSnapshotOfTheDynamicResult() {
        Map<String, Object> nested = new LinkedHashMap<>();
        nested.put("detail", null);
        List<Object> items = new ArrayList<>();
        items.add(nested);
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("executionStatus", "success");
        result.put("items", items);

        var status = RuntimeExecutionStatus.from(Map.of(
                "state", "settled", "result", result));
        result.put("executionStatus", "error");
        items.add("later");
        nested.put("detail", "changed");

        assertEquals("success", status.result().get("executionStatus"));
        List<?> savedItems = (List<?>) status.result().get("items");
        assertEquals(1, savedItems.size());
        assertNull(((Map<?, ?>) savedItems.get(0)).get("detail"));
        assertThrows(UnsupportedOperationException.class,
                () -> status.result().put("later", true));
        assertThrows(UnsupportedOperationException.class,
                () -> ((List<Object>) savedItems).add("later"));
        assertThrows(UnsupportedOperationException.class,
                () -> ((Map<String, Object>) savedItems.get(0)).put("detail", "changed"));
    }

    // 【補足】不正な形の入力をすべて拒否することを確認する。invalid リストの各要素の意味:
    // - nullKey: キーに null が含まれる / Map.of(): state が無い / state が文字列でない(1)
    // - "acknowledged": 未知の状態名 / "reason": 許可されていない余分なキー
    // - settled なのに result が無い・文字列・null / executing なのに result がある（null や空 Map でも不可）
    // 「キーが存在して値が null」も「result あり」とみなして拒否する点に注意（containsKey で判定しているため）。
    @Test
    void rejectsInvalidShapesAndPresentNullResults() {
        Map<String, Object> nullKey = new HashMap<>();
        nullKey.put("state", "unknown");
        nullKey.put(null, "value");
        Map<String, Object> settledNull = new HashMap<>();
        settledNull.put("state", "settled");
        settledNull.put("result", null);
        Map<String, Object> executingNull = new HashMap<>();
        executingNull.put("state", "executing");
        executingNull.put("result", null);
        List<Map<String, Object>> invalid = List.of(nullKey, Map.of(),
                Map.of("state", 1), Map.of("state", "acknowledged"),
                Map.of("state", "unknown", "reason", "missing"),
                Map.of("state", "settled"),
                Map.of("state", "settled", "result", "success"),
                settledNull, executingNull,
                Map.of("state", "executing", "result", Map.of()),
                Map.of("state", "executing", "result", "later"));
        assertThrows(IllegalArgumentException.class,
                () -> RuntimeExecutionStatus.from(null));
        for (Map<String, Object> status : invalid) {
            assertThrows(IllegalArgumentException.class,
                    () -> RuntimeExecutionStatus.from(status), status.toString());
        }
    }

    // 【補足】result の中身が JSON として表現できない値なら拒否することを確認する:
    // 任意の Java オブジェクト（new Object()）、NaN（JSON に存在しない数値）、文字列以外のキーを持つ Map。
    // 不変コピー作成時（BrokerValues.immutableMap）に値の種類を検査している。
    @Test
    void rejectsInvalidJsonInsideAResult() {
        Map<Object, Object> nonStringKey = new HashMap<>();
        nonStringKey.put(1, "bad");
        assertThrows(IllegalArgumentException.class,
                () -> RuntimeExecutionStatus.from(Map.of("state", "settled",
                        "result", Map.of("value", new Object()))));
        assertThrows(IllegalArgumentException.class,
                () -> RuntimeExecutionStatus.from(Map.of("state", "settled",
                        "result", Map.of("value", Double.NaN))));
        assertThrows(IllegalArgumentException.class,
                () -> RuntimeExecutionStatus.from(Map.of("state", "settled",
                        "result", nonStringKey)));
    }
}
