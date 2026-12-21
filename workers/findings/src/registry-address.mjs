/**
 * Node addressing: URI + RFC 6901 JSON Pointer + line range.
 *
 * A canonical URI for every addressable thing. The point is that a claim can point
 * at a NODE instead of at a DOCUMENT, so "which rule governs routing" is a lookup
 * rather than a reading-comprehension task.
 *
 *   file://repo/src/agents/planner.ts
 *   file://repo/src/agents/planner.ts#L40-L72
 *   schema://board-task#/properties/status/enum
 *   symbol://repo/src/agents/planner.ts#planNext
 *   claim://01J8Z...
 *
 * Ported from the Cloudflare registry-manifest src/address.ts (commit 5665acc), with the
 * TS parameter-property fixed to an explicit field + assignment so it runs under Node
 * --experimental-strip-types.
 */

const SCHEMES = new Set(["file", "schema", "symbol", "claim", "node"]);

export class AddressError extends Error {
  constructor(code, detail) {
    super(detail ?? code);
    this.name = "AddressError";
    this.code = code;
  }
}

/** RFC 6901: escape '~' as '~0' and '/' as '~1'. Order matters. */
export function encodePointer(segments) {
  if (segments.length === 0) return "";
  return (
    "/" +
    segments
      .map((s) => String(s).replace(/~/g, "~0").replace(/\//g, "~1"))
      .join("/")
  );
}

export function decodePointer(pointer) {
  if (pointer === "") return [];
  if (!pointer.startsWith("/")) {
    throw new AddressError("pointer_malformed", "a JSON Pointer must be empty or start with '/'");
  }
  return pointer
    .slice(1)
    .split("/")
    .map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
}

export function formatAddress(parts) {
  let fragment = "";
  if (parts.lines) {
    fragment = `#L${parts.lines.start}-L${parts.lines.end}`;
  } else if (parts.pointer !== undefined && parts.pointer !== null) {
    fragment = `#${parts.pointer}`;
  } else if (parts.symbol) {
    fragment = `#${parts.symbol}`;
  }
  return `${parts.scheme}://${parts.target}${fragment}`;
}

export function parseAddress(address) {
  const match = address.match(/^([a-z]+):\/\/(.*)$/);
  if (!match) throw new AddressError("address_malformed", address);

  const [, scheme, rest] = match;
  if (!SCHEMES.has(scheme)) {
    throw new AddressError("scheme_unknown", scheme);
  }

  const hashAt = rest.indexOf("#");
  const target = hashAt === -1 ? rest : rest.slice(0, hashAt);
  const fragment = hashAt === -1 ? null : rest.slice(hashAt + 1);

  if (!target) throw new AddressError("target_empty", address);

  const result = {
    scheme,
    target,
    fragment,
    lines: null,
    pointer: null,
    symbol: null,
  };

  if (fragment) {
    const lineMatch = fragment.match(/^L(\d+)-L(\d+)$/);
    if (lineMatch) {
      const start = Number(lineMatch[1]);
      const end = Number(lineMatch[2]);
      if (start < 1 || end < 1) throw new AddressError("line_range_invalid", fragment);
      if (end < start) throw new AddressError("line_range_inverted", fragment);
      result.lines = { start, end };
    } else if (fragment.startsWith("/")) {
      decodePointer(fragment); // validates
      result.pointer = fragment;
    } else if (scheme === "symbol") {
      result.symbol = fragment;
    } else {
      throw new AddressError("fragment_unrecognised", fragment);
    }
  }

  return result;
}

/** Normalize an address so equivalent forms compare equal. */
export function normalizeAddress(address) {
  const parsed = parseAddress(address);
  return formatAddress({
    scheme: parsed.scheme,
    target: parsed.target,
    pointer: parsed.pointer,
    symbol: parsed.symbol,
    lines: parsed.lines,
  });
}
