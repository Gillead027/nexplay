# Confiabilidade no PC

O PC continua hospedando a API, o chat, os arquivos e a voz. Esta etapa não altera
o formato do banco nem reinicia os serviços em uso.

## Recuperação da conexão

- Falha de rede, erro do servidor e resposta HTML inesperada não significam que
  a pessoa saiu da conta. Somente a recusa real de sessão (401) abre o login.
- Com o chat desconectado há uma carência de três segundos. Depois, uma sondagem
  de até três segundos verifica a API. Duas falhas consecutivas mostram que o
  servidor não pôde ser alcançado; uma resposta saudável distingue isso da
  reconexão apenas do chat. Não há sondagens adicionais enquanto o chat funciona.
- Falhas da API não forçam o recarregamento da página durante uma chamada.
- Pedidos comuns têm prazo de 15 segundos; arquivos, de dois minutos. Escritas
  nunca são repetidas automaticamente: uma resposta perdida pode esconder um
  envio que já foi aceito. Confira a conversa antes de reenviar.
- A tela guardada no aparelho continua atendendo novas aberturas sem servidor.
  Sua recuperação exige o JSON de saúde da API, não apenas um HTTP 200 do túnel.

## Backup diário, sem parar o app

`scripts/pc/backup.py` usa a API de backup online do SQLite e exporta os objetos
do MinIO pela interface S3. Não copia os arquivos internos do MinIO em uso.
O processo inclui todos os dados atuais, as configurações e o agente do túnel.

Antes de marcar sucesso, extrai o arquivo em uma pasta temporária isolada,
abre a cópia do banco, confere integridade, referências e quantidades e compara
os hashes dos arquivos e objetos. Não restaura nada sobre os dados em produção.
Confere também o hash da segunda cópia no Windows. Essa verificação demonstra
a recuperação dos arquivos e do banco, sem simular toda a infraestrutura nova.

Locais no PC:

- Linux: `/opt/nexplay-pc/backups/pc/` (acesso somente de administrador).
- Windows: `C:\nexplay-backup\pc\` (usuário atual, SYSTEM e Administradores).
- Último sucesso: `/opt/nexplay-pc/backups/pc/LAST_OK.json`.
- Serviço: `nexplay-backup.service`; agenda: `nexplay-backup.timer`, diariamente
  às 04:17 de São Paulo. `Persistent=true` executa uma agenda perdida quando
  o Linux volta a iniciar. O PC precisa estar ligado para hospedar o app.

Os arquivos contêm dados particulares e credenciais de recuperação. Nunca
colocar os arquivos de backup no GitHub, no cérebro ou em uma pasta pública.
As duas cópias estão no mesmo PC: não protegem contra perda física desse disco.
Nesta etapa não há exclusão automática de backups nem armazenamento pago.

Requer Python 3.12 ou posterior, Docker, o runtime em `/opt/nexplay-pc` e o
diretório protegido do Windows previamente criado. O exportador usa a imagem
da API já instalada, com limites de CPU e memória, e é removido ao terminar.
Uma execução simultânea é recusada; uma falha não atualiza `LAST_OK.json`.

Para conferir a agenda e o último trabalho, dentro do Linux:

```sh
systemctl list-timers nexplay-backup.timer
systemctl status nexplay-backup.service
journalctl -u nexplay-backup.service --no-pager -n 20
cat /opt/nexplay-pc/backups/pc/LAST_OK.json
```

Uma restauração real exige um ambiente separado e uma decisão explícita de
trocar a instância em uso. Não há comando que sobrescreva o banco automaticamente.

## Verificações antes de publicar

`npm test` inclui também os testes unitários do aplicativo de Windows. Os testes
da API têm configuração fictícia explícita, independente do `.env` particular.
O fluxo do GitHub confere tipos, testes, compilação, restauração de exemplo e
inicialização real do Electron em um perfil isolado. Usa somente máquinas
padrão para o repositório público, sem guardar artefatos ou cache; os trabalhos
são desativados caso o repositório passe a ser privado.
As integrações aguardam até um minuto pela API temporária: a máquina Windows
do GitHub inicia mais lentamente que o PC local. As verificações de comportamento
e acesso continuam iguais; o prazo apenas evita reprovar um início ainda em curso.

O frontend pode ser atualizado copiando primeiro os novos arquivos com hash e
trocando a página inicial atomicamente. Os arquivos anteriores devem permanecer
para quem já está conectado. A imagem persistida precisa receber o mesmo
conteúdo para o próximo início do PC, sem recriar o container em uso.
