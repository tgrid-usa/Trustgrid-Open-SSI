/**
 * Helpers for the `TrustgridSsiSdk.servicesByNetwork` response. The SDK
 * returns the backend body untyped, so read it defensively.
 */
export type NetworkService = Record<string, any>;

export function extractServices(response: unknown): NetworkService[] {
  return findServiceArray(response, 0) ?? [];
}

/**
 * Finds the services array in the body, wherever the backend nests it
 * (`result`, `result.rows`, `data.services`, ...). Also handles a body that
 * arrives as a JSON string, which the SDK returns when the response's
 * content-type is not application/json.
 */
function findServiceArray(value: unknown, depth: number): NetworkService[] | null {
  if (depth > 4 || value == null) return null;
  if (typeof value === "string") {
    try {
      return findServiceArray(JSON.parse(value), depth + 1);
    } catch {
      return null;
    }
  }
  if (Array.isArray(value)) {
    return value.length === 0 || isObject(value[0]) ? value : null;
  }
  if (!isObject(value)) return null;
  const obj = value as Record<string, unknown>;
  // Check the usual keys first, then any other key.
  const preferred = ["result", "data", "rows", "services", "items", "list"];
  const keys = [
    ...preferred.filter((k) => k in obj),
    ...Object.keys(obj).filter((k) => !preferred.includes(k)),
  ];
  let empty: NetworkService[] | null = null;
  for (const key of keys) {
    const found = findServiceArray(obj[key], depth + 1);
    if (found && found.length > 0) return found;
    if (found && !empty) empty = found;
  }
  return empty;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Attribute names of a service: `attributes` or `validationAttributes[].name`. */
export function serviceAttributes(service: NetworkService): string[] {
  let attributes = service?.attributes;
  if (typeof attributes === "string") {
    try {
      attributes = JSON.parse(attributes);
    } catch {
      attributes = attributes.split(",");
    }
  }
  if (Array.isArray(attributes) && attributes.length > 0) {
    return attributes
      .map((a: any) => (typeof a === "string" ? a : a?.name))
      .filter(
        (a: unknown): a is string => typeof a === "string" && a.length > 0,
      )
      .map((a) => a.trim());
  }
  const validation = service?.validationAttributes;
  if (Array.isArray(validation)) {
    return validation
      .map((a: any) => a?.name)
      .filter(
        (a: unknown): a is string => typeof a === "string" && a.length > 0,
      );
  }
  return [];
}

export function serviceName(service: NetworkService): string {
  return String(
    service?.name ?? service?.serviceName ?? `Service ${service?.id ?? ""}`,
  );
}

/** Issuer backend URL, read from `Issuer.cloudInfo.IngressHost`. */
export function issuerBaseUrlOf(service: NetworkService): string {
  return String(
    service?.Issuer?.cloudInfo?.IngressHost ?? service?.issuerBaseUrl ?? "",
  );
}

export function issuerIdOf(service: NetworkService): string {
  const id = service?.issuerId ?? service?.Issuer?.id;
  return id == null ? "" : String(id);
}

/** Verifier backend URL; field names mirror the issuer's. Editable on screen. */
export function verifierBaseUrlOf(service: NetworkService): string {
  return String(
    service?.Verifier?.cloudInfo?.IngressHost ??
      service?.verifierBaseUrl ??
      service?.baseUrl ??
      "",
  );
}

export function verifierIdOf(service: NetworkService): string {
  const id = service?.verifierId ?? service?.Verifier?.id;
  return id == null ? "" : String(id);
}
