// 【補足】このファイルの役割: provider/ 配下の各プロバイダークラスと共通型をまとめて再エクスポートする
// バレル（barrel）ファイル。../index.ts（determineProvider()）、../openaiContentGenerator.ts、../types.ts が
// ここから import する（../pipeline.ts は ./dashscope.js などを個別に直接 import している）。
// `export { X } from './x.js'` は「x.js の X をそのままこのモジュールからも公開する」ESM 構文。
// import パスが `.js` なのは、TS をコンパイルした後の ESM 実行時のファイル名に合わせるため。
// 注意: openrouter.ts（isOpenRouterHostname）や dashscope-detection.ts はここからは公開されておらず、
// 利用側が直接 import している。
export { ModelScopeOpenAICompatibleProvider } from './modelscope.js';
export { DashScopeOpenAICompatibleProvider } from './dashscope.js';
export { DeepSeekOpenAICompatibleProvider } from './deepseek.js';
export { ZaiOpenAICompatibleProvider } from './zai.js';
export { MiniMaxOpenAICompatibleProvider } from './minimax.js';
export { MistralOpenAICompatibleProvider } from './mistral.js';
export { CerebrasOpenAICompatibleProvider } from './cerebras.js';
export { FireworksOpenAICompatibleProvider } from './fireworks.js';
export { MiMoOpenAICompatibleProvider } from './mimo.js';
export { DefaultOpenAICompatibleProvider } from './default.js';
// 【補足】`export type` は型だけの再エクスポート（実行時コードには残らない。verbatimModuleSyntax 用）。
export type {
  OpenAICompatibleProvider,
  DashScopeRequestMetadata,
  ChatCompletionContentPartTextWithCache,
  ChatCompletionContentPartWithCache,
} from './types.js';
