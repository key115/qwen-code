/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Transcript-only entrypoint for `@qwen-code/web-shell`.
 *
 * Exposes the read-only transcript renderer without the interactive shell:
 * no `App`, no composer, no editor/terminal chrome. Bundlers that only render
 * transcripts (for example the `/export html` document renderer in
 * `@qwen-code/web-templates`) must import this subpath instead of the package
 * root, so the interactive runtime is not pulled into their output.
 *
 * Known residual: this is not free of the daemon React runtime. `MessageList`
 * renders `McpStatusMessage`, `TasksStatusMessage` and the artifact turn
 * outputs, and those call the strict `useDaemonActions` / `useDaemonWorkspace`
 * hooks, so their provider guards are in `dist/transcript.js`. Decoupling them
 * is #11100. Artifact tests enforce specific package boundaries rather than
 * asserting that the daemon runtime is absent.
 *
 * Do not rely on importing the package root or incidental tree shaking to
 * keep this payload small; see
 * `docs/design/2026-07-14-chat-record-daemon-transcript-block-projection.md`.
 *
 * @example
 * ```tsx
 * import { WebShellTranscript } from '@qwen-code/web-shell/transcript';
 * ```
 *
 * 日本語
 * `@qwen-code/web-shell` の「会話履歴（transcript）表示専用」エントリポイント。
 *
 * 対話型シェルを含まない、読み取り専用の会話履歴レンダラーだけを公開する。
 * `App`、入力欄（composer）、エディタ/ターミナルの外枠は含まない。会話履歴の描画だけを行う
 * バンドラー（例: `@qwen-code/web-templates` の `/export html` 文書レンダラー）は、
 * パッケージのルートではなくこのサブパスを import しなければならない。そうしないと
 * 対話用のランタイムまで出力に含まれてしまう。
 *
 * 既知の残課題: デーモンの React ランタイムから完全には切り離せていない。`MessageList` は
 * `McpStatusMessage`・`TasksStatusMessage` やアーティファクトのターン出力を描画し、それらが
 * 厳格な `useDaemonActions` / `useDaemonWorkspace` フックを呼ぶため、それらの Provider ガードが
 * `dist/transcript.js` に含まれる。切り離しは #11100 で対応予定。アーティファクト（ビルド成果物）の
 * テストは、デーモンランタイムが存在しないことではなく、特定のパッケージ境界を検証している。
 *
 * ペイロードを小さく保つのに、パッケージルートの import や偶然の tree shaking（未使用コード除去）に
 * 頼らないこと。詳細は
 * `docs/design/2026-07-14-chat-record-daemon-transcript-block-projection.md` を参照。
 *
 * 【補足】package.json の exports で "./transcript" サブパスがこのファイルのビルド結果
 * （dist/transcript.js）に対応付けられ、vite.lib.config.ts の --mode transcript でビルドされる。
 */

export { WebShellTranscript } from './components/WebShellTranscript';
export type { WebShellTranscriptProps } from './components/WebShellTranscript';
export type {
  WebShellFootnote,
  WebShellSource,
  WebShellSourceReference,
  WebShellSourceIconResolver,
  WebShellFootnoteIconResolver,
  WebShellFootnotePreviewInfo,
  WebShellFootnotePreviewHandle,
  WebShellFootnotePreviewMount,
  WebShellIconSource,
  WebShellMarkdownCustomization,
} from './customization';
