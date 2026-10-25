import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { configureYtDlpCookieState, prepareYtDlpCookies } from './ytDlpOptions.js';

const jar = (sid: string) => `# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\t__Secure-3PSID\t${sid}\n`;

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'ytdlp-cookies-test-'));
  const source = join(root, 'youtube-cookies.txt');
  const state = join(root, 'state');
  configureYtDlpCookieState(state);
  return { source, live: join(state, 'youtube-cookies.live.txt') };
}

// Simula o yt-dlp gravando os cookies renovados no arquivo que recebeu em --cookies.
function runYtDlp(source: string, renewedSid: string, succeeded: boolean) {
  const cookies = prepareYtDlpCookies(source);
  const used = readFileSync(cookies.args[1]!, 'utf8');
  writeFileSync(cookies.args[1]!, jar(renewedSid));
  cookies.cleanup(succeeded);
  return used;
}

test('cookies renovados por uma execução bem-sucedida são usados na próxima', () => {
  const { source } = setup();
  writeFileSync(source, jar('original'));
  assert.equal(runYtDlp(source, 'renovado-1', true), jar('original'));
  assert.equal(runYtDlp(source, 'renovado-2', true), jar('renovado-1'));
});

test('execução que falhou não altera a cópia viva', () => {
  const { source, live } = setup();
  writeFileSync(source, jar('original'));
  runYtDlp(source, 'quebrado', false);
  assert.equal(readFileSync(live, 'utf8'), jar('original'));
});

test('arquivo sem sessão da conta não substitui a cópia viva', () => {
  const { source, live } = setup();
  writeFileSync(source, jar('original'));
  const cookies = prepareYtDlpCookies(source);
  writeFileSync(cookies.args[1]!, '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tYSC\tx\n');
  cookies.cleanup(true);
  assert.equal(readFileSync(live, 'utf8'), jar('original'));
});

test('um arquivo novo enviado ao servidor volta a ser o ponto de partida', () => {
  const { source } = setup();
  writeFileSync(source, jar('original'));
  runYtDlp(source, 'renovado', true);
  writeFileSync(source, jar('novo-envio'));
  assert.equal(runYtDlp(source, 'x', true), jar('novo-envio'));
});
