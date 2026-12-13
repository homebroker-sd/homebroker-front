# Homebroker SD — front e guia do projeto

Corretora de cripto feita para a disciplina de Sistemas Distribuídos. São três serviços Spring Boot e um front web:

| Peça | Porta | O que faz |
|---|---|---|
| `servico-cotacoes` | 8081 | Busca os preços na Binance a cada 3 s e os serve por REST e por stream (SSE) |
| `servico-carteira` | 8082 | Saldo em USDT e ativos de cada conta; reservas e liquidação dos negócios |
| `servico-ordens` | 8083 | Livro de ofertas por ativo: casa compras com vendas de outros usuários |
| `homebroker-front` | 8080 | Página de negociação + laboratório de concorrência |

```
                ┌──────────── navegador (front) ────────────┐
                │  SSE de cotações · polling paralelo ·     │
                │  Idempotency-Key · laboratório            │
                └───────┬──────────────┬──────────────┬─────┘
                        │ /api/cotacoes│ /api/carteira│ /api/ordens
                        ▼              ▼              ▼
   Binance ◀── cotacoes:8081     carteira:8082 ◀── ordens:8083
                    ▲               (PostgreSQL)     (H2 em arquivo)
                    └──────── preço de referência ───────┘
```

## Como rodar

Pré-requisitos: Java 25, Maven (ou o `mvnw` de cada projeto), Node 20+ e o PostgreSQL com o banco `carteiradb`
(usuário/senha padrão `postgres`/`704015`, podem ser trocados com `DB_URL`, `DB_USER`, `DB_PASSWORD`).

Clone os quatro repositórios lado a lado e, em quatro terminais:

```bash
cd servico-cotacoes && ./mvnw spring-boot:run
cd servico-carteira && ./mvnw spring-boot:run
cd servico-ordens   && ./mvnw spring-boot:run
cd homebroker-front && node server.mjs      # abra http://localhost:8080
```

O `server.mjs` não tem dependências: serve a página e repassa `/api/*` para os serviços, então o navegador fala com uma
origem só (sem CORS).

> Atenção: o modelo da carteira mudou (quantidades fracionadas, reservas, chave de idempotência nova).
> Se o `carteiradb` já existia, apague e recrie o banco antes de subir a carteira.

Contas criadas na primeira subida (todas em USDT):

| Conta | Saldo | Ativos |
|---|---|---|
| 1 · Kaio Renato | 10.000 | — |
| 2 · Ana Souza | 5.000 | 0,5 BTC · 4 ETH |
| 3 · Bruno Lima | 2.000 | 50 SOL · 0,2 BTC |
| 4 · Carla Dias | 20.000 | — |

Kaio e Carla só conseguem cripto comprando da Ana ou do Bruno.

## Roteiro de demonstração

1. Como **Kaio**, compre 0,01 BTC com ordem limitada. Ninguém está vendendo: a ordem fica **no livro** e o dinheiro
   aparece em "Reservado em ordens".
2. Troque para **Ana** e venda 0,005 BTC a mercado. O negócio fecha contra a ordem do Kaio, aparece em "Últimos
   negócios" e as duas carteiras mudam. A ordem do Kaio fica **parcial**.
3. Como **Carla**, compre ETH a mercado com o livro vazio: a ordem é cancelada com "Nenhuma contraparte disponível".
4. Como **Kaio**, tente vender ETH: rejeitada, ele não tem ETH.
5. Cancele a ordem parcial do Kaio: o restante da reserva volta para o saldo livre.
6. Rode o **laboratório**: centenas de ordens simultâneas de todas as contas, cada uma enviada duas vezes com a mesma
   chave. No fim, a auditoria mostra os totais de USDT e de cada ativo antes e depois: iguais.

## Regra "nada vem do além"

- O sistema nunca é contraparte. Uma compra só executa contra uma **venda já registrada por outro usuário** no livro;
  sem vendedor, ela espera (limitada) ou é cancelada (a mercado).
- Para vender, o ativo precisa existir na carteira: ele é **reservado** na hora em que a ordem entra. Não dá para vender
  duas vezes o mesmo BTC em ordens diferentes.
- A liquidação só **move** valores de reservas para a outra conta, numa transação. O endpoint antigo
  `POST /contas/{id}/ativos`, que criava ativos do nada, foi removido.
- `GET /auditoria` (carteira) soma tudo o que existe no sistema; os testes e o laboratório conferem que negociar não
  muda esses totais.

## Onde está a concorrência (para a apresentação)

**Cotações**
- Um escritor (thread agendada) e muitos leitores: o snapshot de preços é um mapa imutável trocado atomicamente por um
  `AtomicReference` (publicação segura, leitores nunca bloqueiam).
- Stream SSE: assinantes numa `CopyOnWriteArrayList`, notificados em threads virtuais para que um cliente lento não
  atrase a busca na Binance.

**Carteira**
- `ReentrantLock` justo por conta (`ConcurrentHashMap.computeIfAbsent`): operações na mesma conta em fila,
  contas diferentes em paralelo.
- Liquidação envolve duas contas: os locks são pegos **sempre em ordem crescente de id**. Sem isso, "A paga B" e
  "B paga A" ao mesmo tempo dão deadlock. O teste `LiquidacaoConcorrenteTest` roda 400 negócios cruzados assim.
- `Semaphore` justo limita transações simultâneas no banco; é adquirido **depois** dos locks.
- `tryLock` com timeout: nunca espera para sempre; responde 503 e o cliente repete.
- `SELECT ... FOR UPDATE` (lock pessimista) e `@Version` (otimista) protegem mesmo com várias instâncias da carteira.
- Toda operação é **idempotente** (tabela `transacoes_processadas`), então repetir uma chamada é seguro.

**Ordens**
- Um livro de ofertas e um lock justo **por ativo**: ordens de BTC são serializadas entre si; BTC e ETH casam em
  paralelo. Cancelar e casar usam o mesmo lock, então um cancelamento nunca acontece no meio de um casamento.
- Prioridade preço-tempo com uma sequência global (`AtomicLong`).
- Idempotência por `Idempotency-Key` + constraint `UNIQUE` no banco (duas requisições iguais ao mesmo tempo: o banco
  decide quem ganha).
- Saga com compensação: reserva → casamento → liquidação; rejeição ou cancelamento devolvem a reserva.
- Liquidação assíncrona em threads virtuais, com retry (backoff exponencial + jitter) e uma tarefa agendada que repete
  negócios pendentes: **consistência eventual** se a carteira cair.
- Ao reiniciar, o livro é **remontado** a partir das ordens abertas gravadas.

**Front**
- Cotações por SSE (push), com volta automática para polling se o stream cair.
- Painéis atualizados em paralelo com `Promise.allSettled`: um serviço fora do ar não trava os outros.
- "Última resposta vence": respostas atrasadas de uma conta/ativo que o usuário já trocou são descartadas.
- A boleta gera uma `Idempotency-Key` por ordem e a reusa no reenvio; clique duplo não cria duas ordens.
- Laboratório: pool de requisições limitado por um semáforo escrito em JS, com auditoria de conservação.
- Polling pausa quando a aba está escondida.

## Revisão: problemas encontrados e corrigidos

**Carteira**
1. **Débito com valor negativo virava crédito** (`saldo - (-50)`). Agora valores e quantidades precisam ser > 0.
2. **Idempotência quebrada no estorno**: `transacoes_processadas` usava só o `orderId` como chave. O estorno de uma
   ordem sobrescrevia o registro do débito (mesma PK), e um retry do débito passava de novo. Agora a chave é
   `TIPO:operacaoId`, e o estorno também é idempotente.
3. **`adicionarAtivo` não era idempotente** e, pior, criava cripto do nada. Removido; ativos só chegam por liquidação.
4. **Semáforo antes do lock**: threads esperando o lock de uma conta "quente" seguravam as 10 permissões e travavam
   operações de outras contas. Inverti a ordem.
5. **Quantidade `Integer` e saldo com 2 casas**: não dá para comprar 0,001 BTC. Agora `BigDecimal` com 8 casas.
6. A carteira não calculava o **valor da carteira**: agora `GET /contas/{id}` usa as cotações para mostrar preço atual,
   valor e variação de cada ativo e o patrimônio total.
7. Timeout de lock virava erro 500 (e `IllegalArgumentException` sempre virava 404). Agora: 404 conta inexistente,
   400 requisição inválida, 422 saldo insuficiente, 503 conta ocupada.
8. O teste dizia "100 threads" e "98 bloqueadas" mas rodava 1000; ajustado, e os testes agora usam H2 (não precisam de
   PostgreSQL rodando).

**Cotações**
1. **Um símbolo deslistado derruba o lote inteiro**: a Binance responde 400 para a lista toda. A lista tinha símbolos
   que provavelmente não existem mais lá (ex.: `MATICUSDT`, `FTMUSDT`), e nesse caso o cache nunca era preenchido.
   Agora, se der 400, o serviço busca todos os preços uma vez, filtra e tira os inválidos dos próximos lotes.
2. O intervalo era 2 s (a proposta era 3 s); virou configuração (`binance.intervalo-ms=3000`).
3. Sem timeouts no Feign: uma chamada pendurada atrasava todas as atualizações. Agora 2–2,5 s.
4. A resposta não dizia se o preço era velho; agora tem `atualizadoEm` e `desatualizada`.
5. O executor agendado não era encerrado no shutdown (`@PreDestroy`).

**Ordens** — reescrito do zero, como combinado (o protótipo chamava endpoints que não existiam na carteira e
executava ao preço da Binance sem contraparte).
