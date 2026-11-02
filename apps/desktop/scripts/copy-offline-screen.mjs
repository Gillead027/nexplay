// A tela de servidor fora do ar é uma só, a do site (apps/web/public). O build copia para dentro do app, porque é
// justamente quando o servidor some que ela precisa estar no disco.
import { copyFileSync, mkdirSync } from 'node:fs';

const target = new URL('../dist/suspensao/', import.meta.url);
mkdirSync(target, { recursive: true });
for (const file of ['suspensao.html', 'suspensao.css', 'suspensao.js', 'logo-320.png']) {
  copyFileSync(new URL(`../../web/public/${file}`, import.meta.url), new URL(file, target));
}
