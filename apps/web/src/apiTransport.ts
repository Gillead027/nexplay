import { reportSessionExpired } from './sessionExpiry';

export class HttpError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}
export class InvalidResponseError extends Error {}
export class NetworkError extends Error {}
export const NETWORK_ERROR_MESSAGE = 'Não foi possível obter a resposta do servidor. Tente novamente em instantes.';

// O prazo inclui o corpo da resposta. Nenhuma escrita é repetida automaticamente:
// a conexão pode cair depois de o servidor já ter aceitado a mensagem.
async function send<T>(path: string, options: RequestInit, upload: boolean): Promise<T> {
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  const timer = setTimeout(() => controller.abort(), upload ? 120_000 : 15_000);
  try {
    const response = await fetch(path, { credentials: 'include', ...options, signal });
    if (!response.ok) {
      if (response.status === 401 && !path.startsWith('/api/auth/')) reportSessionExpired();
      let body: { error?: unknown } = {};
      try { body = await response.json(); } catch (error) { if (signal.aborted) throw error; }
      const fallback = upload && response.status >= 500
        ? 'Envio de arquivos temporariamente indisponível. Confira se o arquivo chegou antes de tentar novamente.'
        : `O servidor não conseguiu atender agora (${response.status}). Tente novamente em instantes.`;
      throw new HttpError(response.status, typeof body?.error === 'string' ? body.error : fallback);
    }
    if (response.status === 204) return undefined as T;
    try { return await response.json() as T; }
    catch (error) {
      if (signal.aborted) throw error;
      throw new InvalidResponseError('O servidor respondeu de forma inesperada. Tente novamente em instantes.');
    }
  } catch (error) {
    if (controller.signal.aborted || error instanceof TypeError) {
      const writing = options.method && !['GET', 'HEAD'].includes(options.method.toUpperCase());
      throw new NetworkError(writing
        ? 'Não foi possível confirmar a resposta. Confira se a alteração ou o envio apareceu antes de tentar novamente.'
        : NETWORK_ERROR_MESSAGE);
    }
    throw error;
  } finally { clearTimeout(timer); }
}

export function request<T>(path: string, options?: RequestInit): Promise<T> {
  return send<T>(path, { ...options, headers: { 'Content-Type': 'application/json', ...options?.headers } }, false);
}

export function uploadFile<T>(path: string, file: File): Promise<T> {
  const body = new FormData(); body.append('file', file);
  // O navegador precisa definir Content-Type com o boundary do formulário.
  return send<T>(path, { method: 'POST', body }, true);
}

export function uploadTwoFiles<T>(path: string, fields: { document: File; selfie: File }): Promise<T> {
  const body = new FormData(); body.append('document', fields.document); body.append('selfie', fields.selfie);
  return send<T>(path, { method: 'POST', body }, true);
}

export function sessionBootFailure(error: unknown): { status: 'signed-out' } | { status: 'error'; message: string } {
  if (error instanceof HttpError && error.status === 401) return { status: 'signed-out' };
  return { status: 'error', message: error instanceof Error ? error.message : 'Não foi possível falar com o servidor. Tente novamente.' };
}
