/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface TuiEnvironmentFlags {
  trueColor?: boolean;
  devScenario?: string;
}

let environmentFlags: TuiEnvironmentFlags = {};

/** Product components resolve their environment flags before the first frame. */
// 製品コンポーネントは、最初のフレームを表示する前に環境フラグを解決する。
export function configureTuiEnvironment(flags?: TuiEnvironmentFlags): void {
  environmentFlags = flags ?? {};
}

export function getTuiEnvironment(): TuiEnvironmentFlags {
  return environmentFlags;
}
