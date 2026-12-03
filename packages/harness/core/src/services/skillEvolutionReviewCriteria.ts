/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「スキル進化レビュー（skill evolution review）」で LLM に渡すプロンプトの
// 判定基準テキストを定数として切り出したもの。スキル（SKILL.md で定義される再利用可能な手順書）を
// 新規作成すべきか・既存スキルを更新すべきかを、会話の内容から LLM に判断させるための指示である。
// skillEvolutionReviewService.ts の buildSkillEvolutionReviewGuidance() がこれらを連結してプロンプトにする。
// 文字列はプロンプトそのもの（実行時の値）なので、英語の本文は変更しないこと。

// 【補足】強いシグナル: どれか 1 つでも当てはまれば confidence 0.7 以上で提案を出させる条件一覧。
// 和訳の要点:
// - ユーザーが方法・範囲・出力を 2 回以上訂正した
// - ユーザーが「以后都这样做（今後はずっとこうして）」「下次注意（次から気をつけて）」
//   「from now on」「going forward」と言った
// - メモリ内のルールが具体的なツール呼び出し、固定 ID、期間計算、出力形式に言及している
// - ツール失敗・誤った前提・ユーザーの指摘で途中から方針を変えた
// - 他のエージェントがそのまま実行できる 2 ステップ以上の再利用可能な手順が生まれた
// - 既存スキルが呼ばれ、実行時に拡張された（未対応のページング、重複排除、リトライ、
//   パラメータ変換、出力整形、コマンドの代替、より広い範囲）
// - 既存スキルの名前や説明が誤解を招く、または実際の用途より狭い
export const SKILL_EVOLUTION_STRONG_SIGNALS = `Strong signals — if any applies, submit at least one suggestion with confidence >= 0.7:
- User corrected your method, scope, or output more than once
- User said "以后都这样做"/"下次注意"/"from now on"/"going forward"
- A rule in memory references a concrete tool call, fixed ID, time-range calculation, or output format
- You changed approach mid-way due to tool failure, wrong assumption, or user feedback
- A reusable 2+ step procedure emerged that another agent could execute verbatim
- An existing skill was invoked and extended at runtime: uncovered pagination, dedup, retry, parameter transform, output formatting, substituted commands, or broader scope
- An existing skill's name or description is misleading or narrower than its actual use`;

// 【補足】既存スキル更新の監査項目。会話中に既存スキルが使われた場合、「スキルで十分」と結論する前に
// 次の 3 問に答えさせ、どれかが yes なら action="update"（confidence 0.7 以上）を提出させる。
//  1. SKILL.md に無い手順をエージェントが追加したか
//  2. SKILL.md のコマンド／ツール呼び出しが失敗し、代替が必要になったか
//  3. ユーザーの依頼はスキルの記載範囲内だったか、それとも暗黙に拡大されたか
export const SKILL_EVOLUTION_UPDATE_AUDIT = `When an existing skill was invoked in this conversation, answer these three before concluding the skill already covers the workflow:
1. Did the agent add steps SKILL.md did not cover?
2. Did any SKILL.md command or tool call fail and require substitution?
3. Was the user's request within the skill's stated scope, or silently stretched?
If any answer is yes, submit action="update" with confidence >= 0.7.`;

// 【補足】新規スキル作成の監査項目。既存スキルが使われず複数ステップの手順が生まれた場合に、
// 次の 3 問のどれかが yes なら action="create"（confidence 0.7 以上）を提出させる。
//  1. ユーザーが 2 回以上の改善指示を出し、安定した出力仕様に到達したか
//  2. ツール呼び出しが失敗し代替が必要になったか
//  3. 最終的な流れが、他のエージェントがそのまま再実行できるパイプラインになっているか
export const SKILL_EVOLUTION_CREATE_AUDIT = `When no existing skill was invoked but the conversation produced a multi-step procedure, answer these three before concluding there is no skill candidate:
1. Did the user issue 2+ refinement turns reaching a stable output spec?
2. Did any tool call fail and require substitution?
3. Is the final flow a reproducible pipeline another agent could rerun verbatim?
If any answer is yes, submit action="create" with confidence >= 0.7.`;
