import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpError, InvalidResponseError, NetworkError, request, sessionBootFailure, uploadFile, uploadTwoFiles } from './apiTransport';
import { onSessionExpired } from './sessionExpiry';
import { probeServer } from './serverHealth';

test('falhas de servidor ou rede não fingem que a conta saiu', async (t) => {
  let expired = 0;
  const remove = onSessionExpired(() => expired++); t.after(remove);
  t.mock.method(globalThis, 'fetch', async () => new Response('gateway unavailable', { status: 503 }));
  await assert.rejects(request('/api/session'), error => {
    assert.ok(error instanceof HttpError); assert.equal(error.status, 503);
    assert.equal(sessionBootFailure(error).status, 'error'); return true;
  });
  assert.equal(expired, 0);
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('network lost'); });
  await assert.rejects(request('/api/session'), error => {
    assert.ok(error instanceof NetworkError); assert.equal(sessionBootFailure(error).status, 'error'); return true;
  });
  assert.equal(expired, 0);
});

test('somente 401 de sessão pede entrada; senha errada não derruba outra sessão', async (t) => {
  let expired = 0;
  const remove = onSessionExpired(() => expired++); t.after(remove);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: 'Não autorizado' }, { status: 401 }));
  await assert.rejects(request('/api/session'), error => {
    assert.deepEqual(sessionBootFailure(error), { status: 'signed-out' }); return true;
  });
  assert.equal(expired, 1);
  await assert.rejects(request('/api/auth/login', { method: 'POST' }), HttpError);
  assert.equal(expired, 1);
});

test('HTML com 200 não é uma sessão nem um servidor pronto', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('<html>tunnel warning</html>'));
  await assert.rejects(request('/api/session'), InvalidResponseError);
  await assert.rejects(probeServer(new AbortController().signal));
  assert.equal(sessionBootFailure(new InvalidResponseError('html')).status, 'error');
});

test('contrato JSON, cookie e multipart continuam corretos, sem repetir envios', async (t) => {
  const calls: RequestInit[] = [];
  t.mock.method(globalThis, 'fetch', async (_input: unknown, init: RequestInit) => {
    calls.push(init); return Response.json({ ok: true });
  });
  assert.deepEqual(await request('/api/test', { method: 'POST', body: '{"text":"olá"}' }), { ok: true });
  assert.equal(calls[0]!.credentials, 'include');
  assert.equal(new Headers(calls[0]!.headers).get('Content-Type'), 'application/json');
  const file = new File(['test'], 'fixture.txt');
  await uploadFile('/api/test', file);
  await uploadTwoFiles('/api/test', { document: file, selfie: file });
  assert.equal(calls.length, 3);
  assert.equal(new Headers(calls[1]!.headers).has('Content-Type'), false);
  assert.deepEqual([...(calls[1]!.body as FormData).keys()], ['file']);
  assert.deepEqual([...(calls[2]!.body as FormData).keys()], ['document', 'selfie']);
});

test('falha em anexos informa o serviço e não repete nem expira sessão', async (t) => {
  let calls = 0, expired = 0;
  t.after(onSessionExpired(() => expired++));
  t.mock.method(globalThis, 'fetch', async () => { calls++; return new Response('', { status: 503 }); });
  await assert.rejects(uploadFile('/api/test', new File(['x'], 'x.txt')), error => {
    assert.ok(error instanceof HttpError); assert.match(error.message, /arquivos temporariamente indisponível/); return true;
  });
  assert.equal(calls, 1); assert.equal(expired, 0);
});

test('sondagem exige saúde explícita e ignora resposta vazia ou HTTP ruim', async (t) => {
  const responses = [Response.json({ status: 'ok' }), Response.json({}), new Response('', { status: 503 })];
  t.mock.method(globalThis, 'fetch', async () => responses.shift()!);
  const signal = new AbortController().signal;
  assert.equal(await probeServer(signal), true);
  assert.equal(await probeServer(signal), false);
  assert.equal(await probeServer(signal), false);
});

test('prazo limita a espera e não repete uma escrita de resultado desconhecido', async (t) => {
  // Captura somente o prazo deste transporte, sem esperar 15 segundos no teste.
  let expire: (() => void) | undefined, calls = 0, cleared = false;
  t.mock.method(globalThis, 'setTimeout', (callback: () => void) => { expire = callback; return 1; });
  t.mock.method(globalThis, 'clearTimeout', () => { cleared = true; });
  t.mock.method(globalThis, 'fetch', async (_path: unknown, init: RequestInit) => {
    calls++;
    return new Promise<Response>((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)));
  });
  const pending = request('/api/test', { method: 'POST', body: '{}' });
  expire!(); await assert.rejects(pending, NetworkError);
  assert.equal(calls, 1); assert.equal(cleared, true);
});
