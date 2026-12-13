// Homebroker SD — front sem framework.
// Concorrencia no cliente:
//  1. Os paineis sao atualizados em paralelo (Promise.allSettled): se um servico cair,
//     os outros paineis continuam funcionando.
//  2. "Ultima resposta vence": se o usuario troca de conta/ativo enquanto uma resposta
//     ainda esta chegando, a resposta atrasada e descartada.
//  3. Idempotency-Key: a boleta gera uma chave por ordem e a reutiliza se precisar reenviar.
//  4. Teste de carga: muitas requisicoes simultaneas, limitadas por um semaforo.

const API = { cotacoes: '/api/cotacoes', carteira: '/api/carteira', ordens: '/api/ordens' };
const $ = (id) => document.getElementById(id);

const estado = {
  contaId: 1,
  ticker: 'BTC',
  contas: [],
  ativos: [],
  precos: {},      // "BTCUSDT" -> preco
  carteira: null,
};
const geracao = { livro: 0, carteira: 0, ordens: 0 };

// ------------------------------------------------------------------ utilitarios

const nf = (dec) => new Intl.NumberFormat('pt-BR', { minimumFractionDigits: dec, maximumFractionDigits: dec });
const fmtUsd = (v) => (v == null ? '–' : nf(2).format(v) + ' USDT');
const fmtPreco = (v) => (v == null ? '–' : nf(v < 1 ? 5 : 2).format(v));
const fmtQtd = (v) => (v == null ? '–' : new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 8 }).format(v));
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const uuid = () => (crypto.randomUUID ? crypto.randomUUID()
  : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0; return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  }));

function marcarServico(nome, ok) {
  const li = document.querySelector(`#servicos [data-s="${nome}"]`);
  li.classList.toggle('ok', ok);
  li.classList.toggle('falha', !ok);
}

class ErroHttp extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

async function http(servico, caminho, opcoes = {}) {
  let resp;
  try {
    resp = await fetch(API[servico] + caminho, {
      ...opcoes,
      headers: { 'content-type': 'application/json', ...(opcoes.headers || {}) },
    });
  } catch {
    marcarServico(servico, false);
    throw new ErroHttp(0, 'Sem conexão com o serviço de ' + servico);
  }
  marcarServico(servico, resp.status < 500);
  const texto = await resp.text();
  const corpo = texto ? JSON.parse(texto) : null;
  if (!resp.ok) throw new ErroHttp(resp.status, corpo?.mensagem || corpo?.erro || `Erro ${resp.status}`);
  return corpo;
}

// ------------------------------------------------------------------ cotacoes

async function atualizarCotacoes() {
  const lista = await http('cotacoes', '');
  for (const c of lista) estado.precos[c.symbol] = Number(c.price);
  $('faixa').innerHTML = lista
    .filter((c) => c.symbol !== 'USDTBRL')
    .map((c) => `<span><b>${esc(c.symbol.replace('USDT', ''))}</b>${fmtPreco(Number(c.price))}</span>`)
    .join('');
  desenharAtivos();
  atualizarResumoBoleta();
}

function desenharAtivos() {
  $('lista-ativos').innerHTML = estado.ativos.map((t) => `
    <li><button type="button" data-ticker="${t}" aria-pressed="${t === estado.ticker}">
      <b>${t}</b><span>${fmtPreco(estado.precos[t + 'USDT'])}</span>
    </button></li>`).join('');
}

// ------------------------------------------------------------------ livro e negocios

async function atualizarLivro() {
  const g = ++geracao.livro;
  const ticker = estado.ticker;
  const [livro, negocios] = await Promise.all([
    http('ordens', `/livro/${ticker}`),
    http('ordens', `/negocios?ticker=${ticker}`),
  ]);
  if (g !== geracao.livro) return; // resposta de uma selecao antiga: descarta
  desenharLivro(livro);
  desenharNegocios(negocios);
}

function desenharLivro(livro) {
  $('livro-ticker').textContent = livro.ticker;
  $('livro-ref').textContent = livro.precoReferencia ? `Binance: ${fmtPreco(livro.precoReferencia)} USDT` : '';
  const maior = Math.max(1e-12, ...[...livro.compras, ...livro.vendas].map((n) => n.quantidade));
  const linhas = (niveis, vazio) => niveis.length === 0
    ? `<li class="vazio">${vazio}</li>`
    : niveis.map((n) => `<li style="--prof:${(n.quantidade / maior) * 100}%">
        <span>${fmtPreco(n.preco)}</span><span>${fmtQtd(n.quantidade)}</span><span>${n.ordens}</span></li>`).join('');
  $('livro-vendas').innerHTML = linhas(livro.vendas, 'Sem ofertas de venda');
  $('livro-compras').innerHTML = linhas(livro.compras, 'Sem ofertas de compra');

  const c = livro.compras[0]?.preco, v = livro.vendas[0]?.preco;
  $('spread').innerHTML = c != null && v != null ? `<strong>${fmtPreco((c + v) / 2)}</strong>spread ${fmtPreco(v - c)}` : '';
}

function desenharNegocios(lista) {
  $('negocios').innerHTML = lista.length === 0
    ? '<li><span>Sem negócios.</span></li>'
    : lista.map((n) => `<li>
        <span>${new Date(n.criadoEm).toLocaleTimeString('pt-BR')}</span>
        <span>${fmtPreco(n.preco)}</span>
        <span>${fmtQtd(n.quantidade)}</span>
        <span class="${n.status === 'LIQUIDADO' ? '' : 'pendente'}">${n.status === 'LIQUIDADO' ? `#${n.vendedorId} → #${n.compradorId}` : 'liquidando…'}</span>
      </li>`).join('');
}

// ------------------------------------------------------------------ carteira e ordens

async function atualizarCarteira() {
  const g = ++geracao.carteira;
  const c = await http('carteira', `/contas/${estado.contaId}`);
  if (g !== geracao.carteira) return;
  estado.carteira = c;
  $('patrimonio').textContent = fmtUsd(c.patrimonioTotal);
  $('saldo').textContent = fmtUsd(c.saldo);
  $('reservado').textContent = fmtUsd(c.saldoReservado);
  $('posicoes').innerHTML = c.ativos.length === 0
    ? '<tr class="vazio"><td colspan="7">Sem ativos.</td></tr>'
    : c.ativos.map((a) => `<tr>
        <td><b>${esc(a.ticker)}</b></td>
        <td>${fmtQtd(a.quantidade)}</td>
        <td>${Number(a.quantidadeReservada) ? fmtQtd(a.quantidadeReservada) : '–'}</td>
        <td>${fmtPreco(a.precoMedio)}</td>
        <td>${fmtPreco(a.precoAtual)}</td>
        <td>${fmtUsd(a.valorAtual)}</td>
        <td class="${a.variacaoPercentual > 0 ? 'pos' : a.variacaoPercentual < 0 ? 'neg' : ''}">${a.variacaoPercentual == null ? '–' : nf(2).format(a.variacaoPercentual) + '%'}</td>
      </tr>`).join('');
  atualizarResumoBoleta();
}

const nomeStatus = { PENDENTE: 'Reservando', ABERTA: 'No livro', PARCIAL: 'Parcial', EXECUTADA: 'Executada', CANCELADA: 'Cancelada', REJEITADA: 'Rejeitada' };

async function atualizarOrdens() {
  const g = ++geracao.ordens;
  const lista = await http('ordens', `?contaId=${estado.contaId}`);
  if (g !== geracao.ordens) return;
  $('minhas-ordens').innerHTML = lista.length === 0
    ? '<tr class="vazio"><td colspan="5">Nenhuma ordem.</td></tr>'
    : lista.map((o) => `<tr title="${esc(o.mensagem)}">
        <td><span class="${o.lado === 'COMPRA' ? 'pos' : 'neg'}">${o.lado === 'COMPRA' ? 'Compra' : 'Venda'}</span> <b>${esc(o.ticker)}</b></td>
        <td>${fmtPreco(o.precoLimite)}</td>
        <td>${fmtQtd(o.quantidadeExecutada)} / ${fmtQtd(o.quantidade)}</td>
        <td><span class="selo ${o.status}">${nomeStatus[o.status]}</span></td>
        <td>${o.status === 'ABERTA' || o.status === 'PARCIAL' ? `<button class="cancelar" data-cancelar="${o.id}" title="Cancelar ordem" aria-label="Cancelar ordem">✕</button>` : ''}</td>
      </tr>`).join('');
}

// ------------------------------------------------------------------ boleta

let chavePendente = null; // reaproveitada se o envio falhar: o reenvio nao duplica a ordem

function lerBoleta() {
  const f = $('form-ordem');
  return {
    lado: f.lado.value,
    tipo: f.tipo.value,
    quantidade: Number(String($('qtd').value).replace(',', '.')),
    preco: Number(String($('preco').value).replace(',', '.')),
  };
}

function atualizarResumoBoleta() {
  const b = lerBoleta();
  const ref = estado.precos[estado.ticker + 'USDT'];
  const preco = b.tipo === 'MERCADO' ? ref : b.preco;
  $('total').textContent = b.quantidade > 0 && preco > 0 ? '≈ ' + fmtUsd(b.quantidade * preco) : '–';
  $('un-qtd').textContent = `(${estado.ticker})`;
  $('preco').disabled = b.tipo === 'MERCADO';
  $('preco').placeholder = ref ? ref.toFixed(2) : '';
  $('dica-tipo').textContent = b.tipo === 'MERCADO' ? 'Limite de 10% em relação à cotação.' : '';
  const botao = $('enviar');
  botao.className = 'enviar ' + (b.lado === 'COMPRA' ? 'compra' : 'venda');
  if (!botao.disabled) botao.textContent = `${b.lado === 'COMPRA' ? 'Comprar' : 'Vender'} ${estado.ticker}`;

  const c = estado.carteira;
  if (!c) return;
  if (b.lado === 'COMPRA') {
    $('disp-rotulo').textContent = 'Saldo disponível';
    $('disponivel').textContent = fmtUsd(c.saldo);
  } else {
    const pos = c.ativos.find((a) => a.ticker === estado.ticker);
    $('disp-rotulo').textContent = `${estado.ticker} disponível`;
    $('disponivel').textContent = fmtQtd(pos ? pos.quantidade : 0);
  }
}

function avisar(texto, tipo) {
  $('retorno').textContent = texto;
  $('retorno').className = 'retorno ' + tipo;
}

async function enviarOrdem(ev) {
  ev.preventDefault();
  const b = lerBoleta();
  if (!(b.quantidade > 0)) return avisar('Informe uma quantidade maior que zero.', 'erro');
  if (b.tipo === 'LIMITE' && !(b.preco > 0)) return avisar('Informe o preço limite.', 'erro');

  chavePendente ||= uuid();
  const botao = $('enviar');
  botao.disabled = true;
  botao.textContent = 'Enviando…';
  try {
    const ordem = await http('ordens', '', {
      method: 'POST',
      headers: { 'Idempotency-Key': chavePendente },
      body: JSON.stringify({ contaId: estado.contaId, ticker: estado.ticker, lado: b.lado, tipo: b.tipo,
        quantidade: b.quantidade, preco: b.tipo === 'LIMITE' ? b.preco : null }),
    });
    chavePendente = null;
    const tipo = ordem.status === 'REJEITADA' ? 'erro' : ordem.status === 'EXECUTADA' ? 'ok' : 'info';
    avisar(`${nomeStatus[ordem.status]}: ${ordem.mensagem}`, tipo);
  } catch (e) {
    if (e.status !== 0 && e.status < 500) chavePendente = null; // erro definitivo: proxima ordem e outra
    avisar(e.status === 0 || e.status >= 500 ? `${e.message}. Tente novamente.` : e.message, 'erro');
  } finally {
    botao.disabled = false;
    atualizarResumoBoleta();
    atualizarTudo();
  }
}

// ------------------------------------------------------------------ ciclo de atualizacao

function atualizarTudo() {
  return Promise.allSettled([atualizarLivro(), atualizarCarteira(), atualizarOrdens()]);
}

async function ciclo() {
  for (let i = 0; ; i++) {
    if (i % 2 === 0) await atualizarCotacoes().catch(() => {}); // a cada 3 s
    await atualizarTudo();                                        // a cada 1,5 s
    await dormir(1500);
  }
}

async function carregarContas() {
  estado.contas = await http('carteira', '/contas');
  $('seletor-conta').innerHTML = estado.contas
    .map((c) => `<option value="${c.id}">#${c.id} · ${esc(c.titular)}</option>`).join('');
}

// ------------------------------------------------------------------ teste de carga

function criarSemaforo(maximo) {
  let livres = maximo;
  const fila = [];
  return {
    async adquirir() {
      if (livres > 0) { livres--; return; }
      await new Promise((r) => fila.push(r));
    },
    liberar() {
      const proximo = fila.shift();
      if (proximo) proximo(); else livres++;
    },
  };
}

async function rodarTesteDeCarga(ev) {
  ev.preventDefault();
  const n = Math.min(2000, Math.max(10, Number($('lab-n').value)));
  const simultaneas = Math.min(200, Math.max(1, Number($('lab-p').value)));
  const duplicar = $('lab-dup').checked;
  const botao = $('lab-rodar');
  botao.disabled = true;
  botao.textContent = 'Executando…';
  $('auditoria').innerHTML = '';

  try {
    const [antes, metricasAntes] = await Promise.all([http('carteira', '/auditoria'), http('ordens', '/metricas')]);
    const tickers = ['BTC', 'ETH', 'SOL'];
    const lote = { BTC: 0.001, ETH: 0.02, SOL: 0.2 };
    const contas = estado.contas.map((c) => c.id);

    $('pista').innerHTML = '<i></i>'.repeat(Math.min(n, 600));
    const pontos = $('pista').children;
    let emAndamento = 0, enviadas = 0, duplicadas = 0;
    const inicio = performance.now();
    const mostrar = () => {
      $('lab-voo').textContent = emAndamento;
      $('lab-feitas').textContent = `${enviadas} / ${n}`;
      $('lab-taxa').textContent = nf(0).format(enviadas / ((performance.now() - inicio) / 1000));
    };

    const semaforo = criarSemaforo(simultaneas);
    const enviar = async (i) => {
      await semaforo.adquirir();
      emAndamento++;
      if (pontos[i]) pontos[i].className = 'voo';
      mostrar();
      const t = tickers[i % tickers.length];
      const lado = Math.random() < 0.5 ? 'COMPRA' : 'VENDA';
      const ref = estado.precos[t + 'USDT'];
      const corpo = JSON.stringify({
        contaId: contas[i % contas.length], ticker: t, lado,
        tipo: Math.random() < 0.2 ? 'MERCADO' : 'LIMITE',
        quantidade: +(lote[t] * (1 + Math.floor(Math.random() * 3))).toFixed(8),
        // compradores um pouco acima e vendedores um pouco abaixo da cotacao: os precos se cruzam
        preco: +(ref * (lado === 'COMPRA' ? 1 + Math.random() * 0.004 : 1 - Math.random() * 0.004)).toFixed(2),
      });
      const chave = uuid();
      const umaVez = () => http('ordens', '', { method: 'POST', headers: { 'Idempotency-Key': chave }, body: corpo });
      try {
        const respostas = await Promise.all(duplicar ? [umaVez(), umaVez()] : [umaVez()]);
        if (respostas.length === 2 && respostas[0].id !== respostas[1].id) duplicadas++;
        if (pontos[i]) pontos[i].className = respostas[0].status === 'REJEITADA' ? 'erro' : lado;
      } catch {
        if (pontos[i]) pontos[i].className = 'erro';
      } finally {
        emAndamento--;
        enviadas++;
        semaforo.liberar();
        mostrar();
      }
    };
    await Promise.all(Array.from({ length: n }, (_, i) => enviar(i)));

    $('auditoria').innerHTML = '<p>Liquidando…</p>';
    let metricas;
    for (let k = 0; k < 30; k++) {
      metricas = await http('ordens', '/metricas');
      if (metricas.negociosPendentesLiquidacao === 0) break;
      await dormir(500);
    }
    const depois = await http('carteira', '/auditoria');

    $('lab-dups').textContent = duplicar ? duplicadas : '–';
    $('lab-negocios').textContent = metricas.negocios - metricasAntes.negocios;
    $('lab-locks').textContent = metricas.esperasPorLockDoLivro - metricasAntes.esperasPorLockDoLivro;
    desenharAuditoria(antes, depois);
  } catch (e) {
    $('auditoria').innerHTML = `<p class="veredito erro">${esc(e.message)}</p>`;
  } finally {
    botao.disabled = false;
    botao.textContent = 'Iniciar';
    atualizarTudo();
  }
}

function desenharAuditoria(antes, depois) {
  const linhas = [['USDT', antes.caixaTotal, depois.caixaTotal]];
  for (const t of new Set([...Object.keys(antes.ativos), ...Object.keys(depois.ativos)])) {
    linhas.push([t, antes.ativos[t] ?? 0, depois.ativos[t] ?? 0]);
  }
  const iguais = linhas.every(([, a, d]) => Math.abs(a - d) < 1e-9);
  $('auditoria').innerHTML = `
    <table>
      <thead><tr><th>Total</th><th>Antes</th><th>Depois</th></tr></thead>
      <tbody>${linhas.map(([t, a, d]) => `<tr><td>${t}</td><td>${fmtQtd(a)}</td><td>${fmtQtd(d)}</td></tr>`).join('')}</tbody>
    </table>
    <p class="veredito ${iguais ? 'ok' : 'erro'}">${iguais ? 'Totais conferem.' : 'Totais divergentes.'}</p>`;
}

// ------------------------------------------------------------------ eventos e inicio

document.addEventListener('click', async (ev) => {
  const ativo = ev.target.closest('[data-ticker]');
  if (ativo) {
    estado.ticker = ativo.dataset.ticker;
    $('preco').value = '';
    chavePendente = null;
    desenharAtivos();
    atualizarResumoBoleta();
    atualizarLivro().catch(() => {});
  }
  const cancelar = ev.target.closest('[data-cancelar]');
  if (cancelar) {
    cancelar.disabled = true;
    try {
      await http('ordens', `/${cancelar.dataset.cancelar}?contaId=${estado.contaId}`, { method: 'DELETE' });
      avisar('Ordem cancelada.', 'ok');
    } catch (e) {
      avisar(e.message, 'erro');
    }
    atualizarTudo();
  }
});

$('seletor-conta').addEventListener('change', (ev) => {
  estado.contaId = Number(ev.target.value);
  chavePendente = null;
  avisar('', '');
  atualizarTudo();
});

$('form-ordem').addEventListener('input', () => { chavePendente = null; atualizarResumoBoleta(); });
$('form-ordem').addEventListener('submit', enviarOrdem);
$('form-lab').addEventListener('submit', rodarTesteDeCarga);

(async function iniciar() {
  const [ativos] = await Promise.allSettled([http('ordens', '/ativos'), carregarContas()]);
  estado.ativos = ativos.status === 'fulfilled' ? ativos.value : ['BTC', 'ETH', 'SOL'];
  desenharAtivos();
  ciclo();
})();
