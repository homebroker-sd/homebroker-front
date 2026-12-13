# Homebroker SD

Corretora de cripto da disciplina de Sistemas Distribuídos: três serviços Spring Boot e um front web.

| Repositório | Porta | O que faz |
|---|---|---|
| `servico-cotacoes` | 8081 | Busca os preços na Binance a cada 3 s |
| `servico-carteira` | 8082 | Saldo (USDT) e ativos de cada conta; reservas e liquidação dos negócios |
| `servico-ordens` | 8083 | Livro de ofertas: casa compras com vendas de outros usuários |
| `homebroker-front` | 8080 | Página de negociação e teste de carga |

```
navegador ──▶ front:8080 ──▶ /api/cotacoes ─▶ cotacoes:8081 ─▶ Binance
                         ├─▶ /api/carteira ─▶ carteira:8082 (PostgreSQL)
                         └─▶ /api/ordens   ─▶ ordens:8083  (H2 em arquivo)
ordens ─▶ carteira (reservas e liquidação)    ordens, carteira ─▶ cotacoes (preço)
```

## Como rodar

Precisa de **Java 25**, **PostgreSQL** (usuário `postgres`, senha `704015`) e **Node.js 20+**.

### 1. Clonar

```bash
mkdir homebroker-sd
cd homebroker-sd
git clone https://github.com/homebroker-sd/servico-cotacoes.git
git clone https://github.com/homebroker-sd/servico-carteira.git
git clone https://github.com/homebroker-sd/servico-ordens.git
git clone https://github.com/homebroker-sd/homebroker-front.git
```

### 2. Criar o banco da carteira

Mac (Postgres.app):
```bash
/Applications/Postgres.app/Contents/Versions/latest/bin/psql -U postgres -c "CREATE DATABASE carteiradb;"
```

Windows (PowerShell; troque `16` pela versão instalada):
```powershell
& "C:\Program Files\PostgreSQL\16\bin\psql.exe" -U postgres -c "CREATE DATABASE carteiradb;"
```

As tabelas e as contas de teste são criadas sozinhas na primeira subida. O serviço de ordens usa H2 e não precisa
de nada.

### 3. Subir (um terminal para cada, nesta ordem)

Mac:
```bash
cd servico-cotacoes
./mvnw spring-boot:run
```
```bash
cd servico-carteira
./mvnw spring-boot:run
```
```bash
cd servico-ordens
./mvnw spring-boot:run
```
```bash
cd homebroker-front
node server.mjs
```

Windows: igual, trocando `./mvnw` por `.\mvnw.cmd`.

Abra **http://localhost:8080**. As três bolinhas do topo devem ficar verdes.

Se a senha do Postgres for outra, suba a carteira com `DB_PASSWORD=suasenha ./mvnw spring-boot:run` (Mac) ou
`$env:DB_PASSWORD="suasenha"` antes do `.\mvnw.cmd spring-boot:run` (Windows).

### Zerar tudo

Pare a carteira e as ordens, apague e recrie o `carteiradb` (`DROP DATABASE carteiradb;` e depois o `CREATE` acima),
apague a pasta `servico-ordens/data` e suba de novo.

## Contas de teste

| Conta | Saldo (USDT) | Ativos |
|---|---|---|
| 1 · Kaio Renato | 10.000 | — |
| 2 · Ana Souza | 5.000 | 0,5 BTC · 4 ETH |
| 3 · Bruno Lima | 2.000 | 50 SOL · 0,2 BTC |
| 4 · Carla Dias | 20.000 | — |

## Roteiro de demonstração

1. **Kaio** compra 0,01 BTC com ordem limitada. Ninguém está vendendo: a ordem fica no livro e o valor fica reservado.
2. **Ana** vende 0,005 BTC a mercado. O negócio fecha contra a ordem do Kaio, que fica parcial.
3. **Carla** compra ETH a mercado. Ninguém vende ETH: a ordem é cancelada.
4. **Kaio** tenta vender ETH: rejeitada, ele não tem.
5. **Kaio** cancela a ordem parcial: o dinheiro reservado volta.
6. **Teste de carga**: centenas de ordens simultâneas; no fim os totais de USDT e de cada ativo são iguais antes e depois.

## Regra: só compra quem encontra vendedor

- O sistema nunca é contraparte. Uma compra só executa contra uma venda de outro usuário que já está no livro.
- Para vender, o ativo precisa estar na carteira; ele fica reservado enquanto a ordem está aberta.
- A liquidação só move valores entre as contas. Cripto só existe a partir da carga inicial.

## Concorrência

**Cotações**: uma thread agendada busca os preços e troca o mapa inteiro de uma vez (`AtomicReference` com mapa
imutável). As threads HTTP só leem, sem lock.

**Carteira**
- `ReentrantLock` por conta: operações na mesma conta em fila; contas diferentes em paralelo.
- A liquidação mexe em duas contas e pega os locks sempre em ordem crescente de id, para evitar deadlock.
- `Semaphore` limita as transações simultâneas no banco.
- `tryLock` com timeout: nunca espera para sempre.
- Toda operação é idempotente (tabela `transacoes_processadas`): repetir uma chamada não tem efeito.

**Ordens**
- Um livro e um lock por ativo: ordens de BTC são processadas uma de cada vez; BTC e ETH em paralelo.
- Cancelar e casar usam o mesmo lock, então um cancelamento nunca acontece no meio de um negócio.
- `Idempotency-Key` + `UNIQUE` no banco: a mesma ordem enviada duas vezes vira uma só.
- A liquidação roda em outra thread; se a carteira falhar, uma tarefa agendada tenta de novo a cada 5 s.

**Front**
- Painéis atualizados em paralelo (`Promise.allSettled`).
- Respostas atrasadas de uma conta ou ativo anterior são descartadas.
- A boleta reutiliza a mesma `Idempotency-Key` ao reenviar.
- Teste de carga com um semáforo limitando as requisições simultâneas.

## Testes

```bash
./mvnw test
```

- **Carteira**: 1000 threads gastando o mesmo saldo; 400 negócios cruzados entre duas contas sem deadlock.
- **Ordens**: regras do livro e um estresse com 64 threads conferindo que nada é criado nem destruído.
