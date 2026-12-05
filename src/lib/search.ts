import { satisfies, type Op } from "./versions";

export interface ParsedQuery {
  text: string[];
  components: { name: string; op: Op; version: string }[];
}

export interface Searchable {
  address: string;
  cluster: string;
  namespace: string;
  primaryImage?: string;
  summary?: string | null;
  /** False when the endpoint has never been scanned (no software list to trust yet). */
  scanned?: boolean;
  key?: string;
  detail: { hosts: string[] };
  components: { name: string; version: string | null; confidence?: string; unverified?: boolean }[];
}

export interface SearchResult<T> {
  /** Scanned, and a confidently identified version satisfies every software term. */
  matches: T[];
  /** Runs the software, but the version is missing, low-confidence or unverified. */
  versionUnknown: T[];
  /** Never scanned, but its image or name mentions the software: nobody has looked yet. */
  notChecked: T[];
  /** Software names in the query that no scan has identified anywhere yet. */
  unidentified: string[];
}

// Software names are lowercase identifiers; anything with a dot or slash is a host, URL or image.
const COMPONENT_TERM = /^([a-z0-9][a-z0-9_+-]*?)(<=|>=|!=|=|<|>|:)(.+)$/i;

export function parseQuery(q: string): ParsedQuery {
  const out: ParsedQuery = { text: [], components: [] };
  for (const term of q.split(/\s+/).filter(Boolean)) {
    const m = term.includes("/") ? null : COMPONENT_TERM.exec(term);
    if (m && !m[1].includes(".")) out.components.push({ name: m[1].toLowerCase(), op: m[2] as Op, version: m[3] });
    else out.text.push(term);
  }
  return out;
}

function textMatches(row: Searchable, term: string): boolean {
  const t = term.toLowerCase();
  const fields = [
    row.address,
    row.cluster,
    row.namespace,
    row.key ?? "",
    row.primaryImage ?? "",
    row.summary ?? "",
    ...row.detail.hosts,
    ...row.components.map((c) => c.name),
  ];
  return fields.some((f) => f.toLowerCase().includes(t));
}

function isScanned(row: Searchable): boolean {
  return row.scanned ?? row.components.length > 0;
}

/** A version the search counts as confirmed: present, not low-confidence, backed by cited evidence. */
export function trusted(c: Searchable["components"][number]): boolean {
  return c.version !== null && c.confidence !== "low" && !c.unverified;
}

type TermResult = "match" | "unknown" | "unchecked" | "none";

/** The image, key or address names the software (lowercase `name`), whatever the scan found. */
export function mentions(row: Searchable, name: string): boolean {
  return `${row.primaryImage ?? ""} ${row.key ?? ""} ${row.address}`.toLowerCase().includes(name);
}

function componentTerm(row: Searchable, term: ParsedQuery["components"][number]): TermResult {
  if (!isScanned(row)) return mentions(row, term.name) ? "unchecked" : "none";
  const same = row.components.filter((c) => c.name.toLowerCase() === term.name);
  // Scanned, the scan didn't list it, but the image or name suggests it: nobody has vouched either way.
  if (same.length === 0) return mentions(row, term.name) ? "unknown" : "none";
  if (same.some((c) => trusted(c) && satisfies(c.version!, term.op, term.version))) return "match";
  // Anything we can't vouch for stays visible: no version, or a low-confidence/unverified one.
  if (same.some((c) => !trusted(c))) return "unknown";
  return "none";
}

export function filterEndpoints<T extends Searchable>(rows: T[], q: ParsedQuery): SearchResult<T> {
  const known = new Set(rows.flatMap((r) => r.components.map((c) => c.name.toLowerCase())));
  const unidentified = [...new Set(q.components.map((c) => c.name).filter((n) => !known.has(n)))];
  const out: SearchResult<T> = { matches: [], versionUnknown: [], notChecked: [], unidentified };
  for (const row of rows) {
    if (!q.text.every((t) => textMatches(row, t))) continue;
    const results = q.components.map((c) => componentTerm(row, c));
    if (results.includes("none")) continue;
    if (results.includes("unchecked")) out.notChecked.push(row);
    else if (results.includes("unknown")) out.versionUnknown.push(row);
    else out.matches.push(row);
  }
  return out;
}
