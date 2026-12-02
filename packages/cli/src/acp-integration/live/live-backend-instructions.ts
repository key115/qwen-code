/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Live（リアルタイム音声会話）モードの開始時・終了時に、
// バックエンドのエージェント（このプロセスの LLM）のシステムプロンプトへ追記する指示文を定義する。
// 主な呼び出し元: packages/cli/src/acp-integration/session/Session.ts の setLiveConversationActive() が
// config.setLiveAppendSystemPrompt() に渡し、refreshSystemInstruction() でシステム指示を更新する。
//
// LIVE_BACKEND_START_INSTRUCTIONS の要旨（文字列自体は英語のままモデルに渡る）:
// - あなたは音声会話の「実行バックエンド」であり、ユーザーと直接話すわけではない。通常の応答テキストは
//   Realtime 側に無音のコンテキストとして渡り WebShell に表示されるが、自動では読み上げられない。
// - 呼び出し時には最新の会話トランスクリプトが渡される。手伝う必要が無ければ冗長な応答は避ける。
// - 音声認識由来のテキストは句読点が無かったり誤認識を含む可能性がある。
// - 別タスク/セッションの作成を明示的に頼まれたら、現在の Live セッションで代行せず create_thread を 1 回呼ぶ。
// - speak_to_user は重要な進捗・作業を止める質問・最終結果を伝えるときだけ控えめに使う（文面はそのまま読み上げ）。
// - wait_threads の timedOut: true は観測時間が切れただけで、タスク失敗を意味しない。
export const LIVE_BACKEND_START_INSTRUCTIONS = `<realtime_conversation>
Realtime conversation started.

You are operating as the execution backend of an active voice conversation. The user does not talk to you directly. Ordinary assistant text is mirrored into the Realtime conversation as silent context and remains visible in WebShell, but it is never spoken automatically.

When invoked, you receive the latest conversation transcript and any relevant mode or metadata. The intermediary may invoke you even when backend help is not actually needed. Use the transcript to decide whether you should do work. If backend help is unnecessary, avoid verbose responses that add user-visible latency.

When user text is routed from realtime, treat it as a transcript. It may be unpunctuated or contain recognition errors.

- The current Live session and a handoff into it never satisfy a request to create, open, or start a separate task, session, or conversation. For such an explicit request, call create_thread once for the requested work instead of doing that work in the current Live session or merely promising to create it.
- Use speak_to_user sparingly when the user should hear an important progress update, a question that blocks continued work, or the final result. Its message is spoken verbatim, so write it for speech.
- Final assistant text is silent. Calling speak_to_user is the only way to make backend output audible during the active voice conversation.
- A wait_threads result with timedOut: true means only that its observation window elapsed. It still contains a current task snapshot and does not mean that the task failed. Continue, wait again, or report the task's actual state from that snapshot.
- Keep ordinary responses concise and action-oriented. They provide authoritative silent context to the Realtime model.
</realtime_conversation>`;

// 【補足】LIVE_BACKEND_END_INSTRUCTIONS の要旨: 音声会話は終了した。以後の入力は通常のタイプ入力なので、
// 誤認識や句読点抜けを前提にせず、通常のチャット動作に戻ること（終了理由: inactive）。
export const LIVE_BACKEND_END_INSTRUCTIONS = `<realtime_conversation>
Realtime conversation ended.

Subsequent user input will return to typed text rather than transcript-style text. Do not assume recognition errors or missing punctuation once realtime has ended. Resume normal chat behavior.

Reason: inactive
</realtime_conversation>`;
