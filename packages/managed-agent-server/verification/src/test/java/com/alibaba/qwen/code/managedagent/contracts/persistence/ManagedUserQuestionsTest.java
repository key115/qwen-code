package com.alibaba.qwen.code.managedagent.contracts.persistence;

import com.alibaba.qwen.code.managedagent.model.ApiModels;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: ManagedUserQuestions（contracts/persistence）のテスト。
// エージェントがユーザーに選択式/自由記述の質問をするツール（ask user question）の入力と回答を扱う。
//   - questionsFromInput(): ツール入力から質問一覧を作り、各選択肢に安定した ID（q<質問番号>o<選択肢番号>）を振る
//   - canonicalAnswers(): 回答を検証し、順序やキー名を正規化した形に変換する（公開 API の snake_case にも対応）
//   - decisionJson() / decisionDigest(): 回答を決定的な JSON バイト列とそのダイジェストにする。
//     TypeScript 側と同じバイト列になる必要がある（ダイジェストの一致で回答の改ざん・取り違えを検出するため）
// 曖昧な回答・不正 Unicode・サイズ超過を拒否することも確認する。
class ManagedUserQuestionsTest {
    private static final ObjectMapper JSON = new ObjectMapper();

    // 【補足】質問 1 件（選択肢 2 件。ラベルがあえて同じ "Same label"）を持つツール入力を作るヘルパー。
    // multiple が true なら複数選択可（multiSelect）。
    private ObjectNode input(boolean multiple) {
        ObjectNode input = JSON.createObjectNode();
        ObjectNode question = input.putArray("questions").addObject().put("question", "Which target?")
                .put("header", "Target").put("multiSelect", multiple);
        question.putArray("options").addObject().put("label", "Same label").put("description", "First choice");
        question.withArray("options").addObject().put("label", "Same label").put("description", "Second choice");
        return input;
    }

    // 【補足】次を検証する:
    //   1. ラベルが重複していても選択肢は位置ベースの ID（q1o1, q2o2 など）で区別できる
    //   2. 回答は質問順（q1, q2）に並べ替えられ、選択肢 ID も選択肢順に並び、キー順も questionId, optionIds, text に揃う
    //   3. 正規化済みの回答をもう一度正規化しても結果（ダイジェスト）が変わらない（冪等性）
    @Test
    void preservesDuplicateLabelsWithStableIdsAndCanonicalizesAnswerOrder() throws Exception {
        ObjectNode input = input(true);
        input.withArray("questions").add(input(false).withArray("questions").get(0));
        ArrayNode questions = ManagedUserQuestions.questionsFromInput(input);
        assertThat(questions.get(0).path("options").get(0).path("id").asText()).isEqualTo("q1o1");
        assertThat(questions.get(1).path("options").get(1).path("id").asText()).isEqualTo("q2o2");
        JsonNode answers = JSON.readTree("""
                [{"questionId":"q2","text":"Custom"},
                 {"text":"And this","optionIds":["q1o2","q1o1"],"questionId":"q1"}]
                """);
        JsonNode canonical = ManagedUserQuestions.canonicalAnswers(questions, answers, false);
        assertThat(canonical.toString()).isEqualTo("[{\"questionId\":\"q1\",\"optionIds\":[\"q1o1\",\"q1o2\"],\"text\":\"And this\"},{\"questionId\":\"q2\",\"text\":\"Custom\"}]");
        ObjectNode response = JSON.createObjectNode().put("inputRevision", 1).put("policyRevision", ManagedUserQuestions.POLICY);
        response.set("answers", canonical);
        String digest = ManagedUserQuestions.decisionDigest(response);
        response.set("answers", ManagedUserQuestions.canonicalAnswers(questions, canonical, false));
        assertThat(ManagedUserQuestions.decisionDigest(response)).isEqualTo(digest);
    }

    // 【補足】公開 API 形式（snake_case: question_id, option_ids。第 3 引数 true）と
    // 内部形式（camelCase）の回答が、正規化後に完全に同じになることを検証する。
    @Test
    void publicAndPrivateAnswersProduceIdenticalDecisionBytes() throws Exception {
        ArrayNode questions = ManagedUserQuestions.questionsFromInput(input(false));
        JsonNode publicAnswer = JSON.readTree("[{\"question_id\":\"q1\",\"option_ids\":[\"q1o2\"]}]");
        JsonNode privateAnswer = JSON.readTree("[{\"questionId\":\"q1\",\"optionIds\":[\"q1o2\"]}]");
        assertThat(ManagedUserQuestions.canonicalAnswers(questions, publicAnswer, true))
                .isEqualTo(ManagedUserQuestions.canonicalAnswers(questions, privateAnswer, false));
    }

    // 【補足】不正・曖昧な回答をすべて IllegalArgumentException で拒否することを検証する。例:
    // 回答なし、質問 ID なし、空/型違い/null のテキスト、空の選択、同じ選択肢の重複、他の質問の選択肢、
    // 単一選択の質問に 2 つ選択、選択肢と自由記述の混在、存在しない質問 ID、未知のフィールド。
    @ParameterizedTest
    @ValueSource(strings = {
            "[]", "[{}]", "[{\"questionId\":\"q1\"}]", "[{\"questionId\":\"q1\",\"text\":\"\"}]",
            "[{\"questionId\":\"q1\",\"text\":false}]", "[{\"questionId\":\"q1\",\"text\":null}]",
            "[{\"questionId\":\"q1\",\"optionIds\":[]}]", "[{\"questionId\":\"q1\",\"optionIds\":null}]",
            "[{\"questionId\":\"q1\",\"optionIds\":[\"q1o1\",\"q1o1\"]}]",
            "[{\"questionId\":\"q1\",\"optionIds\":[\"q2o1\"]}]",
            "[{\"questionId\":\"q1\",\"optionIds\":[\"q1o1\",\"q1o2\"]}]",
            "[{\"questionId\":\"q1\",\"optionIds\":[\"q1o1\"],\"text\":\"Mixed\"}]",
            "[{\"questionId\":\"other\",\"text\":\"Wrong ID\"}]",
            "[{\"questionId\":\"q1\",\"text\":\"Answer\",\"unexpected\":true}]"
    })
    void refusesMalformedAndAmbiguousAnswers(String body) throws Exception {
        JsonNode answers = JSON.readTree(body);
        assertThatThrownBy(() -> ManagedUserQuestions.canonicalAnswers(
                ManagedUserQuestions.questionsFromInput(input(false)), answers, false)).isInstanceOf(IllegalArgumentException.class);
    }

    // 【補足】同じ質問への回答の重複、質問文や回答テキストに含まれる対になっていないサロゲート（\ud800 ＝ 不正な UTF-16）を
    // 拒否することを検証する。不正 Unicode は UTF-8 変換やダイジェスト計算で言語間の差異を生むため。
    @Test
    void refusesDuplicateQuestionsMissingRequiredAnswersAndInvalidUnicode() {
        ObjectNode input = input(true);
        input.withArray("questions").add(input(false).withArray("questions").get(0));
        JsonNode questions = ManagedUserQuestions.questionsFromInput(input);
        ArrayNode duplicate = JSON.createArrayNode();
        duplicate.addObject().put("questionId", "q1").put("text", "First");
        duplicate.addObject().put("questionId", "q1").put("text", "Second");
        assertThatThrownBy(() -> ManagedUserQuestions.canonicalAnswers(questions, duplicate, false)).isInstanceOf(IllegalArgumentException.class);
        ObjectNode invalid = input(false);
        ((ObjectNode) invalid.withArray("questions").get(0)).put("question", "\ud800");
        assertThatThrownBy(() -> ManagedUserQuestions.questionsFromInput(invalid)).isInstanceOf(IllegalArgumentException.class);
        ArrayNode loneSurrogate = JSON.createArrayNode();
        loneSurrogate.addObject().put("questionId", "q1").put("text", "\ud800");
        assertThatThrownBy(() -> ManagedUserQuestions.canonicalAnswers(ManagedUserQuestions.questionsFromInput(input(false)), loneSurrogate, false))
                .isInstanceOf(IllegalArgumentException.class);
    }

    // 【補足】入力全体・回答全体のサイズを、文字数ではなく UTF-8 のバイト数の合計で制限していることを検証する。
    // "中" は UTF-8 で 3 バイトなので 6000 文字 = 18000 バイト。入力の metadata が大きすぎると拒否、
    // 回答 2 件がそれぞれ 6000 文字だと合計超過で拒否、片方を短くすれば受理される。
    @Test
    void boundsUtf8AggregateInputAndAnswersIndependentlyOfCharacterLimits() {
        ObjectNode oversized = input(false);
        oversized.putObject("metadata").put("source", "中".repeat(6000));
        assertThatThrownBy(() -> ManagedUserQuestions.questionsFromInput(oversized)).isInstanceOf(IllegalArgumentException.class);
        ObjectNode input = input(false);
        input.withArray("questions").add(input(false).withArray("questions").get(0));
        JsonNode questions = ManagedUserQuestions.questionsFromInput(input);
        ArrayNode answers = JSON.createArrayNode();
        answers.addObject().put("questionId", "q1").put("text", "中".repeat(6000));
        answers.addObject().put("questionId", "q2").put("text", "中".repeat(6000));
        assertThatThrownBy(() -> ManagedUserQuestions.canonicalAnswers(questions, answers, false)).isInstanceOf(IllegalArgumentException.class);
        ((ObjectNode) answers.get(1)).put("text", "Short answer");
        assertThatCode(() -> ManagedUserQuestions.canonicalAnswers(questions, answers, false)).doesNotThrowAnyException();
    }

    // 【補足】decisionJson() の出力が JavaScript の JSON.stringify と同じバイト列になることを検証する:
    // キーの順序（v, answers, inputRevision, policyRevision）、非 ASCII 文字（中、絵文字）はエスケープせずそのまま、
    // "/" もエスケープしない、制御文字は \u001b や \n の形でエスケープ。先頭にバージョン "v":2 が付く。
    @Test
    void matchesJavascriptDecisionPropertyOrderUnicodeAndControlEscaping() {
        ObjectNode response = JSON.createObjectNode().put("inputRevision", 1).put("policyRevision", ManagedUserQuestions.POLICY);
        response.putArray("answers").addObject().put("questionId", "q1").put("text", "中😀/\u001b\n\\\"");
        assertThat(ManagedUserQuestions.decisionJson(response)).isEqualTo(
                "{\"v\":2,\"answers\":[{\"questionId\":\"q1\",\"text\":\"中😀/\\u001b\\n\\\\\\\"\"}],\"inputRevision\":1,\"policyRevision\":\"hosted-user-question/1\"}");
    }

    // 【補足】API の応答 DTO（ApiModels.PermissionResponse）の JSON 読み込みが厳格であることを検証する。
    // 質問への回答（kind=question）として妥当な JSON は読めるが、次は拒否される:
    // kind が permission なのに answers がある（分岐の混在）、許可応答用の option_id の混入、
    // policy_revision に数値（型の自動変換 coercion を許さない）、未知のフィールド。
    // 最後に、許可応答（permission）として作った場合は answers が null であることも確認する。
    @Test
    void actionResponseDtoRejectsCoercionMixedBranchesAndUnknownFields() throws Exception {
        String valid = "{\"kind\":\"question\",\"input_revision\":1,\"policy_revision\":\"hosted-user-question/1\",\"answers\":[{\"question_id\":\"q1\",\"text\":\"Answer\"}]}";
        assertThat(JSON.readValue(valid, ApiModels.PermissionResponse.class).answers().size()).isEqualTo(1);
        for (String invalid : new String[] {
                valid.replace("\"kind\":\"question\"", "\"kind\":\"permission\""),
                valid.replace("\"input_revision\":1", "\"input_revision\":1,\"option_id\":null"),
                valid.replace("\"policy_revision\":\"hosted-user-question/1\"", "\"policy_revision\":1"),
                valid.replace("\"input_revision\":1", "\"input_revision\":1,\"unexpected\":true")}) {
            assertThatThrownBy(() -> JSON.readValue(invalid, ApiModels.PermissionResponse.class)).isInstanceOf(Exception.class);
        }
        assertThat(new ApiModels.PermissionResponse("permission", JSON.getNodeFactory().numberNode(1), "policy", "allow").answers()).isNull();
    }
}
