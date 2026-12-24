export const CLAIM_KINDS = ["copy", "token", "primitive", "layout", "presence"] as const;
export const CLAIM_SOURCE_KINDS = ["frame", "text", "packet", "primitives"] as const;

export type ClaimKind = (typeof CLAIM_KINDS)[number];
export type ClaimSourceKind = (typeof CLAIM_SOURCE_KINDS)[number];

export type ClaimPlace = {
  repo: string;
  route: string;
};

export type DesignClaim = {
  id: string;
  place: ClaimPlace;
  kind: ClaimKind;
  expected: string;
};

export type ClaimSource = {
  kind: ClaimSourceKind;
  locator: string;
  revision: string;
};

export type ClaimDocument = {
  source: ClaimSource;
  claims: DesignClaim[];
};

const DOCUMENT_KEYS = ["source", "claims"] as const;
const SOURCE_KEYS = ["kind", "locator", "revision"] as const;
const CLAIM_KEYS = ["id", "place", "kind", "expected"] as const;
const PLACE_KEYS = ["repo", "route"] as const;

function closed(record: Record<string, unknown>, keys: readonly string[], label: string): void {
  const found = Object.keys(record);
  if (found.length !== keys.length || keys.some((key) => !found.includes(key))) {
    throw new Error(`${label} has unknown or missing keys`);
  }
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} must be a non-empty string`);
  return value;
}

export function readClaimDocument(raw: unknown): ClaimDocument {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("claim document must be an object");
  const document = raw as Record<string, unknown>;
  closed(document, DOCUMENT_KEYS, "claim document");
  if (!document.source || typeof document.source !== "object" || Array.isArray(document.source)) {
    throw new Error("claim source must be an object");
  }
  const source = document.source as Record<string, unknown>;
  closed(source, SOURCE_KEYS, "claim source");
  if (typeof source.kind !== "string" || !(CLAIM_SOURCE_KINDS as readonly string[]).includes(source.kind)) {
    throw new Error("claim source kind is unknown");
  }
  if (!Array.isArray(document.claims)) throw new Error("claims must be an array");
  const claims = document.claims.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`claim[${index}] must be an object`);
    const claim = item as Record<string, unknown>;
    closed(claim, CLAIM_KEYS, `claim[${index}]`);
    if (!claim.place || typeof claim.place !== "object" || Array.isArray(claim.place)) {
      throw new Error(`claim[${index}].place must be an object`);
    }
    const place = claim.place as Record<string, unknown>;
    closed(place, PLACE_KEYS, `claim[${index}].place`);
    if (typeof claim.kind !== "string" || !(CLAIM_KINDS as readonly string[]).includes(claim.kind)) {
      throw new Error(`claim[${index}].kind is unknown`);
    }
    return {
      id: text(claim.id, `claim[${index}].id`),
      place: { repo: text(place.repo, `claim[${index}].place.repo`), route: text(place.route, `claim[${index}].place.route`) },
      kind: claim.kind as ClaimKind,
      expected: text(claim.expected, `claim[${index}].expected`),
    };
  });
  const ids = claims.map((claim) => claim.id);
  if (new Set(ids).size !== ids.length) throw new Error("claim ids must be unique");
  return {
    source: {
      kind: source.kind as ClaimSourceKind,
      locator: text(source.locator, "claim source locator"),
      revision: text(source.revision, "claim source revision"),
    },
    claims,
  };
}

export function parseClaimDocumentText(textValue: string): ClaimDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(textValue);
  } catch {
    throw new Error("claim document is not JSON");
  }
  return readClaimDocument(parsed);
}

export function writeClaimDocument(document: ClaimDocument): string {
  return `${JSON.stringify(readClaimDocument(document), null, 2)}\n`;
}

export function claimDocumentsEqual(left: ClaimDocument, right: ClaimDocument): boolean {
  return writeClaimDocument(left) === writeClaimDocument(right);
}

export function adapterForSource(kind: ClaimSourceKind): ClaimSourceKind {
  return kind;
}
