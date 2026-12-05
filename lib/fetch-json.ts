export async function readJsonBody<T>(response: Pick<Response, "status" | "json">): Promise<T> {
  try {
    return await response.json() as T;
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`HTTP ${response.status}`);
    throw error;
  }
}

export async function readJsonOrThrow<T>(response: Pick<Response, "ok" | "status" | "json">): Promise<T> {
  const data = await readJsonBody<T>(response);
  const error = (data as { error?: unknown } | null)?.error;
  if (typeof error === "string" && error) throw new Error(error);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return data;
}

export async function requestJson<T>(url: string, method = "GET", body?: unknown, validate?: (data: T) => boolean): Promise<T> {
  const response = await fetch(url, {
    method,
    cache: "no-store",
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const data = await readJsonOrThrow<T>(response);
  if (validate && !validate(data)) throw new Error(`HTTP ${response.status}`);
  return data;
}
