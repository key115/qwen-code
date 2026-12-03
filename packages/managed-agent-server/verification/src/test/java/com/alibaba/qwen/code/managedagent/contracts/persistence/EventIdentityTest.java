package com.alibaba.qwen.code.managedagent.contracts.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.EventIdentity.Identity;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: EventIdentity.of()（contracts/persistence）が、ストリーミングイベントごとに
// 「どのアイテム（item）の、どのコンテンツパート（content part）に属するか」という識別子を決める規則を検証するテスト。
// LLM の応答は item.output_text.delta（本文の差分）や item.reasoning.delta（思考過程の差分）が細切れに届くため、
// 連続する同種の差分を 1 つのパートにまとめ、種類が変わったら新しいパートを始める必要がある。
// パート ID は「part_<ターン>_<種別>_<そのパートを始めたイベントのシーケンス番号>」、
// アシスタント応答の item ID は「item_<ターン>_assistant」という決定的（同じ入力なら同じ値）な形式。
// 引数 previous には直前のイベントの Identity を渡し、パートを継続するかどうかの判定に使う。
class EventIdentityTest {
    private static final String TURN = "turn_a";
    private static final String ASSISTANT = "item_turn_a_assistant";

    // 【補足】同種のテキスト差分が続く限り、最初の差分のシーケンス番号を使った同じパート ID を引き継ぐことを検証する。
    // 例: 本文(3) 本文(4) → part_..._output_text_3、思考(5) 思考(6) → part_..._reasoning_5、
    //     その後の本文(7) は新しいパート part_..._output_text_7 になる。
    @Test
    void textDeltasContinueThePartOfTheDeltaBeforeThem() {
        Identity first = of("item.output_text.delta", 3, text("a"), null);
        Identity second = of("item.output_text.delta", 4, text("b"), first);
        Identity thought = of("item.reasoning.delta", 5, text("c"), second);
        Identity more = of("item.reasoning.delta", 6, text("d"), thought);
        Identity after = of("item.output_text.delta", 7, text("e"), more);

        assertThat(first).isEqualTo(new Identity("item.output_text.delta",
                ASSISTANT, "part_turn_a_output_text_3"));
        assertThat(second.contentPartId())
                .isEqualTo("part_turn_a_output_text_3");
        assertThat(thought.contentPartId())
                .isEqualTo("part_turn_a_reasoning_5");
        assertThat(more.contentPartId()).isEqualTo("part_turn_a_reasoning_5");
        assertThat(after.contentPartId())
                .isEqualTo("part_turn_a_output_text_7");
    }

    // 【補足】「同じアイテムの同種テキスト差分」以外が間に入ると、次のテキスト差分は新しいパートを始めることを検証する:
    //   - ツール呼び出しイベントの後 → 新パート
    //   - 空テキストの差分の後 → 空差分自体は item もパートも持たず（null）、次の差分は新パート
    //   - 別の itemId を持つ差分 → その item 用の新パート
    @Test
    void anythingButTheSameTextStreamStartsANewPart() {
        Identity text = of("item.output_text.delta", 3, text("a"), null);
        Identity tool = of("item.tool_call.updated", 4,
                Map.of("itemId", "item_tool_x"), text);
        Identity empty = of("item.output_text.delta", 5, text(""), text);
        Identity otherItem = of("item.output_text.delta", 6,
                Map.of("itemId", "item_other", "text", "b"), text);

        assertThat(tool).isEqualTo(new Identity("item.tool_call.updated",
                "item_tool_x", null));
        assertThat(of("item.output_text.delta", 5, text("b"), tool)
                .contentPartId()).isEqualTo("part_turn_a_output_text_5");
        // The projection skips empty text, so it names nothing.
        // 投影は空のテキストを飛ばすので、それをもとに識別する対象はない。
        assertThat(empty).isEqualTo(new Identity("item.output_text.delta",
                null, null));
        assertThat(of("item.output_text.delta", 6, text("c"), empty)
                .contentPartId()).isEqualTo("part_turn_a_output_text_6");
        assertThat(otherItem).isEqualTo(new Identity(
                "item.output_text.delta", "item_other",
                "part_turn_a_output_text_6"));
    }

    // 【補足】テキスト以外のイベントは item だけを持ちパートを持たないことを検証する:
    //   - turn.accepted → ユーザー入力の item（item_<ターン>_input）
    //   - item.tool_call.updated → toolCallId があれば「ターン:toolCallId」、無ければ「ターン:sequence:番号」から
    //     名前ベース UUID（UUID.nameUUIDFromBytes、同じ入力なら同じ UUID）を作り item_tool_<UUID> とする
    //   - turn.completed → item もパートも無し
    @Test
    void inputAndToolEventsNameTheirItemWithoutAPart() {
        assertThat(of("turn.accepted", 2, Map.of(), null)).isEqualTo(
                new Identity("turn.accepted", "item_turn_a_input", null));
        assertThat(of("item.tool_call.updated", 8,
                Map.of("toolCallId", "tool-1"), null).itemId())
                .isEqualTo("item_tool_" + UUID.nameUUIDFromBytes(
                        "turn_a:tool-1".getBytes(StandardCharsets.UTF_8)));
        assertThat(of("item.tool_call.updated", 8, Map.of(), null).itemId())
                .isEqualTo("item_tool_" + UUID.nameUUIDFromBytes(
                        "turn_a:sequence:8".getBytes(StandardCharsets.UTF_8)));
        assertThat(of("turn.completed", 9, Map.of(), null))
                .isEqualTo(new Identity("turn.completed", null, null));
    }

    // 【補足】ツール結果イベント（item.tool_result.updated）は、対応するツール呼び出しと同じ item ID になることを検証する
    // （toolCallId がある場合・無くシーケンス番号にフォールバックする場合の両方）。呼び出しと結果を同じ item に束ねるため。
    @Test
    void toolResultUpdatesShareToolIdentityAndSequenceFallbackWithoutAPart() {
        for (Map<String, Object> data :
                java.util.List.<Map<String, Object>>of(Map.of("toolCallId", "tool-1"), Map.of())) {
            assertThat(of("item.tool_result.updated", 8, data, null))
                    .isEqualTo(
                            new Identity(
                                    "item.tool_result.updated",
                                    of("item.tool_call.updated", 8, data, null).itemId(),
                                    null));
        }
    }

    // 【補足】ターン ID を固定（turn_a）して EventIdentity.of() を呼ぶ短縮ヘルパー。text() は {"text": value} のデータを作る。
    private static Identity of(String type, long sequence,
            Map<String, Object> data, Identity previous) {
        return EventIdentity.of(type, TURN, sequence, data, previous);
    }

    private static Map<String, Object> text(String value) {
        return Map.of("text", value);
    }
}
