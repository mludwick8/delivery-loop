/** One retry key per layer. A design failure is not a quality failure. */
export type RetryLayer = "quality" | "design" | "proof" | "merge";

export function retryKey(layer: RetryLayer, repo: string, signature: string): string {
  return `heal:${layer}:${repo}:${signature}`;
}
