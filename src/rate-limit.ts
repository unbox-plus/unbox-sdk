// Ritmo das chamadas à API de parceiros: o bloqueio do WAF, o teto por processo e o rastreio.
//
// O LIMITE É DA CHAVE, NÃO DA LOJA. A regra `RateLimitPerApiKey` do WAF na frente do gateway conta
// as requisições por `x-api-key` (600 em 60 s, janela móvel) e, estourada, bloqueia a chave por ~1 min
// com um 403. A chave é do PARCEIRO: um `next build` que estoura derruba também as lojas dele que
// estão no ar. Por isso o bloqueio NUNCA é repetido nem esperado aqui, e a primeira resposta de
// bloqueio fecha um portão que barra, sem ir à rede, toda chamada da mesma chave pelos 60 s seguintes
// (as bloqueadas também podem contar e esticar o bloqueio).
//
// ESTADO DO PROCESSO, e não da instância: a loja cria um UnboxClient novo por request. Fica em
// `globalThis` sob um Symbol global para que duas cópias do SDK no mesmo processo (versões diferentes
// na árvore, camadas do bundle do Next) dividam o mesmo portão e o mesmo teto em vez de cada uma ter
// o seu. Indexado pela api key, só em memória: ela nunca vai para o rastreio.
//
// Sem dependência de outro módulo do pacote: `order.ts` também lê os códigos daqui, e `client.ts`
// importa `order.ts`.

/** Código do `UnboxError` lançado quando a API de parceiros bloqueou a api key por excesso de
 *  chamadas, ou quando o portão do SDK ainda está fechado por esse bloqueio. Não tente de novo. */
export const UNBOX_RATE_LIMITED = "UNBOX_RATE_LIMITED";

/** Código do `UnboxError` lançado quando a chamada esperaria na fila do `maxRequestsPerSecond` mais
 *  que `maxQueueWaitMs`. Nada foi enviado. */
export const UNBOX_QUEUE_TIMEOUT = "UNBOX_QUEUE_TIMEOUT";

/** `true` se o erro é o bloqueio da API (ver `UNBOX_RATE_LIMITED`). Decide pelo `code`, e não por
 *  `instanceof`, para reconhecer também o erro de outra cópia do SDK. */
export function isRateLimited(e: unknown): boolean {
  return (e as any)?.code === UNBOX_RATE_LIMITED;
}

/** Erros que já dizem "não repita": o bloqueio, a fila estourada e o prazo vencido. Quem degrada ou
 *  mede com uma segunda chamada (seleção enxuta, medição do formato) relança estes. */
export function isNoRetryError(e: unknown): boolean {
  const code = (e as any)?.code;
  return code === UNBOX_RATE_LIMITED || code === UNBOX_QUEUE_TIMEOUT || code === "TIMEOUT";
}

export const DEFAULT_MAX_QUEUE_WAIT_MS = 20_000;
const DEFAULT_GATE_MS = 60_000;

type Waiter = {
  intervalMs: number;
  deadline: number;
  resolve: () => void;
  reject: (e: Error) => void;
  fail: (code: string) => Error;
};
type Lane = { gateUntil: number; lastSend: number; queue: Waiter[]; timer: ReturnType<typeof setTimeout> | null };
type Shared = { lanes: Map<string, Lane>; gateMs: number; fs?: { appendFileSync(p: string, s: string): void } | null };

const KEY = Symbol.for("@unbox-plus/sdk:rate");

/** Relógio MONOTÔNICO: o de parede salta (medido no WSL2: −2,3 s), e um salto para trás esticaria o
 *  portão ou encolheria o espaçamento. */
const now = () => performance.now();

function shared(): Shared {
  const g = globalThis as any;
  return (g[KEY] ??= { lanes: new Map(), gateMs: DEFAULT_GATE_MS });
}

function lane(apiKey: string): Lane {
  const s = shared();
  let l = s.lanes.get(apiKey);
  if (!l) {
    l = { gateUntil: 0, lastSend: -Infinity, queue: [], timer: null };
    s.lanes.set(apiKey, l);
  }
  return l;
}

/** SÓ PARA TESTE (não sai no índice do pacote): encurta o portão. */
export function __setRateLimitGateMsForTests(ms: number): void {
  shared().gateMs = ms;
}

/** Milissegundos que o portão desta chave ainda fica fechado; 0 se aberto. */
export function gateRemainingMs(apiKey: string): number {
  const l = shared().lanes.get(apiKey);
  return l ? Math.max(0, l.gateUntil - now()) : 0;
}

/** Fecha o portão da chave e derruba quem estava na fila dela: nada dali pode sair durante o bloqueio. */
export function closeGate(apiKey: string): void {
  const l = lane(apiKey);
  l.gateUntil = now() + shared().gateMs;
  if (l.timer) clearTimeout(l.timer);
  l.timer = null;
  const fila = l.queue.splice(0);
  for (const w of fila) w.reject(w.fail(UNBOX_RATE_LIMITED));
}

/** Intervalo mínimo entre duas saídas para `n` chamadas por segundo, com 2 ms de folga para o atraso
 *  dos timers não pôr n+1 numa janela de 1 s. `null` (sem fila) quando `n` não é um número > 0. */
export function intervalFor(n: number | undefined): number | null {
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return null;
  return Math.ceil(1000 / n) + 2;
}

export function queueWaitFor(ms: number | undefined): number {
  return typeof ms === "number" && Number.isFinite(ms) && ms >= 0 ? ms : DEFAULT_MAX_QUEUE_WAIT_MS;
}


/**
 * Espera a vez de sair. FIFO por chave; cada item sai `intervalMs` depois da saída REAL anterior (o
 * instante em que ela foi liberada, não o agendado). Timer só enquanto há fila, e ele segura o processo:
 * um script que termina com chamadas na fila espera por elas, no máximo `maxWaitMs`.
 * Rejeita com `fail(UNBOX_QUEUE_TIMEOUT)` na entrada, se a espera prevista já passa do teto, ou quando
 * o teto vence na fila; com `fail(UNBOX_RATE_LIMITED)` se o portão fechar enquanto espera.
 */
export function acquire(apiKey: string, intervalMs: number, maxWaitMs: number, fail: (code: string) => Error): Promise<void> {
  const l = lane(apiKey);
  const t = now();
  let start: number;
  if (!l.queue.length) start = Math.max(t, l.lastSend + intervalMs);
  else {
    start = Math.max(t, l.lastSend + l.queue[0].intervalMs);
    for (let i = 1; i < l.queue.length; i++) start += l.queue[i].intervalMs;
    start += intervalMs;
  }
  if (start - t > maxWaitMs) return Promise.reject(fail(UNBOX_QUEUE_TIMEOUT));
  if (!l.queue.length && start <= t) {
    l.lastSend = t;
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    l.queue.push({ intervalMs, deadline: t + maxWaitMs, resolve, reject, fail });
    if (!l.timer) pump(l);
  });
}

/** Marca o instante REAL da saída (logo antes do fetch). Entre a liberação na fila e o fetch pode
 *  haver atraso do loop de eventos; o próximo item conta o intervalo a partir daqui, e o `pump`
 *  sempre relê `lastSend` antes de liberar. */
export function markSent(apiKey: string): void {
  const l = lane(apiKey);
  l.lastSend = Math.max(l.lastSend, now());
}

function pump(l: Lane): void {
  l.timer = null;
  while (l.queue.length) {
    const t = now();
    const w = l.queue[0];
    if (t > w.deadline) {
      l.queue.shift();
      w.reject(w.fail(UNBOX_QUEUE_TIMEOUT));
      continue;
    }
    const due = l.lastSend + w.intervalMs;
    if (t >= due) {
      l.queue.shift();
      l.lastSend = t;
      w.resolve();
      continue;
    }
    l.timer = setTimeout(() => pump(l), Math.ceil(due - t));
    return;
  }
}

// ------------------------------------------------------------------ rastreio

export type TraceLine = {
  t: number; pid: number; op: string; kind: "query" | "mutation" | "signIn";
  status: number; code: string | null; ms: number;
};

/** Caminho do arquivo de rastreio, ou null. Lido a cada chamada (é só um acesso a `process.env`). */
export function tracePath(): string | null {
  const p = (globalThis as any).process?.env?.UNBOX_TRACE_CALLS;
  return typeof p === "string" && p ? p : null;
}

/** Acrescenta a linha ao arquivo, síncrono (vários processos escrevem no mesmo arquivo). O `fs` vem de
 *  `process.getBuiltinModule` (Node ≥ 20.16), e não de um import: o índice do pacote também entra no
 *  bundle do navegador, onde um builtin do Node derruba o build. Sem ele, o rastreio fica desligado.
 *  Falha de escrita nunca derruba a chamada. */
export function writeTrace(path: string, line: TraceLine): void {
  const s = shared();
  if (s.fs === undefined) {
    try {
      s.fs = (globalThis as any).process?.getBuiltinModule?.("node:fs") ?? null;
    } catch {
      s.fs = null;
    }
    if (!s.fs) console.warn("[unbox] UNBOX_TRACE_CALLS ignorado: o rastreio exige Node ≥ 20.16 (process.getBuiltinModule).");
  }
  if (!s.fs) return;
  try {
    s.fs.appendFileSync(path, JSON.stringify(line) + "\n");
  } catch {
    /* rastreio é diagnóstico: nunca derruba a chamada */
  }
}

/** Nome do primeiro campo da seleção da operação (`query{ shopBySlug{...} }` → `shopBySlug`), para o
 *  rastreio. Ignora comentários, o cabeçalho e as variáveis; com alias, devolve o campo. */
export function operationName(query: string): string {
  const src = query.replace(/#[^\n]*/g, "");
  let depth = 0;
  let i = 0;
  for (; i < src.length; i++) {
    const c = src[i];
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "{" && depth === 0) break;
  }
  const m = /^\{\s*([_A-Za-z]\w*)(?:\s*:\s*([_A-Za-z]\w*))?/.exec(src.slice(i));
  return m ? (m[2] ?? m[1]) : "unknown";
}
