/** A transport failure says the service is unavailable. Invalid catalog data does not. */
export class RemoteSourceOfflineError extends Error {}

export async function fetchRemote(url: URL | string, init: RequestInit): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    throw new RemoteSourceOfflineError(error instanceof Error ? error.message : 'Server unreachable');
  }
  if ([502, 503, 504].includes(response.status)) {
    throw new RemoteSourceOfflineError(`Server unavailable (HTTP ${response.status})`);
  }
  return response;
}
