# Qwen Code ソース読解ノート

`study/japanese-notes` は、ソースの該当箇所で日本語解説を読める学習用ブランチです。最初の解説は Qwen Code のコミット `23e5af1360` をもとにしています。

## 最初に読む箇所

1. **起動時の設定はどこから来るか** — [CLI の設定処理](packages/cli/src/config/config.ts)で、`parseArguments` が読み取った引数を `loadCliConfig` がどう扱うかを追います。
2. **モデルにメッセージを送ると何が起きるか** — [LlmClient](packages/core/src/core/client.ts) を入口に、[LlmChat](packages/core/src/core/llm-chat.ts) の `sendMessageStream` でリクエストと応答の流れを追います。
3. **モデルがツールを要求したらどうなるか** — [CoreToolScheduler](packages/core/src/core/coreToolScheduler.ts) で、一つのツール呼び出しが確認や実行を経て完了するまでを追います。

## 解説を追加するとき

このブランチで対象のソースを開き、読解に必要な前提や処理の理由を該当箇所の近くに日本語コメントで書きます。読み終えたテーマごとにコミットすると、後からそのテーマの解説を差分で読み返せます。
