// Homebroker SD — front sem framework.
// Pontos de concorrencia no cliente:
//  1. Cotacoes chegam por Server-Sent Events (push); se o stream cair, volta para polling.
//  2. Os paineis sao atualizados em paralelo com Promise.allSettled: um servico fora do ar
//     nao trava os outros paineis.
//  3. "Ultima resposta vence": cada atualizacao leva um numero de geracao; se o usuario troca de
//     conta/ativo no meio, respostas atrasadas da selecao antiga sao descartadas.
//  4. Idempotency-Key: a boleta gera uma chave por ordem e a reutiliza se precisar reenviar,
//     entao clique duplo ou retry apos timeout nunca cria duas ordens.
//  5. Laboratorio: pool de N requisicoes simultaneas limitado por um semaforo, com auditoria
//     de conservacao antes/depois.

const API = { cotacoes: '/api/cotacoes', carteira: '/api/carteira', ordens: '/api/ordens' };
const $ = (id) => document.getElementById(id);

const estado = {
  contaId: Number(localStorage.getItem('contaId')) || 1,
  ticker: localStorage.getItem('ticker') || 'BTC',
  contas: [],
  ativos: [],
  precos: {},          // BTCUSDT -> preco
  precosAnteriores: {},
  carteira: null,
  livro: null,
};
const geracao = { livro: 0, carteira: 0, ordens: 0 };

// ------------------------------------------------------------------ utilitarios

const nf = (dec) => new Intl.NumberFormat('pt-BR', { minimumFractionDigits: dec, maximumFractionDigits: dec });
const fmtUsd = (v) => (v == null ? '–' : nf(2).format(v) + ' USDT');
const fmtPreco = (v) => (v == null ? '–' : nf(v < 1 ? 5 : 2).format(v));
const fmtQtd = (v) => (v == null ? '–' : new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 8 }).format(v));
const uuid = () => (crypto.randomUUID ? crypto.randomUUID()
  : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0; return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  }));
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function marcarServico(nome, ok) {
  const li = document.querySelector(`#servicos [data-s="${nome}"]`);
  if (li) { li.classList.toggle('ok', ok); li.classList.toggle('falha', !ok); }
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
  } catch (e) {
    marcarServico(servico, false);
    throw new ErroHttp(0, 'Sem conexão com o serviço de ' + servico);
  }
  marcarServico(servico, resp.status < 500);
  const texto = await resp.text();
  const corpo = texto ? JSON.parse(texto) : null;
  if (!resp.ok) throw new ErroHttp(resp.status, corpo?.mensagem || corpo?.erro || `Erro ${resp.status}`);
  return corpo;
}

// ------------------------------------------------------------------ cotacoes (SSE com plano B)

function aplicarCotacoes(lista) {
  estado.precosAnteriores = estado.precos;
  const novos = {};
  let velha = false;
  for (const c of lista) { novos[c.symbol] = Number(c.price); velha ||= c.desatualizada; }
  estado.precos = novos;
  marcarServico('cotacoes', true);
  desenharFaixa(lista, velha);
  desenharAtivos();
  atualizarResumoBoleta();
}

let pollingCotacoes = null;
function conectarCotacoes() {
  const fonte = new EventSource(API.cotacoes + '/stream');
  fonte.addEventListener('cotacoes', (ev) => aplicarCotacoes(JSON.parse(ev.data)));
  fonte.onopen = () => { clearInterval(pollingCotacoes); pollingCotacoes = null; };
  fonte.onerror = () => {
    // Stream caiu: fecha, faz polling a cada 3s e tenta o stream de novo em 15s.
    fonte.close();
    marcarServico('cotacoes', false);
    if (!pollingCotacoes) {
      pollingCotacoes = setInterval(() => http('cotacoes', '').then(aplicarCotacoes).catch(() => {}), 3000);
    }
    setTimeout(conectarCotacoes, 15000);
  };
}

function desenharFaixa(lista, velha) {
  $('faixa').innerHTML = lista
    .filter((c) => c.symbol !== 'USDTBRL')
    .map((c) => {
      const ant = estado.precosAnteriores[c.symbol];
      const classe = velha ? 'velha' : ant == null || ant === Number(c.price) ? '' : Number(c.price) > ant ? 'sobe' : 'desce';
      return `<span><b>${esc(c.symbol.replace('USDT', ''))}</b><span class="${classe}">${fmtPreco(Number(c.price))}</span></span>`;
    }).join('') + (velha ? '<span class="velha">Cotações desatualizadas: Binance sem resposta</span>' : '');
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
  estado.livro = livro;
  desenharLivro(livro);
  desenharNegocios(negocios);
}

let niveisAnteriores = new Set();
function desenharLivro(livro) {
  $('livro-ticker').textContent = livro.ticker;
  $('livro-ref').textContent = livro.precoReferencia ? `Binance: ${fmtPreco(livro.precoReferencia)} USDT` : '';
  const maior = Math.max(1e-12, ...[...livro.compras, ...livro.vendas].map((n) => n.quantidade));
  const atuais = new Set();
  const linhas = (niveis, lado) => niveis.length === 0
    ? `<li class="vazio">${lado === 'vendas' ? 'Ninguém vendendo' : 'Ninguém comprando'}</li>`
    : niveis.map((n) => {
      const chave = `${lado}:${n.preco}:${n.quantidade}`;
      atuais.add(chave);
      const novo = niveisAnteriores.size && !niveisAnteriores.has(chave) ? ' class="novo"' : '';
      return `<li${novo} style="--prof:${(n.quantidade / maior) * 100}%">
        <span>${fmtPreco(n.preco)}</span><span>${fmtQtd(n.quantidade)}</span><span>${n.ordens}</span></li>`;
    }).join('');
  $('livro-vendas').innerHTML = linhas(livro.vendas, 'vendas');
  $('livro-compras').innerHTML = linhas(livro.compras, 'compras');
  niveisAnteriores = atuais;

  const c = livro.compras[0]?.preco, v = livro.vendas[0]?.preco;
  $('spread').innerHTML = c != null && v != null
    ? `<strong>${fmtPreco((c + v) / 2)}</strong>diferença entre melhor venda e melhor compra: ${fmtPreco(v - c)}`
    : 'Ainda não há compradores e vendedores ao mesmo tempo neste ativo.';
}

function desenharNegocios(lista) {
  $('negocios').innerHTML = lista.length === 0
    ? '<li><span>Nenhum negócio ainda.</span></li>'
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
  const carteira = await http('carteira', `/contas/${estado.contaId}`);
  if (g !== geracao.carteira) return;
  estado.carteira = carteira;
  const brl = estado.precos.USDTBRL;
  $('patrimonio').textContent = fmtUsd(carteira.patrimonioTotal);
  $('patrimonio').title = brl ? `≈ R$ ${nf(2).format(carteira.patrimonioTotal * brl)}` : '';
  $('saldo').textContent = fmtUsd(carteira.saldo);
  $('reservado').textContent = fmtUsd(carteira.saldoReservado);
  $('posicoes').innerHTML = carteira.ativos.length === 0
    ? '<tr class="vazio"><td colspan="7">Nenhum ativo ainda. Compre de alguém que esteja vendendo.</td></tr>'
    : carteira.ativos.map((a) => `<tr>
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
    ? '<tr class="vazio"><td colspan="5">Você ainda não enviou ordens.</td></tr>'
    : lista.map((o) => `<tr title="${esc(o.mensagem)}">
        <td><span class="${o.lado === 'COMPRA' ? 'pos' : 'neg'}">${o.lado === 'COMPRA' ? 'Compra' : 'Venda'}</span> <b>${esc(o.ticker)}</b></td>
        <td>${fmtPreco(o.precoLimite)}</td>
        <td>${fmtQtd(o.quantidadeExecutada)} / ${fmtQtd(o.quantidade)}</td>
        <td><span class="selo ${o.status}">${nomeStatus[o.status]}</span></td>
        <td>${o.status === 'ABERTA' || o.status === 'PARCIAL' ? `<button class="cancelar" data-cancelar="${o.id}">Cancelar</button>` : ''}</td>
      </tr>`).join('');
}

// ------------------------------------------------------------------ boleta

let chavePendente = null; // reaproveitada se o envio falhar por rede: o reenvio nao duplica a ordem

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
  $('preco').placeholder = ref ? fmtPreco(ref).replace(/\./g, '').replace(',', '.') : '';
  const botao = $('enviar');
  botao.className = 'enviar ' + (b.lado === 'COMPRA' ? 'compra' : 'venda');
  if (!botao.disabled) botao.textContent = `${b.lado === 'COMPRA' ? 'Comprar' : 'Vender'} ${estado.ticker}`;
  $('dica-tipo').textContent = b.lado === 'COMPRA'
    ? (b.tipo === 'MERCADO'
      ? 'Compra o que houver à venda agora, até 10% acima da cotação. O que não tiver vendedor é cancelado.'
      : 'A compra só executa se outro usuário estiver vendendo. Sem vendedor, a ordem fica no livro esperando.')
    : (b.tipo === 'MERCADO'
      ? 'Vende para quem estiver comprando agora, até 10% abaixo da cotação. O resto é cancelado.'
      : 'Seus ativos ficam reservados até alguém comprar ou você cancelar.');
  const c = estado.carteira;
  if (c) {
    if (b.lado === 'COMPRA') {
      $('disp-rotulo').textContent = 'Saldo disponível';
      $('disponivel').textContent = fmtUsd(c.saldo);
    } else {
      const pos = c.ativos.find((a) => a.ticker === estado.ticker);
      $('disp-rotulo').textContent = `${estado.ticker} disponível`;
      $('disponivel').textContent = fmtQtd(pos ? pos.quantidade : 0);
    }
  }
}

function avisar(texto, tipo) {
  const p = $('retorno');
  p.textContent = texto;
  p.className = 'retorno ' + tipo;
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
    if (e.status === 0 || e.status >= 500) {
      avisar(`${e.message}. Clique de novo para reenviar: a mesma ordem não será criada duas vezes.`, 'erro');
    } else {
      chavePendente = null;
      avisar(e.message, 'erro');
    }
  } finally {
    botao.disabled = false;
    atualizarResumoBoleta();
    atualizarTudo();
  }
}

// ------------------------------------------------------------------ ciclo de atualizacao

async function atualizarTudo() {
  // Em paralelo; cada painel falha sozinho.
  await Promise.allSettled([atualizarLivro(), atualizarCarteira(), atualizarOrdens()]);
}

async function ciclo() {
  for (;;) {
    if (!document.hidden) await atualizarTudo(); // aba escondida: nao gasta requisicoes
    await dormir(1500);
  }
}

async function carregarContas() {
  estado.contas = await http('carteira', '/contas');
  if (!estado.contas.some((c) => c.id === estado.contaId)) estado.contaId = estado.contas[0]?.id;
  $('seletor-conta').innerHTML = estado.contas
    .map((c) => `<option value="${c.id}" ${c.id === estado.contaId ? 'selected' : ''}>#${c.id} · ${esc(c.titular)}</option>`).join('');
}

// ------------------------------------------------------------------ laboratorio de concorrencia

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

async function rodarLaboratorio(ev) {
  ev.preventDefault();
  const n = Math.min(2000, Math.max(10, Number($('lab-n').value)));
  const paralelo = Math.min(200, Math.max(1, Number($('lab-p').value)));
  const duplicar = $('lab-dup').checked;
  const botao = $('lab-rodar');
  botao.disabled = true;
  botao.textContent = 'Rodando…';
  $('auditoria').innerHTML = '<p>Tirando a foto dos totais antes do teste…</p>';

  try {
    const [antes, metricasAntes] = await Promise.all([http('carteira', '/auditoria'), http('ordens', '/metricas')]);
    const tickers = ['BTC', 'ETH', 'SOL'].filter((t) => estado.precos[t + 'USDT']);
    const lote = { BTC: 0.001, ETH: 0.02, SOL: 0.2 };
    const contas = estado.contas.map((c) => c.id);

    const pista = $('pista');
    const visiveis = Math.min(n, 600);
    pista.innerHTML = '<i></i>'.repeat(visiveis);
    const pontos = pista.children;

    let emVoo = 0, feitas = 0, duplicadas = 0;
    const inicio = performance.now();
    let pintando = false;
    const pintar = () => {
      if (pintando) return;
      pintando = true;
      requestAnimationFrame(() => {
        pintando = false;
        $('lab-voo').textContent = emVoo;
        $('lab-feitas').textContent = `${feitas} / ${n}`;
        $('lab-taxa').textContent = nf(0).format(feitas / ((performance.now() - inicio) / 1000));
      });
    };

    const semaforo = criarSemaforo(paralelo);
    const enviar = async (i) => {
      await semaforo.adquirir();
      emVoo++;
      if (i < visiveis) pontos[i].className = 'voo';
      pintar();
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
      const uma = () => http('ordens', '', { method: 'POST', headers: { 'Idempotency-Key': chave }, body: corpo });
      try {
        const respostas = await Promise.all(duplicar ? [uma(), uma()] : [uma()]);
        if (respostas.length === 2 && respostas[0].id !== respostas[1].id) duplicadas++;
        if (i < visiveis) pontos[i].className = respostas[0].status === 'REJEITADA' ? 'erro' : lado;
      } catch {
        if (i < visiveis) pontos[i].className = 'erro';
      } finally {
        emVoo--;
        feitas++;
        semaforo.liberar();
        pintar();
      }
    };
    await Promise.all(Array.from({ length: n }, (_, i) => enviar(i)));

    $('auditoria').innerHTML = '<p>Esperando a carteira liquidar os negócios…</p>';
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
    desenharAuditoria(antes, depois, metricas.negociosPendentesLiquidacao);
  } catch (e) {
    $('auditoria').innerHTML = `<p class="veredito erro">${esc(e.message)}</p>`;
  } finally {
    botao.disabled = false;
    botao.textContent = 'Rodar teste';
    atualizarTudo();
  }
}

function desenharAuditoria(antes, depois, pendentes) {
  const linhas = [['USDT', antes.caixaTotal, depois.caixaTotal]];
  const ativos = new Set([...Object.keys(antes.ativos), ...Object.keys(depois.ativos)]);
  for (const t of ativos) linhas.push([t, antes.ativos[t] ?? 0, depois.ativos[t] ?? 0]);
  const iguais = linhas.every(([, a, d]) => Math.abs(a - d) < 1e-9) && antes.contas === depois.contas;
  $('auditoria').innerHTML = `
    <table>
      <thead><tr><th>Total no sistema</th><th>Antes</th><th>Depois</th></tr></thead>
      <tbody>${linhas.map(([t, a, d]) => `<tr><td>${t}</td><td>${fmtQtd(a)}</td><td>${fmtQtd(d)}</td></tr>`).join('')}</tbody>
    </table>
    <p class="veredito ${iguais ? 'ok' : 'erro'}">${iguais
    ? 'Nada foi criado nem destruído: só mudou de dono.'
    : pendentes ? `Ainda há ${pendentes} negócio(s) liquidando. Rode a auditoria de novo em instantes.`
      : 'Os totais mudaram. Verifique os logs da carteira.'}</p>`;
}

// ------------------------------------------------------------------ eventos e inicio

document.addEventListener('click', async (ev) => {
  const ativo = ev.target.closest('[data-ticker]');
  if (ativo) {
    estado.ticker = ativo.dataset.ticker;
    localStorage.setItem('ticker', estado.ticker);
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
      avisar('Ordem cancelada e reserva devolvida.', 'ok');
    } catch (e) {
      avisar(e.message, 'erro');
    }
    atualizarTudo();
  }
});

$('seletor-conta').addEventListener('change', (ev) => {
  estado.contaId = Number(ev.target.value);
  localStorage.setItem('contaId', estado.contaId);
  chavePendente = null;
  avisar('', '');
  atualizarTudo();
});

$('form-ordem').addEventListener('input', () => { chavePendente = null; atualizarResumoBoleta(); });
$('form-ordem').addEventListener('submit', enviarOrdem);
$('form-lab').addEventListener('submit', rodarLaboratorio);

(async function iniciar() {
  conectarCotacoes();
  const [ativos] = await Promise.allSettled([http('ordens', '/ativos'), carregarContas()]);
  estado.ativos = ativos.status === 'fulfilled' ? ativos.value : ['BTC', 'ETH', 'SOL'];
  if (!estado.ativos.includes(estado.ticker)) estado.ticker = estado.ativos[0];
  desenharAtivos();
  atualizarResumoBoleta();
  ciclo();
})();
