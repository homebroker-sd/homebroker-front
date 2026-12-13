// Servidor de desenvolvimento sem dependencias: serve a pasta public/ e repassa /api/* para os
// servicos (assim o navegador fala com uma origem so e nao precisa de CORS).
// Uso: node server.mjs   (depois abra http://localhost:8080)
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';

const PORTA = Number(process.env.PORTA || 8080);
const ROTAS = [
  // prefixo no front        destino
  ['/api/cotacoes', process.env.COTACOES_URL || 'http://localhost:8081', '/quotes'],
  ['/api/carteira', process.env.CARTEIRA_URL || 'http://localhost:8082', ''],
  ['/api/ordens', process.env.ORDENS_URL || 'http://localhost:8083', '/api/ordens'],
];
const TIPOS = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const PUBLICO = join(import.meta.dirname, 'public');

function repassar(req, res, destino) {
  const url = new URL(destino);
  const proxy = http.request({
    hostname: url.hostname, port: url.port, path: url.pathname + url.search,
    method: req.method, headers: { ...req.headers, host: url.host },
  }, (r) => {
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res); // em streaming: funciona tambem para o SSE das cotacoes
  });
  proxy.on('error', () => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ erro: 'Servico indisponivel' }));
  });
  req.pipe(proxy);
  res.on('close', () => proxy.destroy());
}

http.createServer(async (req, res) => {
  for (const [prefixo, base, caminho] of ROTAS) {
    if (req.url === prefixo || req.url.startsWith(prefixo + '/') || req.url.startsWith(prefixo + '?')) {
      return repassar(req, res, base + caminho + req.url.slice(prefixo.length));
    }
  }
  const arquivo = normalize(join(PUBLICO, req.url.split('?')[0] === '/' ? 'index.html' : req.url.split('?')[0]));
  if (!arquivo.startsWith(PUBLICO)) { res.writeHead(403); return res.end(); }
  try {
    const conteudo = await readFile(arquivo);
    res.writeHead(200, { 'content-type': TIPOS[extname(arquivo)] || 'application/octet-stream' });
    res.end(conteudo);
  } catch {
    res.writeHead(404);
    res.end('Nao encontrado');
  }
}).listen(PORTA, () => console.log(`Homebroker SD em http://localhost:${PORTA}`));
