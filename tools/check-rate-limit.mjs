// ═══════════════════════════════════════════════════════════════════════════════════════
// CHECAGEM DO BLOQUEIO DA API E DO RITMO — npm run build && node tools/check-rate-limit.mjs
//
// O bloqueio do WAF (403, 60 s por api key) NUNCA é provocado contra uma chave real: derruba as lojas
// do parceiro que estão no ar. Aqui um gateway falso local (node:http) responde por roteiro.
//
// O SERVIDOR RODA NESTE PROCESSO; CADA CENÁRIO RODA NUM PROCESSO FILHO, que só tem o cliente. Dois
// motivos: o portão e a fila vivem no estado do processo (um cenário contaminaria o seguinte), e um
// processo sem servidor é o que mostra que a fila segura o processo até as chamadas saírem (com o
// servidor no mesmo processo, o loop ficaria vivo de qualquer jeito).
//
// O filho recebe o nome do cenário e a URL do gateway, roda, e sai com código ≠ 0 se uma asserção
// dele falhar; as asserções sobre o que chegou ao gateway (quantas, quando) ficam aqui.
//
// Fica fora do `files` do package.json: não vai para o npm.
// ═══════════════════════════════════════════════════════════════════════════════════════

import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { readFileSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const DIST = path.join(path.dirname(SELF), "..", "dist");

const API_KEY = "da2-chave-secreta-do-parceiro";
const USER = "api_loja_rate";
const PASS = "senha-secreta-rate";
const SEGREDO_NA_VARIAVEL = "valor-secreto-da-variavel";
const SEGREDO_NA_RESPOSTA = "corpo-secreto-da-resposta";

const WAF_COM_TIPO = { errors: [{ errorType: "WAFForbiddenException", message: "403 Forbidden" }] };
const WAF_SO_MENSAGEM = { errors: [{ message: "403 Forbidden" }] };
const AUTH_403 = { errors: [{ errorType: "UnauthorizedException", message: "Not Authorized to access shopBySlug on type Query" }] };
const AUTH_403_FORBIDDEN = { errors: [{ errorType: "UnauthorizedException", message: "403 Forbidden" }] };
const OK_SHOP = { data: { shopBySlug: { _id: "SHOP" } } };

function b64url(obj) {
  return Buffer.from(JSON.stringify(obj)).toString("base64url");
}
function fakeJwt() {
  const exp = Math.floor(Date.now() / 1000) + 24 * 3600;
  return `${b64url({ alg: "none" })}.${b64url({ exp, "arn:unbox:shopId": "SHOP123", "arn:unbox:shopSlug": "loja" })}.sig`;
}
const OK_SIGNIN = () => ({ data: { signIn: { access_token: fakeJwt(), id_token: "x" } } });

// ─────────────────────────────────────────────────────────────── processo filho (cliente)

if (process.argv[2] === "--cenario") {
  const [, , , nome, url] = process.argv;
  const sdk = await import(path.join(DIST, "index.js"));
  const rate = await import(path.join(DIST, "rate-limit.js"));
  const { UnboxClient, connectUnboxStore, withLeanSelection, isRateLimited, UNBOX_RATE_LIMITED, UNBOX_QUEUE_TIMEOUT, friendlyError } = sdk;
  const client = (extra = {}) => {
    const c = new UnboxClient({ partnerApiKey: API_KEY, partnerGqlUrl: url, ...extra });
    c.setToken("token-da-loja");
    return c;
  };
  const q = () => "query{ shopBySlug{ _id } }";
  const capture = (p) => p.then((v) => ({ ok: v }), (e) => ({ err: e }));
  const out = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
  // Instante de SAÍDA de cada requisição, no relógio monotônico (ver o comentário de RITMO no pai).
  if (process.env.CHECK_SENDS) {
    const sends = [];
    const original = globalThis.fetch;
    globalThis.fetch = (...a) => { sends.push(performance.now()); return original(...a); };
    process.on("exit", () => out({ sends }));
  }

  const C = {
    // Bloqueio do WAF nas quatro formas: vira UNBOX_RATE_LIMITED sem tentar o outro formato.
    async waf() {
      const r = await capture(client().gql(q()));
      assert.ok(r.err, "deveria lançar");
      assert.equal(r.err.code, UNBOX_RATE_LIMITED);
      assert.ok(isRateLimited(r.err));
      assert.match(r.err.message, /403 Forbidden|HTTP 403/);
      assert.match(friendlyError(r.err), /Aguarde um minuto/);
    },
    // Portão: a segunda chamada (outra instância, mesma chave) não vai à rede; outra chave vai.
    async portao() {
      const a = await capture(client().gql(q()));
      assert.equal(a.err?.code, UNBOX_RATE_LIMITED);
      const b = await capture(client().gql(q()));
      assert.equal(b.err?.code, UNBOX_RATE_LIMITED);
      assert.match(b.err.message, /não chama a rede/);
      const s = await capture(new UnboxClient({ partnerApiKey: API_KEY, partnerGqlUrl: url }).signIn(USER, PASS));
      assert.equal(s.err?.code, UNBOX_RATE_LIMITED);
      assert.match(s.err.message, /^signIn: /);
      const outra = new UnboxClient({ partnerApiKey: "da2-outra-chave", partnerGqlUrl: url });
      outra.setToken("t");
      const c = await capture(outra.gql(q()));
      assert.ok(c.ok, `outra chave deveria passar: ${c.err?.message}`);
    },
    // Portão encurtado reabre e a chamada seguinte vai à rede.
    async reabre() {
      rate.__setRateLimitGateMsForTests(300);
      assert.equal((await capture(client().gql(q()))).err?.code, UNBOX_RATE_LIMITED);
      assert.equal((await capture(client().gql(q()))).err?.code, UNBOX_RATE_LIMITED);
      await new Promise((r) => setTimeout(r, 350));
      const r = await capture(client().gql(q()));
      assert.ok(r.ok, `deveria passar depois do portão: ${r.err?.message}`);
    },
    // 403 de autorização do GraphQL: como antes (repete no outro formato, sem portão).
    async auth403() {
      const r = await capture(client().gql(q()));
      assert.equal(r.err?.code, "UnauthorizedException");
      const r2 = await capture(client().gql(q()));
      assert.equal(r2.err?.code, "UnauthorizedException", "o 403 de autorização não fecha o portão");
    },
    // Unauthorized + "403 Forbidden": autorização, não bloqueio.
    async auth403Forbidden() {
      const r = await capture(client().gql(q()));
      assert.equal(r.err?.code, "UnauthorizedException");
    },
    // Api key errada: 403 {"message":"Forbidden"} continua HTTP_403, uma requisição só.
    async apikey() {
      const r = await capture(client().gql(q()));
      assert.equal(r.err?.code, "HTTP_403");
    },
    // Mutação sem formato medido: a medição toma o bloqueio e a mutação não sai.
    async medicaoBloqueada() {
      const r = await capture(client().createCart([{ productId: "p", productVariantId: "v", price: 1, quantity: 1 }]));
      assert.equal(r.err?.code, UNBOX_RATE_LIMITED);
    },
    // Mutação marcada pelo parâmetro, com comentário antes: a regex não casaria. Dispara a medição
    // (prova de que foi tratada como mutação) e, recusada, não repete no outro formato.
    async mutacaoMarcada() {
      const doc = "# comentário antes\nmutation{ createCart(input:{}){ token } }";
      const r = await capture(client().gql(doc, {}, { mutation: true }));
      assert.equal(r.err?.code, "UnauthorizedException");
    },
    // withStoreClient: signIn ok, consulta bloqueada; não renova o token nem repete a consulta.
    async store() {
      const store = connectUnboxStore({ partnerApiKey: API_KEY, user: USER, pass: PASS, partnerGqlUrl: url });
      const r = await capture(store.withStoreClient((c) => c.gql(q())));
      assert.equal(r.err?.code, UNBOX_RATE_LIMITED);
    },
    async storeSignIn() {
      const store = connectUnboxStore({ partnerApiKey: API_KEY, user: USER, pass: PASS, partnerGqlUrl: url });
      const r = await capture(store.withStoreClient((c) => c.gql(q())));
      assert.equal(r.err?.code, UNBOX_RATE_LIMITED);
      assert.match(r.err.message, /^signIn: 403 Forbidden/);
    },
    // withLeanSelection não cai para a enxuta nos três erros que não se repetem.
    async lean() {
      for (const code of [UNBOX_RATE_LIMITED, UNBOX_QUEUE_TIMEOUT, "TIMEOUT"]) {
        let enxuta = 0;
        const erro = code === "TIMEOUT" ? new sdk.UnboxError("TIMEOUT") : new sdk.UnboxError("x", [{ message: "x", extensions: { code } }]);
        const r = await capture(withLeanSelection("teste", async () => { throw erro; }, async () => { enxuta++; return 1; }));
        assert.equal(r.err?.code, code);
        assert.equal(enxuta, 0, `${code} caiu para a seleção enxuta`);
      }
    },
    // Portão fecha com chamadas na fila: elas caem sem ir à rede.
    async filaNoPortao() {
      const c = client({ maxRequestsPerSecond: 2 });
      const rs = await Promise.all(Array.from({ length: 5 }, () => capture(c.gql(q()))));
      for (const r of rs) assert.equal(r.err?.code, UNBOX_RATE_LIMITED);
    },
    // Fila estoura: a 1/s com 1500 ms de teto, só duas das cinco cabem.
    async filaEstoura() {
      const c = client({ maxRequestsPerSecond: 1, maxQueueWaitMs: 1500 });
      const rs = await Promise.all(Array.from({ length: 5 }, () => capture(c.gql(q()))));
      assert.equal(rs.filter((r) => r.ok).length, 2);
      const fora = rs.filter((r) => r.err);
      assert.equal(fora.length, 3);
      for (const r of fora) assert.equal(r.err.code, UNBOX_QUEUE_TIMEOUT);
    },
    // 5/s com 20 concorrentes: o tempo vai para o pai, que confere as janelas no servidor.
    async ritmo() {
      const c = client({ maxRequestsPerSecond: 5 });
      const t0 = performance.now();
      const rs = await Promise.all(Array.from({ length: 20 }, () => capture(c.gql(q()))));
      assert.equal(rs.filter((r) => r.ok).length, 20);
      out({ ms: Math.round(performance.now() - t0) });
    },
    async fracao() {
      const c = client({ maxRequestsPerSecond: 2.5 });
      const rs = await Promise.all(Array.from({ length: 4 }, () => capture(c.gql(q()))));
      assert.equal(rs.filter((r) => r.ok).length, 4);
    },
    // O signIn feito pelo connectUnboxStore entra no espaçamento.
    async signInNoRitmo() {
      const store = connectUnboxStore({ partnerApiKey: API_KEY, user: USER, pass: PASS, partnerGqlUrl: url, maxRequestsPerSecond: 2 });
      const r = await capture(store.withStoreClient((c) => c.gql(q())));
      assert.ok(r.ok, r.err?.message);
    },
    // Sem await de propósito: o processo só fica vivo pelo timer da fila e pelas conexões.
    async saidaSemEspera() {
      const c = client({ maxRequestsPerSecond: 5 });
      let feitas = 0;
      for (let i = 0; i < 6; i++) c.gql(q()).then(() => feitas++, () => {});
      process.on("exit", () => out({ feitas }));
    },
    // Rastreio: medição de formato (duas linhas), signIn, área do cliente e servidor fechado.
    async rastreio() {
      const c = client();
      await c.gql("query($x:String){ shopBySlug{ _id } }", { x: SEGREDO_NA_VARIAVEL });
      const store = connectUnboxStore({ partnerApiKey: API_KEY, user: USER, pass: PASS, partnerGqlUrl: url, authScheme: "raw" });
      const cc = await store.getCustomerClient(fakeJwt());
      await cc.gql("query{ currentCustomerAccount{ _id } }");
      const fechado = new UnboxClient({ partnerApiKey: API_KEY, partnerGqlUrl: "http://127.0.0.1:9/graphql", authScheme: "raw" });
      fechado.setToken("t");
      const r = await capture(fechado.gql(q()));
      assert.ok(r.err);
    },
  };
  await C[nome]();
} else {
  await main();
}

// ─────────────────────────────────────────────────────────────── processo pai (gateway falso)

async function main() {
  const log = []; // { cenario, t, kind, op, headers, body }
  let roteiro = () => ({ body: OK_SHOP });
  let cenarioAtual = "";

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      const t = performance.now();
      const body = JSON.parse(raw);
      const kind = /signIn\(/.test(body.query) ? "signIn" : /^\s*(#[^\n]*\n\s*)*mutation/.test(body.query) ? "mutation" : "query";
      const n = log.filter((l) => l.cenario === cenarioAtual).length;
      log.push({ cenario: cenarioAtual, t, kind, headers: req.headers, body });
      const r = await roteiro({ n, kind, body, headers: req.headers });
      const payload = r.raw !== undefined ? r.raw : JSON.stringify(r.body);
      res.writeHead(r.status ?? 200, { "content-type": r.raw !== undefined ? "text/html" : "application/json" });
      res.end(payload);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/graphql`;

  const results = [];
  async function cenario(nome, rota, verifica, env = {}) {
    cenarioAtual = nome;
    roteiro = rota;
    const filho = spawn(process.execPath, [SELF, "--cenario", rota.cenario ?? nome, url], { env: { ...process.env, ...env }, timeout: 30_000 });
    let stdout = "";
    let stderr = "";
    filho.stdout.on("data", (d) => (stdout += d));
    filho.stderr.on("data", (d) => (stderr += d));
    const code = await new Promise((r) => filho.on("close", r));
    try {
      assert.equal(code, 0, `o filho falhou:\n${stderr}`);
      const reqs = log.filter((l) => l.cenario === nome);
      const saida = stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
      await verifica?.(reqs, saida);
      results.push(["ok", nome]);
    } catch (e) {
      results.push(["FALHOU", nome, e]);
    }
  }
  const de = (cenarioFilho, fn) => Object.assign(fn, { cenario: cenarioFilho });
  const conta = (n) => (reqs) => assert.equal(reqs.length, n, `chegaram ${reqs.length} requisições, esperado ${n}`);

  // ── bloqueio e reconhecimento
  await cenario("403 do WAF com errorType vira UNBOX_RATE_LIMITED, uma requisição só", de("waf", () => ({ status: 403, body: WAF_COM_TIPO })), conta(1));
  await cenario("403 do WAF só com '403 Forbidden' vira UNBOX_RATE_LIMITED, sem medir formato", de("waf", () => ({ status: 403, body: WAF_SO_MENSAGEM })), conta(1));
  await cenario("403 com corpo vazio vira UNBOX_RATE_LIMITED", de("waf", () => ({ status: 403, raw: "" })), conta(1));
  await cenario("403 com HTML vira UNBOX_RATE_LIMITED", de("waf", () => ({ status: 403, raw: "<html><body>403 Forbidden</body></html>" })), conta(1));
  await cenario("403 de autorização do GraphQL continua como antes (mede o formato)", de("auth403", () => ({ status: 403, body: AUTH_403 })), conta(4));
  await cenario("Unauthorized com '403 Forbidden' é autorização, não bloqueio", de("auth403Forbidden", () => ({ status: 403, body: AUTH_403_FORBIDDEN })), conta(2));
  await cenario("api key errada (403 {\"message\":\"Forbidden\"}) continua HTTP_403, sem repetir", de("apikey", () => ({ status: 403, body: { message: "Forbidden" } })), conta(1));

  // ── nada bloqueado repete
  await cenario("medição antes da mutação toma o bloqueio: a mutação não sai", de("medicaoBloqueada", () => ({ status: 403, body: WAF_COM_TIPO })), (reqs) => {
    assert.equal(reqs.length, 1);
    assert.equal(reqs[0].kind, "query");
  });
  await cenario("mutação marcada com comentário antes não repete", de("mutacaoMarcada", ({ kind }) => (
    kind === "query" ? { body: { errors: [{ message: "boom" }] } } : { status: 401, body: AUTH_403 }
  )), (reqs) => {
    assert.deepEqual(reqs.map((r) => r.kind), ["query", "mutation"], "sem a medição antes, a mutação não foi reconhecida");
  });
  await cenario("withStoreClient: bloqueio não renova o token nem repete", de("store", ({ kind }) => (
    kind === "signIn" ? { body: OK_SIGNIN() } : { status: 403, body: WAF_COM_TIPO }
  )), (reqs) => assert.deepEqual(reqs.map((r) => r.kind), ["signIn", "query"]));
  await cenario("signIn bloqueado lança UNBOX_RATE_LIMITED com prefixo, uma vez", de("storeSignIn", () => ({ status: 403, body: WAF_COM_TIPO })), conta(1));
  await cenario("withLeanSelection relança bloqueio, fila e timeout", de("lean", () => ({ body: OK_SHOP })), conta(0));

  // ── portão
  await cenario("portão barra a mesma chave sem ir à rede (signIn incluído); outra chave passa", de("portao", ({ headers }) => (
    headers["x-api-key"] === API_KEY ? { status: 403, body: WAF_COM_TIPO } : { body: OK_SHOP }
  )), (reqs) => {
    assert.equal(reqs.filter((r) => r.headers["x-api-key"] === API_KEY).length, 1);
    assert.equal(reqs.length, 2);
  });
  await cenario("portão reabre depois do prazo", de("reabre", ({ n }) => (n === 0 ? { status: 403, body: WAF_COM_TIPO } : { body: OK_SHOP })), conta(2));
  await cenario("portão derruba quem está na fila", de("filaNoPortao", () => ({ status: 403, body: WAF_COM_TIPO })), conta(1));

  // ── fila
  await cenario("fila estoura em UNBOX_QUEUE_TIMEOUT sem enviar", de("filaEstoura", () => ({ body: OK_SHOP })), conta(2));
  // RITMO: medido no instante de SAÍDA, que é o que o SDK controla, e no relógio MONOTÔNICO
  // (`performance.now()` no fetch do filho). Não no `t` do rastreio: ele é epoch, como o contrato
  // pede, e o relógio de parede salta (medido no WSL2: +1,9 s e depois −2,3 s em 4 s), o que punha
  // 10 saídas "num segundo". Nem só na chegada ao gateway: ela soma a latência de cada conexão
  // (medido: a primeira chega ~15 ms depois de sair, as outras ~2 ms); ali a checagem tolera 30 ms.
  const SENDS = { CHECK_SENDS: "1" };
  const saidasDe = (saida) => saida.find((o) => o.sends)?.sends ?? [];
  const maxNaJanela = (ts, janela) => {
    let max = 0;
    for (let i = 0; i < ts.length; i++) {
      let j = i;
      while (j < ts.length && ts[j] - ts[i] < janela) j++;
      max = Math.max(max, j - i);
    }
    return max;
  };
  await cenario("5/s com 20 concorrentes: de 3,5 a 5 s e nunca mais de 5 numa janela de 1 s", de("ritmo", () => ({ body: OK_SHOP })), (reqs, saida) => {
    assert.equal(reqs.length, 20);
    const saidas = saidasDe(saida);
    assert.equal(saidas.length, 20);
    assert.ok(maxNaJanela(saidas, 1000) <= 5, `${maxNaJanela(saidas, 1000)} saídas numa janela de 1 s`);
    const chegadas = reqs.map((r) => r.t).sort((a, b) => a - b);
    assert.ok(maxNaJanela(chegadas, 970) <= 5, `${maxNaJanela(chegadas, 970)} chegadas numa janela de 970 ms`);
    const ms = saida.find((o) => o.ms !== undefined)?.ms;
    assert.ok(ms >= 3500 && ms <= 5000, `levou ${ms} ms`);
  }, SENDS);
  await cenario("N fracionário (2.5/s) espaça ~402 ms", de("fracao", () => ({ body: OK_SHOP })), (_reqs, saida) => {
    const ts = saidasDe(saida);
    assert.equal(ts.length, 4);
    for (let i = 1; i < ts.length; i++) assert.ok(ts[i] - ts[i - 1] >= 400, `intervalo de ${Math.round(ts[i] - ts[i - 1])} ms`);
  }, SENDS);
  await cenario("signIn do connectUnboxStore entra no espaçamento", de("signInNoRitmo", ({ kind }) => ({ body: kind === "signIn" ? OK_SIGNIN() : OK_SHOP })), (reqs, saida) => {
    assert.deepEqual(reqs.map((r) => r.kind), ["signIn", "query"]);
    const [a, b] = saidasDe(saida);
    assert.ok(b - a >= 500, `só ${Math.round(b - a)} ms entre a saída do signIn e a da consulta`);
  }, SENDS);
  await cenario("processo sem servidor espera a fila e termina com todas as chamadas", de("saidaSemEspera", () => ({ body: OK_SHOP })), (reqs, saida) => {
    assert.equal(reqs.length, 6);
    assert.equal(saida[0]?.feitas, 6);
  });

  // ── rastreio
  const dir = mkdtempSync(path.join(tmpdir(), "unbox-trace-"));
  const arquivo = path.join(dir, "calls.jsonl");
  await cenario("rastreio: uma linha por saída, sem segredo", de("rastreio", ({ n, kind, headers }) => {
    if (kind === "signIn") return { body: OK_SIGNIN() };
    // A primeira consulta (formato puro) é recusada por autorização: a medição repete em Bearer.
    if (n === 0) return { status: 401, body: AUTH_403 };
    return { body: { data: { shopBySlug: { _id: SEGREDO_NA_RESPOSTA }, currentCustomerAccount: { _id: SEGREDO_NA_RESPOSTA } } } };
  }), (reqs) => {
    const linhas = readFileSync(arquivo, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    // 2 da medição + signIn + área do cliente + servidor fechado
    assert.equal(linhas.length, 5, JSON.stringify(linhas));
    assert.equal(reqs.length, 4);
    assert.deepEqual(linhas.map((l) => [l.op, l.kind, l.status]), [
      ["shopBySlug", "query", 401], ["shopBySlug", "query", 200], ["signIn", "signIn", 200],
      ["currentCustomerAccount", "query", 200], ["shopBySlug", "query", 0],
    ]);
    assert.equal(linhas[0].code, "UnauthorizedException");
    assert.equal(linhas[1].code, null);
    for (const l of linhas) {
      assert.deepEqual(Object.keys(l).sort(), ["code", "kind", "ms", "op", "pid", "status", "t"]);
      assert.equal(typeof l.t, "number");
      assert.equal(typeof l.ms, "number");
    }
    const texto = readFileSync(arquivo, "utf8");
    for (const s of [API_KEY, USER, PASS, SEGREDO_NA_VARIAVEL, SEGREDO_NA_RESPOSTA, "token-da-loja", "eyJ"]) {
      assert.ok(!texto.includes(s), `segredo no rastreio: ${s}`);
    }
  }, { UNBOX_TRACE_CALLS: arquivo });
  rmSync(dir, { recursive: true, force: true });

  server.close();

  // ── o índice continua sem builtin do Node (ele entra no bundle do navegador)
  {
    const nome = "dist alcançado pelo index.js não importa builtin do Node nem usa require";
    try {
      const vistos = new Set();
      const fila = ["index.js"];
      while (fila.length) {
        const f = fila.pop();
        if (vistos.has(f)) continue;
        vistos.add(f);
        const src = readFileSync(path.join(DIST, f), "utf8");
        assert.ok(!/^\s*(import|export)\b[^;]*?from\s*["']node:/m.test(src), `${f} importa builtin do Node`);
        assert.ok(!/^\s*import\s*["']node:/m.test(src), `${f} importa builtin do Node`);
        assert.ok(!/\brequire\s*\(/.test(src), `${f} usa require`);
        for (const m of src.matchAll(/(?:from|import)\s*["'](\.\/[^"']+)["']/g)) {
          const alvo = path.posix.normalize(m[1]);
          if (alvo !== "webhooks.js") fila.push(alvo);
        }
      }
      assert.ok(vistos.has("rate-limit.js"), "o rate-limit.js deveria ser alcançado pelo índice");
      results.push(["ok", nome]);
    } catch (e) {
      results.push(["FALHOU", nome, e]);
    }
  }

  let falhas = 0;
  for (const [s, n, e] of results) {
    console.log(`  ${s.padEnd(6)} ${n}`);
    if (e) {
      falhas++;
      console.log(`         ${String(e.stack ?? e).split("\n").slice(0, 6).join("\n         ")}`);
    }
  }
  console.log(`\n${results.length - falhas}/${results.length} checagens passaram`);
  process.exit(falhas ? 1 : 0);
}
