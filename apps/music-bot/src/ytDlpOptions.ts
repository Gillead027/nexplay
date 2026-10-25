import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// O arquivo de cookies enviado para o servidor (YTDLP_COOKIES_PATH, montado só para leitura) é só o ponto de
// partida. O YouTube devolve cookies renovados a cada requisição e o yt-dlp os grava de volta no arquivo que
// recebeu em --cookies. Antes essa cópia era jogada fora no fim de cada execução, então a sessão nunca era
// renovada e o YouTube a derrubava em pouco tempo. Agora a versão renovada fica em
// `<stateDir>/youtube-cookies.live.txt` e é ela que a próxima execução usa. Quando um arquivo novo é enviado
// (conteúdo diferente do que originou a cópia viva), ele volta a ser o ponto de partida.
let cookieStateDir = '';

export function configureYtDlpCookieState(dir: string): void {
  cookieStateDir = dir;
}

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

// Cópia por arquivo temporário + rename: quem lê a cópia viva nunca vê um arquivo pela metade.
function atomicCopy(from: string, to: string): void {
  const temporary = `${to}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    copyFileSync(from, temporary);
    renameSync(temporary, to);
  } finally {
    rmSync(temporary, { force: true });
  }
}

// Só devolve à cópia viva um arquivo que ainda tem a sessão da conta; se o YouTube tiver deslogado, mantém a anterior.
const hasAccountSession = (jar: string) => /\t(?:__Secure-3PSID|SID)\t\S/.test(jar);

interface LiveJar { path: string; markerPath: string; sourceHash: string }

function liveJar(sourcePath: string): LiveJar {
  const dir = cookieStateDir || join(tmpdir(), 'nexplay-ytdlp-cookies');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'youtube-cookies.live.txt');
  const markerPath = join(dir, 'youtube-cookies.source-sha256');
  const sourceHash = sha256(readFileSync(sourcePath));
  const knownHash = existsSync(markerPath) ? readFileSync(markerPath, 'utf8').trim() : '';
  if (knownHash !== sourceHash || !existsSync(path)) {
    atomicCopy(sourcePath, path);
    writeFileSync(markerPath, sourceHash);
  }
  return { path, markerPath, sourceHash };
}

// `cleanup(true)` depois de uma execução bem-sucedida do yt-dlp guarda os cookies renovados; `cleanup()` só apaga.
export function prepareYtDlpCookies(path = ''): { args: string[]; cleanup: (succeeded?: boolean) => void } {
  if (!path) return { args: [], cleanup: () => {} };
  const directory = mkdtempSync(join(tmpdir(), 'sausimusic-cookies-'));
  try {
    const live = liveJar(path);
    const destination = join(directory, 'cookies.txt');
    copyFileSync(live.path, destination);
    const cleanup = (succeeded = false) => {
      try {
        if (!succeeded) return;
        // Se um arquivo novo foi enviado enquanto o yt-dlp rodava, ele vence.
        if (readFileSync(live.markerPath, 'utf8').trim() !== live.sourceHash) return;
        if (hasAccountSession(readFileSync(destination, 'utf8'))) atomicCopy(destination, live.path);
      } catch {
        // Guardar a renovação é melhor esforço: falhar aqui não pode derrubar a música.
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    };
    return { args: ['--cookies', destination], cleanup };
  } catch {
    rmSync(directory, { recursive: true, force: true });
    throw new Error('Não foi possível ler a autenticação configurada do YouTube.');
  }
}

export function ytDlpError(stderr: string): Error {
  if (/confirm you.re not a bot|cookies are no longer valid|login required|sign in/i.test(stderr)) {
    return new Error('O YouTube exige autenticação nesta conexão. Os cookies da conta precisam ser atualizados no servidor.');
  }
  return new Error('Não foi possível obter esta faixa do YouTube. Ela pode estar indisponível ou restrita nesta região.');
}
