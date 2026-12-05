import type { FetchLike } from "./types.ts";
import type { ProjectPack } from "../schema/pack.ts";

async function identityCall(
  fetchImpl: FetchLike,
  url: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  const response = await fetchImpl(url, { headers });
  const body = await response.text().catch(() => "");
  return { status: response.status, body };
}

/** Provider-specific credential inspection, supplied by the adapter layer. */
export async function providerCredentialProbe(
  pack: ProjectPack,
  name: string,
  value: string,
  fetchImpl: FetchLike,
): Promise<{ status: number; body: string } | null> {
  if (name === "GH_TOKEN" || name === "GITHUB_TOKEN" || name === pack.commitActorTokenEnv) {
    return identityCall(fetchImpl, "https://api.github.com/user", {
      Authorization: `Bearer ${value}`,
      Accept: "application/vnd.github+json",
    });
  }
  if (pack.design?.figmaTokenEnv === name) {
    return identityCall(fetchImpl, "https://api.figma.com/v1/me", { "X-Figma-Token": value });
  }
  if (name === "LINEAR_API_KEY") {
    return identityCall(fetchImpl, "https://api.linear.app/graphql", {
      Authorization: value,
      "Content-Type": "application/json",
    });
  }
  if (name === "OPENAI_API_KEY") {
    return identityCall(fetchImpl, "https://api.openai.com/v1/models", { Authorization: `Bearer ${value}` });
  }
  if (name === "ANTHROPIC_API_KEY") {
    return identityCall(fetchImpl, "https://api.anthropic.com/v1/models", {
      "x-api-key": value,
      "anthropic-version": "2023-06-01",
    });
  }
  if (pack.jira?.authHeaderEnv === name) {
    return identityCall(fetchImpl, `${pack.jira.apiBaseUrl.replace(/\/$/, "")}/rest/api/3/myself`, {
      Authorization: value,
      Accept: "application/json",
    });
  }
  return null;
}