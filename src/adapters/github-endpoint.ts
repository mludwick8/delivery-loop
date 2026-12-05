/** GitHub path or URL, reduced to an endpoint class. The path itself is not logged. */
export function githubEndpointClass(path: string): string {
  const clean = path.replace(/^https:\/\/api\.github\.com/i, "").split("?")[0] ?? "";
  if (clean.includes("/check-runs")) return "check-runs";
  if (clean.includes("/contents")) return "contents";
  if (clean.includes("/pulls")) return "pulls";
  if (clean.includes("/issues")) return "issues";
  if (clean.includes("/actions/")) return "actions";
  if (clean.includes("/compare/")) return "compare";
  if (clean.includes("/commits")) return "commits";
  if (clean.includes("/git/")) return "git";
  if (clean === "/user" || clean.startsWith("/user/")) return "user";
  if (clean === "/rate_limit" || clean.startsWith("/rate_limit/")) return "rate-limit";
  return "github";
}