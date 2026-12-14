// Uma página HTML do túnel com HTTP 200 não significa que a API está pronta.
export async function probeServer(signal: AbortSignal): Promise<boolean> {
  const response = await fetch('/api/health', {
    cache: 'no-store', headers: { 'ngrok-skip-browser-warning': '1' }, signal,
  });
  if (!response.ok) return false;
  const body: unknown = await response.json();
  return typeof body === 'object' && body !== null && 'status' in body && body.status === 'ok';
}
