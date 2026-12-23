export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function request<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    });
  } catch {
    throw new ApiError("Can't reach Holdover. Check your connection.", 0);
  }
  const json = await response.json().catch(() => null) as (T & { error?: string }) | null;
  if (!response.ok || !json) throw new ApiError(json?.error ?? "Holdover didn't answer properly. Try again.", response.status);
  return json;
}
