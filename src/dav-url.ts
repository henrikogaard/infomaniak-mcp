const HTTPS_PROTOCOL = "https:";

export function assertHttpsUrlWithoutCredentials(value: string, name: string): URL {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${name} must be a valid https URL`);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${name} must be a valid https URL`);
  }

  if (parsed.protocol !== HTTPS_PROTOCOL) {
    throw new Error(`${name} must use https`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${name} must not include embedded credentials`);
  }

  return parsed;
}

export function resolveDavObjectUrl(
  objectUrl: string,
  collectionUrl: string,
  serverUrl: string,
  label = "DAV object URL"
): string {
  const server = parseHttpsUrl(serverUrl, "configured DAV server URL");
  const collection = parseHttpsUrl(collectionUrl, "DAV collection URL");
  assertSameOrigin(collection, server, "DAV collection URL");

  let resolved: URL;
  try {
    resolved = new URL(objectUrl, collection);
  } catch {
    throw new Error(`${label} is not a valid URL`);
  }

  if (resolved.protocol !== HTTPS_PROTOCOL) {
    throw new Error(`${label} must use https`);
  }
  if (resolved.username || resolved.password) {
    throw new Error(`${label} must not include embedded credentials`);
  }
  assertSameOrigin(resolved, server, label);
  assertPathIsInsideCollection(resolved, collection, label);
  return resolved.href;
}

export function assertDavCollectionUrl(collectionUrl: string, serverUrl: string, label = "DAV collection URL"): string {
  const server = parseHttpsUrl(serverUrl, "configured DAV server URL");
  const collection = parseHttpsUrl(collectionUrl, label);
  assertSameOrigin(collection, server, label);
  decodeSafeDavPath(collection.pathname, label);
  return collection.href;
}

function parseHttpsUrl(value: string, name: string): URL {
  return assertHttpsUrlWithoutCredentials(value, name);
}

function assertSameOrigin(candidate: URL, server: URL, label: string): void {
  if (candidate.origin !== server.origin) {
    throw new Error(`${label} must have the same origin as the configured DAV server`);
  }
}

function assertPathIsInsideCollection(objectUrl: URL, collectionUrl: URL, label: string): void {
  const decodedCollectionPath = decodeSafeDavPath(collectionUrl.pathname, label);
  const collectionPath = decodedCollectionPath.endsWith("/")
    ? decodedCollectionPath
    : `${decodedCollectionPath}/`;
  const objectPath = decodeSafeDavPath(objectUrl.pathname, label);

  if (objectPath === decodedCollectionPath || objectPath === collectionPath) {
    throw new Error(`${label} must point at an object inside the collection`);
  }
  if (!objectPath.startsWith(collectionPath)) {
    throw new Error(`${label} must be inside the DAV collection`);
  }
}

function decodeSafeDavPath(pathname: string, label: string): string {
  const segments = pathname.split("/");
  const decodedSegments = segments.map((rawSegment) => {
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      throw new Error(`${label} must use a safe path`);
    }
    if (
      /%[0-9a-f]{2}/i.test(decoded) ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\")
    ) {
      throw new Error(`${label} must use a safe path`);
    }
    return decoded;
  });
  return decodedSegments.join("/");
}
