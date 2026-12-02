// 【補足】このファイルの役割: insight レポートの「定性分析」セクションの型定義。
// DataProcessor.ts が集計済みデータを LLM に渡し、セクションごとに JSON を生成させた結果を
// QualitativeInsights（ファイル末尾）にまとめる。各 interface は LLM へ渡す JSON スキーマと
// 1 対 1 に対応しており、snake_case のキーは LLM 出力のキー名そのまま。
// 最終的に InsightData.qualitative として HTML に埋め込まれ、packages/web-templates 側で描画される。
// `Array<{ ... }>` は匿名オブジェクト型の配列（Java ならネストした record のリストに相当）。

export interface InsightImpressiveWorkflows {
  intro: string;
  impressive_workflows: Array<{
    title: string;
    description: string;
  }>;
}

export interface InsightProjectAreas {
  areas: Array<{
    name: string;
    session_count: number;
    description: string;
  }>;
}

export interface InsightFutureOpportunities {
  intro: string;
  opportunities: Array<{
    title: string;
    whats_possible: string;
    how_to_try: string;
    copyable_prompt: string;
  }>;
}

export interface InsightFrictionPoints {
  intro: string;
  categories: Array<{
    category: string;
    description: string;
    examples: string[];
  }>;
}

export interface InsightMemorableMoment {
  headline: string;
  detail: string;
}

export interface InsightImprovements {
  Qwen_md_additions: Array<{
    addition: string;
    why: string;
    prompt_scaffold: string;
  }>;
  features_to_try: Array<{
    feature: string;
    one_liner: string;
    why_for_you: string;
    example_code: string;
  }>;
  usage_patterns: Array<{
    title: string;
    suggestion: string;
    detail: string;
    copyable_prompt: string;
  }>;
}

export interface InsightInteractionStyle {
  narrative: string;
  key_pattern: string;
}

export interface InsightAtAGlance {
  whats_working: string;
  whats_hindering: string;
  quick_wins: string;
  ambitious_workflows: string;
}

// 【補足】全セクションがオプショナル。各セクションは個別に LLM 生成されるため、一部が失敗しても
// 残りのセクションだけでレポートを出せるようにしている【推測】。
export interface QualitativeInsights {
  impressiveWorkflows?: InsightImpressiveWorkflows;
  projectAreas?: InsightProjectAreas;
  futureOpportunities?: InsightFutureOpportunities;
  frictionPoints?: InsightFrictionPoints;
  memorableMoment?: InsightMemorableMoment;
  improvements?: InsightImprovements;
  interactionStyle?: InsightInteractionStyle;
  atAGlance?: InsightAtAGlance;
}
