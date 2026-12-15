// UnboxClient — SDK headless da Unbox para Next.js / Vercel (server-side).
// Zero dependências: usa fetch nativo (Node 18+, Edge Runtime).
//
// ⚠️ Este client guarda a api key do parceiro e o token da loja — use APENAS no servidor
//    (Route Handlers, Server Actions, RSC). Nunca instancie no browser.
//
// UM ENDPOINT SÓ: partners.unbox.com.br/graphql, a API pública de PARCEIROS. Uma api key por
// PARCEIRO (vale para todas as lojas dele); a loja específica autentica por user/senha no
// `signIn`, e o JWT devolvido é o que identifica a loja em toda chamada seguinte.
//
// OS TRÊS CABEÇALHOS, e o que cada um resolve:
//   · x-api-key        → a api key do PARCEIRO. Vai em toda chamada, sem exceção.
//   · Authorization    → o token da LOJA (o do signIn). É dele que o gateway extrai o shopId.
//   · x-customer-token → o token do CLIENTE final (o do customerPasswordlessSignIn), só nas
//                        operações da área do cliente. Ver UnboxCustomerClient (customer.ts).
// É por isso que NENHUMA operação daqui manda shopId. As únicas exceções são os campos que o
// próprio schema de parceiros declara explicitamente (o `shopId` de CreateCartByTemplateInput e o
// de cada fulfillmentGroup no placeOrder) — esses continuam indo porque são argumentos do contrato.
//
// CAPTCHA NÃO EXISTE MAIS AQUI. As operações protegidas por reCAPTCHA (`signIn`,
// `customerOTPRequest`, `customerPasswordlessSignIn`, `placeOrder`, `placePaymentLinkOrder` e os
// dois `setup*3DSTransaction`) recebem o token injetado na BORDA do gateway de parceiros. A loja
// não tem segredo de captcha para guardar nem header para montar. O que protege OTP e checkout de
// abuso é o rate-limit do BFF da loja, e sempre foi — o header nunca foi um captcha de verdade.
//
// Peculiaridades do gateway (validadas ao vivo): args opcionais não aceitam null (montar query
// só com args presentes); unions exigem __typename; Authorization aceita token puro E Bearer
// (a doc pública diz só puro — na prática ambos passam). Quem precisa de um formato só, sem
// medição nem memória, fixa com `authScheme` (ver gql()).

import type {
  UnboxConfig, AddressInput, CartItemInput, CartResult, CartRecurringFrequencyResult,
  PlaceOrderParams, FulfillmentOption, CatalogProduct, Connection, SubscribableProduct,
  PaymentLinkConstraints, PaymentLinkItemInput, DeviceInput, SimpleInventoryInfo, ProductKit,
} from "./types.js";
import { withLeanSelection, normalizeThumbnails, KIT_ITEM, ITEM_IMAGES, DETAILED_SUMMARY, SHIPPING_AND_TRACKING } from "./order.js";
import {
  UNBOX_RATE_LIMITED, UNBOX_QUEUE_TIMEOUT, isNoRetryError, acquire, closeGate, gateRemainingMs,
  intervalFor, markSent, queueWaitFor, operationName, tracePath, writeTrace, type TraceLine,
} from "./rate-limit.js";

export { UNBOX_RATE_LIMITED, UNBOX_QUEUE_TIMEOUT, isRateLimited } from "./rate-limit.js";

// Campos de kit (só nas consultas de edição/PDP de kit; o `getCatalog` não os pede, para manter a carga).
const KIT_FIELDS = "requiredPicksPerGroup kitGroupDescription relatedInfo{title highlightLabel showUnitPrice}";
// Preço na PDP: o "de" (riscado) e o preço por unidade ("dose", "caixa") que o `kitDisplay` manda exibir.
const PDP_PRICING = "displayPrice price minPrice maxPrice minCompareAtPrice{amount displayAmount}";
const PDP_PRICING_PER_UNIT = "pricingPerUnit{displayPrice price minPrice minCompareAtPrice{amount displayAmount}}";

/** Item do carrinho no formato de ENTRADA (`CartItemInput` da API). Kit vai sem `productConfiguration`. */
function cartItemPayload(it: CartItemInput) {
  const common = {
    price: { amount: it.price, currencyCode: it.currencyCode ?? "BRL" },
    quantity: it.quantity, isRecurring: it.isRecurring ?? false, thumbnail: it.thumbnail ?? "",
  };
  if (it.kit) {
    return { ...common, productKitConfiguration: {
      productKitId: it.kit.productKitId,
      productKitItemsConfigurations: it.kit.picks.map((p) => ({ productId: p.productId, productVariantId: p.productVariantId, quantity: p.quantity })),
    } };
  }
  return { ...common, productConfiguration: { productId: it.productId, productVariantId: it.productVariantId } };
}

const DEFAULTS = {
  // API pública de PARCEIROS — gateway na frente do core. Uma api key por parceiro
  // (vale p/ todas as lojas dele); a loja é autenticada pelo user/senha no signIn.
  partnerGqlUrl: "https://partners.unbox.com.br/graphql",
  language: "pt-BR",
};

/** Bloco do endereço de entrega dentro de `fulfillmentGroups`. É uma UNIÃO
 *  (`OrderFulfillmentGroupData`), e o servidor precisa resolver o tipo concreto em runtime.
 *  Medido: o front nativo da Unbox lê `data.shippingAddress` na conta do cliente (funciona lá),
 *  e a consulta por `referenceId` falhou em produção com "must resolve to an Object type".
 *  Como a falha derruba a consulta INTEIRA e não só o campo, quem consulta pede o endereço e,
 *  se o servidor não conseguir resolver, repete sem ele: a loja mostra o endereço onde a API
 *  entrega e a página do pedido nunca deixa de abrir. */
export const FULFILLMENT_GROUP_DATA =
  "data{__typename ... on ShippingOrderFulfillmentGroupData { shippingAddress{fullName address1 number neighborhood city region postal} } }";

function isUnionNotResolved(e: unknown): boolean {
  const msgs = e instanceof UnboxError
    ? [e.message, ...(e.errors ?? []).map((x: any) => x?.message ?? "")].join(" ")
    : String(e);
  return /must resolve to an Object type|Could not determine the exact type|Can't resolve/i.test(msgs);
}

/** Roda `exec` com o bloco de endereço; só repete sem ele se o erro for a união não resolvida. */
export async function withFulfillmentGroupAddress<T>(exec: (address: string) => Promise<T>): Promise<T> {
  try {
    return await exec(FULFILLMENT_GROUP_DATA);
  } catch (e) {
    if (!isUnionNotResolved(e)) throw e;
    console.warn("[unbox] fulfillmentGroups.data não resolveu no servidor: repetindo a consulta sem o endereço de entrega.");
    return await exec("");
  }
}

/** Código do erro lançado quando a Unbox não respondeu dentro do prazo (ver gql()). */
export const UNBOX_TIMEOUT = "TIMEOUT";
export function isUnboxTimeout(e: unknown): boolean {
  return e instanceof UnboxError && e.message === UNBOX_TIMEOUT;
}

/** placeOrder cria pedido + cobra cartão/gera Pix: passa por antifraude e adquirente e pode
 *  levar bem mais que os 15 s do timeout padrão. Abortar no cliente NÃO aborta no servidor —
 *  o pedido pode nascer depois que a loja já desistiu, e a tela liberava "Pagar" de novo
 *  (cobrança dupla, caso real). Prazo próprio, longo, e erro distinguível (UNBOX_TIMEOUT). */
export const PLACE_ORDER_TIMEOUT_MS = 90_000;

export class UnboxError extends Error {
  errors: any[];
  constructor(message: string, errors: any[] = []) {
    super(message);
    this.name = "UnboxError";
    this.errors = errors;
  }

  /** Código do erro para quem mapeia mensagem por código: `errors[0].extensions.code`, depois
   *  `errors[0].errorType`; `"TIMEOUT"` no timeout; `HTTP_<status>` quando o gateway respondeu
   *  HTTP de erro sem `errors[]`. Sem nenhum deles, `undefined`: aí quem chama lê a `message`. */
  get code(): string | undefined {
    if (this.message === UNBOX_TIMEOUT) return UNBOX_TIMEOUT;
    const first = this.errors?.[0];
    const code = first?.extensions?.code ?? first?.errorType;
    return typeof code === "string" && code ? code : undefined;
  }
}

/** Recusa por PERMISSÃO: a sessão é válida, mas a conta não pode fazer esta operação. Renovar o
 *  token não resolve, e repetir não muda nada; quem chama precisa pedir a liberação.
 *
 *  Não confundir com `isSessionError` (order.ts), que casa "unauthorized" de forma ampla e por
 *  isso casa esta recusa também. Decide só pela mensagem, que é a forma medida; o `code` dessa
 *  recusa ainda não foi visto, e `/FORBIDDEN/` casaria o `FORBIDDEN_ERROR`, que é outra coisa. */
export function isMissingPermissionError(e: unknown): boolean {
  const msgs = e instanceof UnboxError
    ? [e.message, ...(e.errors ?? []).map((x: any) => x?.message ?? "")].join(" ")
    : e instanceof Error ? e.message : String(e ?? "");
  return /missing required permissions/i.test(msgs);
}

/** HTTP de erro sem `errors[]` (403 da api key, HTML de 502 do gateway) e corpo que não é JSON.
 *
 *  O trecho do corpo vai SÓ na `message`. O `errors[0].message` fica curto (`HTTP 502`) porque é
 *  ele que `isAuthExpired` (store.ts) lê para decidir se renova e REPETE a chamada: um HTML com
 *  "token" ou "expired" no texto, chegando depois de o pedido ter sido criado, repetiria o
 *  placeOrder. Curto, só o 401 casa, que é recusa de sessão de verdade. */
function httpError(status: number, body: string, prefix = ""): UnboxError {
  const trecho = body.replace(/\s+/g, " ").trim().slice(0, 200);
  const base = `HTTP ${status}`;
  return new UnboxError(`${prefix}${base}${trecho ? `: ${trecho}` : ""}`, [{ message: base, extensions: { code: `HTTP_${status}` } }]);
}

function parseJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * PRODUTO OCULTO NO PAINEL NÃO ENTRA EM VITRINE. `catalogItems` não aceita filtro de visibilidade e
 * devolve o produto oculto junto com os outros. A PDP já barrava (`notFound()`), as listagens não: o
 * produto seguia no catálogo e na home, com preço e botão de comprar, e quebrava só no clique.
 *
 * O filtro mora AQUI, no ponto por onde todo catálogo passa, e não em `mapCatalogItems`: ali ficariam
 * de fora quem lê os nós crus (relacionados da PDP, kits, ofertas do checkout, llms.txt, o seletor do
 * editor). `totalCount` desconta o que saiu desta página, senão o contador e a paginação da busca
 * prometem resultado que a página não mostra.
 */
function onlyVisibles<T extends { nodes?: any[]; totalCount?: number }>(conn: T): T {
  const nodes = conn?.nodes ?? [];
  const visibles = nodes.filter((n: any) => (n?.product ?? n)?.isVisible !== false);
  if (visibles.length === nodes.length) return conn;
  return {
    ...conn,
    nodes: visibles,
    totalCount: typeof conn.totalCount === "number" ? Math.max(0, conn.totalCount - (nodes.length - visibles.length)) : conn.totalCount,
  };
}

/** Erro que indica formato de Authorization rejeitado (gateway de parceiros). Sem `403`: é o status
 *  do bloqueio do WAF, e casá-lo repetia no outro formato toda leitura bloqueada, dobrando o
 *  tráfego justamente durante o bloqueio. O bloqueio é reconhecido antes (ver isWafBlock). */
function isAuthSchemeError(errors: any[]): boolean {
  const msg = errors.map((e: any) => `${e.errorType ?? ""} ${e.message ?? ""}`).join(" ").toUpperCase();
  return /UNAUTHORIZED|NOT AUTHORIZED|ACCESS_DENIED|UNAUTHENTICATED|INVALID TOKEN|401/.test(msg);
}

/**
 * BLOQUEIO DO WAF (regra `RateLimitPerApiKey` na frente do gateway de parceiros). Ação `Block` sem
 * resposta própria: chega como HTTP 403 com `errors[].message = "403 Forbidden"` (o log do build
 * mostra exatamente isso, e só o caminho de `errors[]` escreve assim), possivelmente com um
 * `errorType` do WAF. Reconhecido quando o status é 403 E:
 *  - o `errorType` contém `WAF`; OU
 *  - a mensagem, sem espaços nas pontas, é exatamente `403 Forbidden`; OU
 *  - o corpo não é JSON (ou veio vazio).
 * Um 403 com `errorType` `Unauthorized*` é recusa de autorização do GraphQL, não bloqueio. Um 403
 * JSON sem `errors[]` (`{"message":"Forbidden"}`, api key errada) continua `HTTP_403`.
 */
function isWafBlock(status: number, json: any): boolean {
  if (status !== 403) return false;
  if (json === undefined) return true;
  const errs: any[] = Array.isArray(json?.errors) ? json.errors : [];
  if (!errs.length) return false;
  if (errs.some((e) => /^unauthorized/i.test(String(e?.errorType ?? "")))) return false;
  if (errs.some((e) => /WAF/i.test(String(e?.errorType ?? "")))) return true;
  return errs.some((e) => String(e?.message ?? "").trim() === "403 Forbidden");
}

/** `UnboxError` do bloqueio: mantém o texto e os campos originais (o `errorType` do WAF inclusive) e
 *  põe `UNBOX_RATE_LIMITED` em `extensions.code`, que é o que o getter `code` lê primeiro. */
function rateLimitedError(status: number, json: any, text: string, prefix = ""): UnboxError {
  const errs: any[] = Array.isArray(json?.errors) && json.errors.length ? json.errors : [];
  if (!errs.length) {
    const base = httpError(status, text, prefix);
    return new UnboxError(base.message, [{ message: `HTTP ${status}`, extensions: { code: UNBOX_RATE_LIMITED, status } }]);
  }
  const [first, ...rest] = errs;
  const marked = { ...first, extensions: { ...(first?.extensions ?? {}), code: UNBOX_RATE_LIMITED, status } };
  return new UnboxError(`${prefix}${errs.map((e: any) => e?.message).join(" | ")}`, [marked, ...rest]);
}

/** Erro do portão fechado: a chamada nem saiu. */
function gateError(apiKeyRemainingMs: number, prefix = ""): UnboxError {
  const s = Math.ceil(apiKeyRemainingMs / 1000);
  const msg = `${prefix}403 Forbidden (api key bloqueada pela API de parceiros; o SDK não chama a rede por mais ${s} s)`;
  return new UnboxError(msg, [{ message: "403 Forbidden", extensions: { code: UNBOX_RATE_LIMITED } }]);
}

function limiterError(code: string): Error {
  if (code === UNBOX_RATE_LIMITED) {
    return new UnboxError("403 Forbidden (api key bloqueada pela API de parceiros enquanto a chamada esperava a vez)", [
      { message: "403 Forbidden", extensions: { code: UNBOX_RATE_LIMITED } },
    ]);
  }
  return new UnboxError("a chamada esperaria a vez por mais que maxQueueWaitMs: não foi enviada", [
    { message: UNBOX_QUEUE_TIMEOUT, extensions: { code: UNBOX_QUEUE_TIMEOUT } },
  ]);
}

type Sent = { status: number; text: string; json: any };

/** Formato do Authorization que o gateway aceitou. É propriedade da API, não da instância, e o
 *  `getStoreClient()` da loja (ver store.ts) cria um UnboxClient NOVO a cada request: guardado no
 *  módulo, o formato é medido uma vez por processo em vez de nunca chegar a ser memorizado. */
let acceptedScheme: "bearer" | "raw" | null = null;

export class UnboxClient {
  partnerApiKey: string;
  partnerGqlUrl: string;
  shopId: string;
  language: string;
  timeoutMs: number;
  authScheme: "raw" | "bearer" | undefined;
  maxRequestsPerSecond: number | undefined;
  maxQueueWaitMs: number;
  token: string | null = null;

  constructor(cfg: UnboxConfig) {
    this.partnerApiKey = cfg.partnerApiKey;
    this.partnerGqlUrl = cfg.partnerGqlUrl ?? DEFAULTS.partnerGqlUrl;
    this.shopId = cfg.shopId ?? "";
    this.language = cfg.language ?? DEFAULTS.language;
    this.timeoutMs = cfg.timeoutMs ?? 15000;
    this.authScheme = cfg.authScheme;
    this.maxRequestsPerSecond = cfg.maxRequestsPerSecond;
    this.maxQueueWaitMs = queueWaitFor(cfg.maxQueueWaitMs);
  }

  /**
   * TODA requisição HTTP sai daqui (signIn, consulta, mutação, cada tentativa de formato). Na ordem:
   * portão, fila do `maxRequestsPerSecond`, portão de novo (pode ter fechado na espera), prazo do
   * fetch (criado só agora, para não correr na fila), envio, e a linha do rastreio. A resposta de
   * bloqueio fecha o portão da chave; quem chama lança o erro.
   */
  private async send(kind: TraceLine["kind"], op: string, init: { headers: Record<string, string>; body: string }, timeoutMs: number, prefix = ""): Promise<Sent> {
    const key = this.partnerApiKey;
    let rest = gateRemainingMs(key);
    if (rest > 0) throw gateError(rest, prefix);
    const interval = intervalFor(this.maxRequestsPerSecond);
    if (interval !== null) await acquire(key, interval, this.maxQueueWaitMs, limiterError);
    rest = gateRemainingMs(key);
    if (rest > 0) throw gateError(rest, prefix);

    if (interval !== null) markSent(key);
    const trace = tracePath();
    const t = Date.now();
    const t0 = performance.now();
    const line = (status: number, code: string | null) => {
      if (trace) writeTrace(trace, { t, pid: (globalThis as any).process?.pid ?? 0, op, kind, status, code, ms: Math.round(performance.now() - t0) });
    };
    let res: Response;
    let text: string;
    try {
      res = await fetch(this.partnerGqlUrl, { method: "POST", ...init, signal: AbortSignal.timeout(timeoutMs) });
      text = await res.text().catch(() => "");
    } catch (e: any) {
      // Timeout vira um UnboxError reconhecível (código TIMEOUT). Quem chama decide o que fazer:
      // em leitura, tanto faz; em placeOrder, é a diferença entre "tente de novo" e "NÃO pague de novo".
      if (e?.name === "TimeoutError" || e?.name === "AbortError") {
        line(0, UNBOX_TIMEOUT);
        throw new UnboxError(UNBOX_TIMEOUT, [{ message: UNBOX_TIMEOUT }]);
      }
      line(0, null);
      throw e;
    }
    const json = parseJson(text);
    let code: string | null;
    if (isWafBlock(res.status, json)) {
      closeGate(key);
      code = UNBOX_RATE_LIMITED;
    } else {
      const first = json?.errors?.[0];
      code = first?.extensions?.code ?? first?.errorType ?? (res.ok && json !== undefined ? null : `HTTP_${res.status}`);
      if (typeof code !== "string" || !code) code = null;
    }
    line(res.status, code);
    return { status: res.status, text, json };
  }

  // -------------------------------------------------------------------- auth
  /**
   * Autentica com user/senha DA LOJA (mutation `signIn`) e guarda o access_token (JWT, ~24h).
   * Único header: a x-api-key do parceiro — ainda não existe token de loja para o Authorization,
   * e o captcha é injetado na borda do gateway.
   */
  async signIn(username: string, password: string): Promise<string> {
    const q = `mutation($i:SignInInput!){ signIn(input:$i){ access_token id_token } }`;
    const res = await this.send("signIn", "signIn", {
      headers: {
        "Content-Type": "application/json",
        "x-api-key": this.partnerApiKey,
      },
      body: JSON.stringify({ query: q, variables: { i: { username, password } } }),
    }, this.timeoutMs, "signIn: ");
    const { text, json } = res;
    if (isWafBlock(res.status, json)) throw rateLimitedError(res.status, json, text, "signIn: ");
    if (json?.errors?.length) {
      throw new UnboxError(`signIn: ${json.errors.map((e: any) => e.message).join(" | ")}`, json.errors);
    }
    // Prefixo "signIn: " também aqui: é por ele que quem chama separa falha de login de falha da
    // operação, já que dentro de withStoreClient o signIn acontece no mesmo fluxo da chamada.
    if (res.status < 200 || res.status > 299 || json === undefined) throw httpError(res.status, text, "signIn: ");
    const token = json.data?.signIn?.access_token;
    if (!token) throw new UnboxError("signIn sem access_token");
    this.token = token;
    return token as string;
  }

  setToken(token: string) { this.token = token; }

  // ------------------------------------------------------------- GraphQL (low)
  /**
   * Chamada à API de PARCEIROS.
   *
   * `Authorization` leva SEMPRE o token da LOJA — é dele que o gateway extrai o shopId, e por
   * isso nenhuma consulta precisa passá-lo. `opts.customerToken` acrescenta `x-customer-token`,
   * que é como as operações da área do cliente dizem DE QUEM é a conta. Os dois convivem na mesma
   * requisição: a loja no Authorization, o cliente no header próprio (ver customer.ts).
   *
   * FORMATO DO AUTHORIZATION. A doc oficial manda o token PURO, sem "Bearer ", e é por ele que
   * começamos; o outro formato fica como defesa se o gateway mudar. Enquanto o formato não foi
   * medido, uma CONSULTA que falhar por auth é repetida no outro formato, e o que funcionar fica
   * memorizado no módulo.
   *
   * MUTAÇÃO NUNCA REPETE. `isAuthSchemeError` casa por texto, e "not authorized" também é o que
   * a adquirente responde num cartão recusado: repetir um `placeOrder` por causa disso seria
   * criar o segundo pedido e cobrar duas vezes. Sem formato medido, uma consulta leve mede antes,
   * e só então a mutação vai, uma vez.
   *
   * FORMATO FIXO. Com `authScheme` no config, nada disso acontece: o header sai sempre no formato
   * pedido, sem a consulta que mede, sem repetir no outro formato, e o formato memorizado do
   * processo não é lido nem gravado. É para quem não pode fazer chamada extra (uma conta sem
   * acesso ao `shopBySlug`) nem aceitar que o `Bearer` fique memorizado.
   *
   * HTTP DE ERRO SEM `errors[]` (403 da api key, HTML de 502) lança `UnboxError` com `code`
   * `HTTP_<status>`, em vez de devolver `undefined` em silêncio (ver httpError).
   *
   * BLOQUEIO DA API (`UNBOX_RATE_LIMITED`, ver isWafBlock) lança na hora: sem espera, sem nova
   * tentativa, sem medir o formato, e fecha o portão da chave por 60 s (ver rate-limit.ts).
   *
   * `opts.mutation` marca a operação como mutação (que nunca repete). A regex no texto continua
   * como rede de segurança: qualquer um dos dois marca.
   */
  async gql<T = any>(
    query: string,
    variables: Record<string, any> = {},
    opts: { token?: string; customerToken?: string; timeoutMs?: number; mutation?: boolean } = {},
  ): Promise<T> {
    const token = opts.token ?? this.token;
    if (!token) throw new UnboxError("sem token da loja: chame signIn() ou setToken()");
    const isMutation = opts.mutation === true || /^\s*mutation\b/.test(query);
    const fixed = this.authScheme;
    if (isMutation && !fixed && !acceptedScheme) {
      // A medição é descartável, mas o bloqueio, a fila estourada e o prazo vencido não: engolidos,
      // a mutação sairia logo depois contra a chave bloqueada.
      await this.gql(`query{ shopBySlug{ _id } }`, {}, { token }).catch((e) => {
        if (isNoRetryError(e)) throw e;
        return null;
      });
    }
    const op = operationName(query);
    const kind = isMutation ? "mutation" : "query";
    const attempt = async (scheme: "bearer" | "raw"): Promise<{ json: any; httpFailure?: UnboxError }> => {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "x-api-key": this.partnerApiKey,
        // Doc oficial: token PURO no Authorization (sem "Bearer ").
        Authorization: scheme === "raw" ? String(token) : `Bearer ${token}`,
      };
      if (opts.customerToken) headers["x-customer-token"] = opts.customerToken;
      const res = await this.send(kind, op, { headers, body: JSON.stringify({ query, variables }) }, opts.timeoutMs ?? this.timeoutMs);
      const { text, json } = res;
      // Antes de tudo, e em especial antes da medição do formato: o bloqueio nunca repete.
      if (isWafBlock(res.status, json)) throw rateLimitedError(res.status, json, text);
      if (json?.errors?.length) return { json };
      if (res.status < 200 || res.status > 299 || json === undefined) {
        // Vira `errors[]` para seguir o mesmo caminho dos erros do GraphQL (inclusive a medição
        // do formato, que já repetia com "HTTP 401" no texto); a mensagem longa sai no throw.
        const httpFailure = httpError(res.status, text);
        return { json: { errors: httpFailure.errors }, httpFailure };
      }
      return { json };
    };
    const primeiro = fixed ?? acceptedScheme ?? "raw";
    let result = await attempt(primeiro);
    if (fixed) {
      // Formato fixo: uma tentativa, e o formato memorizado do processo fica intocado.
    } else if (!result.json.errors?.length) {
      acceptedScheme = primeiro;
    } else if (!acceptedScheme && !isMutation && isAuthSchemeError(result.json.errors)) {
      const outro = primeiro === "raw" ? "bearer" : "raw";
      const segunda = await attempt(outro);
      if (!segunda.json.errors?.length) {
        acceptedScheme = outro;
        console.warn(`[unbox] o gateway aceitou o Authorization no formato "${outro}", e ele fica memorizado`);
        result = segunda;
      }
    }
    const { json, httpFailure } = result;
    if (httpFailure) throw httpFailure;
    if (json.errors?.length) {
      throw new UnboxError(json.errors.map((e: any) => e.message).join(" | "), json.errors);
    }
    return json.data as T;
  }

  // ------------------------------------------------------------------- catálogo
  private static CATALOG_PRODUCT_FIELDS = `
          _id productId title slug productType isVisible isSoldOut isBackorder isLowQuantity recurrenceAllowed imageUrls
          minOrderQuantity maxOrderQuantity tagIds
          pricing{displayPrice price minPrice maxPrice}
          variants{_id title sku pricing{price displayPrice compareAtPrice{displayAmount}}}`;

  async getCatalog(opts: {
    first?: number; offset?: number; searchText?: string; tagIds?: string[];
    sortBy?: string; sortOrder?: "asc" | "desc";
  } = {}): Promise<Connection<{ product: CatalogProduct }>> {
    // Sem shopIds (a loja vem do JWT). Diferenças do gateway (validadas ao vivo):
    // 1) args opcionais NÃO podem ir nulos (o resolver rejeita sortOrder:null) → montamos a
    //    query só com os args realmente presentes;
    // 2) o union CatalogItem exige __typename na seleção pra resolver o tipo.
    const decl = ["$first:Int", "$offset:Int"];
    const args = ["first:$first", "offset:$offset"];
    const vars: Record<string, any> = { first: opts.first ?? 24, offset: opts.offset ?? 0 };
    const opt = (name: string, type: string, value: any) => {
      if (value === undefined || value === null) return;
      decl.push(`$${name}:${type}`); args.push(`${name}:$${name}`); vars[name] = value;
    };
    opt("searchText", "String", opts.searchText);
    opt("tagIds", "[ID]", opts.tagIds);
    opt("sortBy", "CatalogItemSortByField", opts.sortBy);
    opt("sortOrder", "SortOrder", opts.sortOrder);
    const q = `query(${decl.join(",")}){
      catalogItems(${args.join(",")}){
        totalCount pageInfo{hasNextPage endCursor}
        nodes{__typename ... on CatalogItemProduct{ _id shortDescription product{${UnboxClient.CATALOG_PRODUCT_FIELDS}
        }}}
      }}`;
    const d = await this.gql<{ catalogItems: any }>(q, vars);
    return onlyVisibles(d.catalogItems);
  }

  private static PDP_PRODUCT_FIELDS = `_id productId title pageTitle slug description additionalInformation productType
          sku isVisible isSoldOut isBackorder isLowQuantity recurrenceAllowed erpCode
          ${KIT_FIELDS} group{label titleLabel highlightLabel shortDescription linkedProducts{productId erpCode title label titleLabel highlightLabel shortDescription slug imageUrls catalog{_id isVisible isSoldOut requiredPicksPerGroup kitGroupDescription unitPriceLabel relatedInfo{title highlightLabel showUnitPrice} pricing{${PDP_PRICING}} ${PDP_PRICING_PER_UNIT}}}}
          minOrderQuantity maxOrderQuantity imageUrls videoUrls tagIds metaDescription
          unitPriceLabel ${PDP_PRICING_PER_UNIT}
          pricing{${PDP_PRICING}}
          variants{_id title sku pricing{price displayPrice compareAtPrice{displayAmount}}}`;

  async getProductBySlug(productSlug: string): Promise<any> {
    const q = `query($productSlug:String!){
      catalogItemProductBySlug(productSlug:$productSlug,filterSoldOutVariants:false){
        _id shortDescription cardDescription publishedUrl
        product{ ${UnboxClient.PDP_PRODUCT_FIELDS} }}}`;
    const d = await this.gql<{ catalogItemProductBySlug: any }>(q, { productSlug });
    return d.catalogItemProductBySlug;
  }

  /** PDP por productId — fallback/deep link.
   *  `catalogItemProductById` não existe na API de parceiros; o equivalente validado ao vivo é
   *  `catalogItems(productIdsOrERPCodes:[id], first:1)`, que devolve o mesmo CatalogItemProduct. */
  async getProductById(productId: string): Promise<any> {
    const q = `query($ids:[String]){
      catalogItems(productIdsOrERPCodes:$ids,first:1){
        nodes{__typename ... on CatalogItemProduct{ _id shortDescription publishedUrl
          product{ ${UnboxClient.PDP_PRODUCT_FIELDS} }}}}}`;
    const d = await this.gql<{ catalogItems: any }>(q, { ids: [productId] });
    return d.catalogItems?.nodes?.[0] ?? null;
  }

  /** Vários produtos por id numa chamada só (mesma consulta do `getProductById`), com o que a tela de
   *  edição de assinatura precisa: preço avulso e de assinatura, estoque e variantes. Id desconhecido
   *  simplesmente não volta; a ordem não é garantida — case por `productId`/`_id`. */
  async getProductsByIds(ids: string[]): Promise<CatalogProduct[]> {
    const unicos = [...new Set(ids.filter(Boolean))];
    if (!unicos.length) return [];
    const q = `query($ids:[String],$first:Int){
      catalogItems(productIdsOrERPCodes:$ids,first:$first){
        nodes{__typename ... on CatalogItemProduct{ product{
          _id productId title slug imageUrls isSoldOut recurrenceAllowed
          productType ${KIT_FIELDS}
          pricing{displayPrice price minPrice maxPrice}
          pricingOnRecurrence{displayPrice price minPrice maxPrice}
          variants{_id title isSoldOut pricing{price displayPrice} pricingOnRecurrence{price displayPrice}}
        }}}}}`;
    const d = await this.gql<{ catalogItems: any }>(q, { ids: unicos, first: unicos.length });
    return (d.catalogItems?.nodes ?? []).map((n: any) => n?.product).filter(Boolean);
  }

  /** Kit com os sabores possíveis (`kitComponents`). Id inexistente devolve `null`. */
  async getProductKit(productId: string): Promise<ProductKit | null> {
    const q = `query($id:ID!){ productKit(productId:$id){
      _id title ${KIT_FIELDS}
      kitComponents{ productTitle variantTitle productId productVariantId productErpCode variantErpCode label kitLabelImage price{amount displayAmount} }
    }}`;
    const d = await this.gql<{ productKit: ProductKit | null }>(q, { id: productId });
    return d.productKit ?? null;
  }

  /** Catálogo inteiro filtrado por `recurrenceAllowed === true`, cada produto com `categories`
   *  (as tags resolvidas por nome). Percorre todas as páginas do `getCatalog`. */
  async getSubscribableCatalog(): Promise<SubscribableProduct[]> {
    const PAGE = 100;
    const [tags, produtos] = await Promise.all([this.getTags(), (async () => {
      const acc = new Map<string, CatalogProduct>();
      for (let offset = 0; ; offset += PAGE) {
        const page = await this.getCatalog({ first: PAGE, offset });
        const antes = acc.size;
        for (const n of page.nodes) acc.set(n.product._id, n.product);
        // sem produto novo = a API ignorou o offset; sem este freio o `hasNextPage` repetiria a página para sempre
        if (!page.pageInfo?.hasNextPage || acc.size === antes) return [...acc.values()];
      }
    })()]);
    const porId = new Map(tags.map((t: any) => [t._id, { _id: t._id, name: t.displayTitle || t.name, slug: t.slug }]));
    return produtos
      .filter((p) => p.recurrenceAllowed === true)
      .map((p) => ({ ...p, categories: (p.tagIds ?? []).map((id) => porId.get(id)).filter(Boolean) as SubscribableProduct["categories"] }));
  }

  // isTopLevel omitido = sem filtro (igual à vitrine padrão da Unbox). Forçar `true` esconde
  // categorias reais e visíveis marcadas isTopLevel:false no admin (ex.: "Acessórios") — 404
  // em /categoria/<slug> mesmo com o produto corretamente vinculado à categoria.
  async getTags(isTopLevel?: boolean): Promise<any[]> {
    const q = `query($isTopLevel:Boolean){
      tags(isTopLevel:$isTopLevel,shouldIncludeInvisible:false,shouldIncludeDeleted:false,first:100){
        nodes{_id name displayTitle slug description isTopLevel isVisible position subTagIds featuredProductIds}
      }}`;
    const d = await this.gql<{ tags: any }>(q, { isTopLevel });
    return d.tags.nodes;
  }

  // ----------------------------------------------------------------------- loja
  /** Dados da loja: promoções (shopSales), política de assinatura, settings, pagamentos.
   *  `shopBySlug` não recebe argumento — a loja vem do JWT, e o `slug` que chega aqui serve só
   *  para quem chama continuar falando em termos de loja.
   *  ⚠️ `recurringOrdersPolicy.keepOrderPricingPolicy` fica FORA: é non-null no schema, mas a API manda
   *  null em lojas reais e a consulta inteira cai ("Cannot return null for non-nullable field"). */
  async getShop(_slug?: string): Promise<any> {
    const q = `query{ shopBySlug{
      _id name slug acceptsBoleto acceptsCreditCard
      settings{maxInstallments allowAnonymousRecurringOrders allowLegalPersonSales showOutOfStockCatalogs}
      shopSales{_id code label description discountMethod enabled createdAt
        calculation{__typename ... on CalculationFreeItemByTier { tiers { cartSubtotalGTE catalogProductVariant { _id title } } }}}
      recurringOrdersPolicy{_id enabled
        allowedFrequencies{_id title periodicity interval}
        pricingPolicy{type value}
        customerActions{canSkipCycle canPause canChangeFrequency canChangeAddress canAddProducts canRemoveProducts canChangeProductQuantity}}
    }}`;
    const d = await this.gql<{ shopBySlug: any }>(q);
    return d.shopBySlug;
  }

  /** Métodos de pagamento habilitados no checkout desta loja. Sem argumento: a loja sai do JWT,
   *  e o próprio resolver já filtra por loja, ativação e região. */
  async getPaymentMethods(): Promise<any[]> {
    const q = `query{availablePaymentMethods{name displayName isEnabled canRefund pluginName}}`;
    const d = await this.gql<{ availablePaymentMethods: any[] }>(q);
    return d.availablePaymentMethods;
  }

  // ------------------------------------------------------------------ promoções
  async listDiscountCodes(first = 50): Promise<Connection<any>> {
    const q = `query($first:Int){ discountCodes(first:$first){
      totalCount nodes{_id code label description enabled discountMethod calculation{__typename}} }}`;
    const d = await this.gql<{ discountCodes: any }>(q, { first });
    return d.discountCodes;
  }

  // -------------------------------------------------------------------- carrinho
  // ⚠️ Schema LIVE: `recurringItemsFrequencyId` NÃO existe em CreateCartInput/AddCartItemsInput
  //    (diverge da doc — vale o live). Itens de assinatura marcam-se só com `isRecurring:true`;
  //    a FREQUÊNCIA entra no carrinho DEPOIS, com setCartRecurringFrequency (é dali que o checkout
  //    hospedado da Unbox a lê), e continua indo no placeOrder (orderRecurrence.recurringItemsFrequencyId).
  async createCart(items: CartItemInput[]): Promise<CartResult> {
    const q = `mutation($i:CreateCartInput!){ createCart(input:$i){
      token
      cart{ _id totalItemQuantity expiresAt
        items{edges{node{_id productConfiguration{productId productVariantId} title variantTitle quantity thumbnail price{amount displayAmount} isRecurring isDiscountedBonusItem ${KIT_ITEM}}}}
        checkout{fulfillmentGroups{_id} summary{itemTotal{displayAmount} total{amount displayAmount}}}}
      incorrectPriceFailures{productConfiguration{productId} providedPrice{amount} currentPrice{amount}}
      minOrderQuantityFailures{minOrderQuantity quantity}
      maxOrderQuantityFailures{maxOrderQuantity quantity} }}`;
    const d = await this.gql<{ createCart: any }>(q, { i: {
      items: items.map(cartItemPayload),
    } }, { mutation: true });
    const r = d.createCart;
    // Obs.: o servidor SOBRESCREVE o preço com o do catálogo; incorrectPriceFailures vem vazio na
    // prática (ver types.ts). Mantido só como aviso defensivo — quantidade min/max sim pode falhar.
    if (r.incorrectPriceFailures?.length) console.warn("[unbox] incorrectPriceFailures:", r.incorrectPriceFailures);
    return {
      cartId: r.cart._id, cartToken: r.token, cart: r.cart,
      incorrectPriceFailures: r.incorrectPriceFailures,
      minOrderQuantityFailures: r.minOrderQuantityFailures,
      maxOrderQuantityFailures: r.maxOrderQuantityFailures,
    };
  }

  /** Adiciona itens a um carrinho existente (exige cartId + cartToken). isRecurring marca assinatura. */
  async addCartItems(cartId: string, cartToken: string, items: CartItemInput[]): Promise<any> {
    const q = `mutation($i:AddCartItemsInput!){ addCartItems(input:$i){
      cart{ _id totalItemQuantity items{edges{node{_id productConfiguration{productId productVariantId} title variantTitle quantity price{amount displayAmount} isRecurring isDiscountedBonusItem ${KIT_ITEM}}}} }
      cartEvents{type data}
      minOrderQuantityFailures{minOrderQuantity quantity} maxOrderQuantityFailures{maxOrderQuantity quantity} }}`;
    const d = await this.gql<{ addCartItems: any }>(q, { i: {
      cartId, cartToken,
      items: items.map(cartItemPayload),
    } }, { mutation: true });
    return d.addCartItems;
  }

  /** Altera a quantidade de um item do carrinho (cartItemId = node._id do item). */
  async updateItemQuantity(cartId: string, cartToken: string, cartItemId: string, quantity: number): Promise<any> {
    const q = `mutation($i:UpdateCartItemsQuantityInput!){ updateCartItemsQuantity(input:$i){
      cart{ _id totalItemQuantity } cartEvents{type data} }}`;
    const d = await this.gql<{ updateCartItemsQuantity: any }>(q, { i: { cartId, cartToken, items: [{ cartItemId, quantity }] } }, { mutation: true });
    return d.updateCartItemsQuantity;
  }

  /**
   * Grava a frequência da assinatura NO CARRINHO (`updateCart`). `null` limpa o campo — use quando
   * o carrinho deixa de ter item recorrente.
   *
   * Por que existe: o checkout HOSPEDADO da Unbox lê a frequência de `cart.recurringItemsFrequencyId`
   * e ignora cookie e `?freq=` da URL. Sem esta gravação, o carrinho de assinatura chega lá como
   * "Frequência: Não selecionada", já com o preço de assinante. O campo não existe em
   * CreateCartInput/AddCartItemsInput: só aqui, depois do create/add.
   *
   * Não substitui o `recurrence` do placeOrder (checkout próprio): ele continua obrigatório.
   * O servidor NÃO confere a frequência contra `shop.recurringOrdersPolicy.allowedFrequencies`;
   * mande só id que veio de lá.
   *
   * Só a frequência vai no input: `paymentMethod`/`numberOfInstallments` omitidos ficam intactos no
   * carrinho (com `null` o servidor os apagaria). String vazia lança antes da rede — o servidor a
   * ignoraria e responderia sucesso com o valor antigo; para limpar, `null`.
   */
  async setCartRecurringFrequency(
    cartId: string, cartToken: string, recurringItemsFrequencyId: string | null,
  ): Promise<CartRecurringFrequencyResult> {
    if (recurringItemsFrequencyId !== null && !recurringItemsFrequencyId?.trim()) {
      throw new UnboxError("setCartRecurringFrequency exige recurringItemsFrequencyId (ou null para limpar)");
    }
    const q = `mutation($i:UpdateCartInput!){ updateCart(input:$i){
      cart{ _id recurringItemsFrequencyId } cartEvents{type data} }}`;
    const d = await this.gql<{ updateCart: CartRecurringFrequencyResult }>(q, { i: { cartId, cartToken, recurringItemsFrequencyId } }, { mutation: true });
    return d.updateCart;
  }

  /** Remove itens do carrinho (cartItemIds = node._id dos itens). */
  async removeCartItems(cartId: string, cartToken: string, cartItemIds: string[]): Promise<any> {
    const q = `mutation($i:RemoveCartItemsInput!){ removeCartItems(input:$i){
      cart{ _id totalItemQuantity } cartEvents{type data} }}`;
    const d = await this.gql<{ removeCartItems: any }>(q, { i: { cartId, cartToken, cartItemIds } }, { mutation: true });
    return d.removeCartItems;
  }

  /**
   * Recarrega um carrinho anônimo (rehidratar a sessão). Retorna o cart completo: itens,
   * brindes, resumo com descontos, e o endereço de entrega já gravado (se houver).
   */
  async getCart(cartId: string, cartToken: string): Promise<any> {
    const q = `query($cartId:ID!,$cartToken:String!){ anonymousCartByCartId(cartId:$cartId,cartToken:$cartToken){
      _id email expiresAt referenceId recurringItemsFrequencyId totalItemQuantity
      items(first:100){ totalCount edges{node{
        _id productConfiguration{productId productVariantId} title variantTitle quantity addedAt
        thumbnail price{amount displayAmount} isRecurring isDiscountedBonusItem ${KIT_ITEM} }}}
      checkout{
        fulfillmentGroups{_id selectedFulfillmentOption{fulfillmentMethod{_id displayName name} price{displayAmount}}
          data{shippingAddress{fullName taxPayerId phone address1 address2 number neighborhood city region postal}}}
        summary{itemTotal{displayAmount} discountTotal{displayAmount} fulfillmentTotal{displayAmount} taxTotal{displayAmount} total{amount displayAmount}}} }}`;
    const d = await this.gql<{ anonymousCartByCartId: any }>(q, { cartId, cartToken });
    return d.anonymousCartByCartId;
  }

  /**
   * Grava o e-mail no carrinho anônimo (etapa de contato do checkout, antes do placeOrder).
   * Habilita recuperação de CARRINHO ABANDONADO: o e-mail fica associado ao cart no servidor
   * mesmo se o cliente não finalizar (capturado do storefront oficial — setEmailOnAnonymousCart).
   */
  async setEmailOnCart(cartId: string, cartToken: string, email: string): Promise<any> {
    const q = `mutation($i:SetEmailOnAnonymousCartInput!){ setEmailOnAnonymousCart(input:$i){
      cart{_id email} }}`;
    const d = await this.gql<{ setEmailOnAnonymousCart: any }>(q, { i: { cartId, cartToken, email } }, { mutation: true });
    return d.setEmailOnAnonymousCart;
  }

  async setShippingAddress(cartId: string, cartToken: string, address: AddressInput): Promise<string> {
    const q = `mutation($i:SetShippingAddressOnCartInput!){ setShippingAddressOnCart(input:$i){
      cart{checkout{fulfillmentGroups{_id}}} }}`;
    const d = await this.gql<{ setShippingAddressOnCart: any }>(q, {
      i: { cartId, cartToken, address: { country: "BR", ...address } },
    }, { mutation: true });
    return d.setShippingAddressOnCart.cart.checkout.fulfillmentGroups[0]._id;
  }

  /** Retorna TODOS os fulfillmentGroups do carrinho (suporte a N grupos de entrega). */
  async getFulfillmentGroupIds(cartId: string, cartToken: string): Promise<string[]> {
    const q = `query($cartId:ID!,$cartToken:String!){ anonymousCartByCartId(cartId:$cartId,cartToken:$cartToken){
      checkout{fulfillmentGroups{_id}} }}`;
    const d = await this.gql<{ anonymousCartByCartId: any }>(q, { cartId, cartToken });
    return (d.anonymousCartByCartId?.checkout?.fulfillmentGroups ?? []).map((g: any) => g._id);
  }

  /** Cota o frete de UM grupo. OBRIGATÓRIO após setShippingAddress (senão options vem vazio). */
  async quoteShipping(cartId: string, cartToken: string, fulfillmentGroupId: string): Promise<FulfillmentOption[]> {
    const q = `mutation($i:UpdateFulfillmentOptionsForGroupInput!){ updateFulfillmentOptionsForGroup(input:$i){
      cart{checkout{fulfillmentGroups{_id availableFulfillmentOptions{
        price{amount displayAmount} discountPrice{displayAmount}
        fulfillmentMethod{_id name displayName daysToDeliver}}}}} }}`;
    const d = await this.gql<{ updateFulfillmentOptionsForGroup: any }>(q, { i: { cartId, cartToken, fulfillmentGroupId } }, { mutation: true });
    const groups = d.updateFulfillmentOptionsForGroup.cart.checkout.fulfillmentGroups;
    const fg = groups.find((g: any) => g._id === fulfillmentGroupId) ?? groups[0];
    return fg.availableFulfillmentOptions ?? [];
  }

  async applyDiscount(cartId: string, cartToken: string, discountCode: string): Promise<any> {
    const q = `mutation($i:ApplyDiscountCodeToCartInput!){ applyDiscountCodeToCart(input:$i){
      cart{_id checkout{summary{discountTotal{displayAmount} total{amount displayAmount}}}} cartEvents{type data} }}`;
    const d = await this.gql<{ applyDiscountCodeToCart: any }>(q, { i: { cartId, token: cartToken, discountCode } }, { mutation: true });
    return d.applyDiscountCodeToCart;
  }

  /**
   * Resolve o discount._id a partir do CÓDIGO do cupom (necessário p/ removeDiscountCodeFromCart,
   * já que o Cart lido não expõe os ids de desconto aplicados). Casa por code (case-insensitive).
   */
  async findDiscountIdByCode(code: string): Promise<string | null> {
    const list = await this.listDiscountCodes(100);
    const match = (list.nodes as any[]).find((d) => (d.code ?? "").toLowerCase() === code.toLowerCase());
    return match?._id ?? null;
  }

  /** Remove um cupom do carrinho. Usa o discountId (= discount._id), NÃO o code. */
  async removeDiscount(cartId: string, cartToken: string, discountId: string): Promise<any> {
    const q = `mutation($i:RemoveDiscountCodeFromCartInput!){ removeDiscountCodeFromCart(input:$i){
      cart{checkout{summary{discountTotal{displayAmount} total{amount displayAmount}}}} cartEvents{type data} }}`;
    const d = await this.gql<{ removeDiscountCodeFromCart: any }>(q, { i: { cartId, token: cartToken, discountId } }, { mutation: true });
    return d.removeDiscountCodeFromCart;
  }

  /** Seleciona o frete de UM grupo e devolve o estado final (itens + total) p/ o placeOrder. */
  async selectShipping(cartId: string, cartToken: string, fulfillmentGroupId: string, fulfillmentMethodId: string): Promise<any> {
    const q = `mutation($i:SelectFulfillmentOptionForGroupInput!){ selectFulfillmentOptionForGroup(input:$i){
      cart{
        items{edges{node{productConfiguration{productId productVariantId} title variantTitle price{amount} quantity addedAt thumbnail isDiscountedBonusItem ${KIT_ITEM}}}}
        checkout{summary{itemTotal{displayAmount} discountTotal{displayAmount} fulfillmentTotal{displayAmount} total{amount displayAmount}}}} }}`;
    const d = await this.gql<{ selectFulfillmentOptionForGroup: any }>(q, { i: { cartId, cartToken, fulfillmentGroupId, fulfillmentMethodId } }, { mutation: true });
    return d.selectFulfillmentOptionForGroup.cart;
  }

  /**
   * Monta os `items` do placeOrder a partir do carrinho final. INCLUI brindes/itens promocionais:
   * a Unbox exige que os itens do fulfillmentGroup batam EXATAMENTE com os do carrinho no servidor
   * (senão FULFILLMENT_GROUP_AND_CART_ITEMS_DO_NOT_MATCH_ERROR). O valor cobrado é o total
   * autoritativo do servidor (payment.amount = summary.total), então incluir brindes não cobra a mais.
   */
  buildOrderItems(cart: any): PlaceOrderParams["items"] {
    return cart.items.edges
      .map((e: any) => e.node)
      .map((n: any) => ({
        addedAt: n.addedAt,
        price: n.price.amount,
        // item de kit: `productConfiguration` vem null e o que identifica o item é o kit com os sabores
        ...(n.kitItemConfigurations?.productKitId
          ? { productKitConfiguration: {
              productKitId: n.kitItemConfigurations.productKitId,
              productKitItemsConfigurations: (n.kitItemConfigurations.productKitItemsConfigurations ?? []).map((k: any) => (
                { productId: k.productId, productVariantId: k.productVariantId, quantity: k.quantity })),
            } }
          : { productConfiguration: n.productConfiguration }),
        quantity: n.quantity,
        thumbnail: n.thumbnail ?? "",
        // ESSENCIAIS p/ casar com o carrinho — sem eles a Unbox lança
        // FULFILLMENT_GROUP_AND_CART_ITEMS_DO_NOT_MATCH (validado contra um pedido real).
        isRecurring: n.isRecurring ?? false,
        isDiscountedBonusItem: n.isDiscountedBonusItem ?? false,
      }));
  }

  /**
   * "Calcule o frete" para a PDP (fora do checkout). Cria um carrinho efêmero com 1 item,
   * grava o endereço (só CEP basta na prática p/ cotar) e cota o frete. Compõe primitivas
   * já validadas ao vivo — não depende de createShipmentQuote (que a API de parceiros não expõe).
   */
  async quoteShippingForProduct(item: CartItemInput, postal: string): Promise<FulfillmentOption[]> {
    const cart = await this.createCart([item]);
    const addr: AddressInput = {
      fullName: "Cotação", taxPayerId: "", postal, address1: "—", number: "0",
      neighborhood: "—", city: "—", region: "SP", phone: "00000000000",
    };
    const fgId = await this.setShippingAddress(cart.cartId, cart.cartToken, addr);
    return this.quoteShipping(cart.cartId, cart.cartToken, fgId);
  }

  // -------------------------------------------------------------------- checkout
  /** Opções de parcelamento (sem juros) para um valor — usado no cartão de crédito (não assinatura). */
  async getInstallments(amount: number): Promise<Array<{ installment: number; amount: number }>> {
    const q = `query($amount:Float!){ getInstallments(input:{amount:$amount}){ installments{installment amount} } }`;
    const d = await this.gql<{ getInstallments: { installments: any[] } }>(q, { amount });
    return (d.getInstallments?.installments ?? []).map((i: any) => ({ installment: i.installment, amount: i.amount }));
  }

  /** Cria o pedido (REAL). O captcha é injetado na borda do gateway — nada a enviar aqui. */
  async placeOrder(p: PlaceOrderParams): Promise<any> {
    // country é obrigatório (String!) tanto no shippingAddress quanto no billingAddress.
    const address = { country: "BR", ...p.address };
    // `PaymentInput.data` é AWSJSON. O scalar é assimétrico: na ENTRADA ele espera o JSON já
    // serializado em string, e na SAÍDA devolve o objeto puro. Mandar o objeto aqui faz o gateway
    // recusar o placeOrder na validação da variável, antes de qualquer cobrança.
    const payment = p.payment.type === "pix"
      ? { amount: p.total, method: "unboxpay_pix", data: JSON.stringify({ paymentType: "pix" }), billingAddress: address }
      : {
          amount: p.total, method: "unboxpay_credit", billingAddress: address,
          data: JSON.stringify({
            cardHolder: p.payment.card.cardHolder, cardNumber: p.payment.card.cardNumber,
            expirationMonth: p.payment.card.expirationMonth, expirationYear: p.payment.card.expirationYear,
            securityCode: p.payment.card.securityCode, installments: p.payment.card.installments ?? 1,
            paymentType: "credit",
          }),
        };
    // device (antifraude/3DS) é OBRIGATÓRIO e vai no NÍVEL RAIZ do PlaceOrderInput
    // (irmão de order/payments). Sem navegador (scripts), o fallback é { type: "API" }.
    const device: DeviceInput = p.device ?? { type: "API" };
    const input: any = {
      // OrderInput não tem shopId (vem do JWT), mas OrderFulfillmentGroupInput declara
      // `shopId: ID!` — é argumento explícito do contrato, então continua indo.
      order: {
        cartId: p.cartId, currencyCode: "BRL", email: p.email,
        fulfillmentGroups: [{
          type: "SHIPPING", shopId: this.shopId, totalPrice: p.total,
          selectedFulfillmentMethodId: p.fulfillmentMethodId,
          data: { shippingAddress: address }, items: p.items,
        }],
      },
      payments: [payment],
      device,
    };
    if (p.recurrence) input.orderRecurrence = { createNewRecurringOrder: true, recurringItemsFrequencyId: p.recurrence.recurringItemsFrequencyId };

    const q = `mutation($i:PlaceOrderInput!){ placeOrder(input:$i){
      token orders{_id referenceId status summary{total{amount displayAmount}}
        recurringOrderId generatedNewRecurringOrder
        payments{method{name} status{status} captureErrorMessage
          data{__typename ... on UnboxPayPaymentData{qrCode paymentRecord redirectUrl numberOfInstallments}}}} }}`;
    const d = await this.gql<{ placeOrder: any }>(q, { i: input }, { timeoutMs: PLACE_ORDER_TIMEOUT_MS, mutation: true });
    return d.placeOrder;
  }

  /**
   * Acompanhar pedido pelo referenceId.
   * ⚠️ SEGURANÇA: com o token de LOJA, isto retorna QUALQUER pedido só pelo referenceId (validado
   * ao vivo) — referenceId é curto e adivinhável, e `orderByReferenceId` nem recebe token de posse.
   * NUNCA exponha esta chamada ao browser sem antes o BFF da loja verificar a POSSE do pedido:
   * compare o `token` devolvido pelo placeOrder (guardado em cookie httpOnly assinado) ou use o
   * token do cliente logado (`UnboxCustomerClient.order`).
   */
  async getOrder(referenceId: string): Promise<any> {
    // Seleção COMPLETA (quebra do total, envio, rastreio e status do pagamento) com volta para a
    // ENXUTA se a API recusar: ver withLeanSelection em ./pedido. Notas:
    //   · `OrderItem` tem `imageURLs` (objeto de tamanhos); a normalização devolve o `thumbnail`
    //     que o app lê.
    //   · `trackingUrl` não existe em Order, mas `fulfillmentGroups.tracking.url` existe
    //     (OrderTrackingData { code, url, event }).
    //   · fora displayStatus e payments.data, resolvedores que derrubam a consulta inteira.
    //   · `payments` sempre junto de `summary` (ver customer.ts, orders()).
    const selection = (address: string, rich: boolean) => `query($id:ID!){ orderByReferenceId(id:$id){
          _id referenceId status email${rich ? " createdAt" : ""}
          summary{total{amount displayAmount}${rich ? DETAILED_SUMMARY : ""}}
          payments{displayName mode processor isCaptured cardBrand captureErrorMessage amount{displayAmount}${rich ? " status{status}" : ""}}
          fulfillmentGroups{
            status type trackingCode
            ${rich ? SHIPPING_AND_TRACKING : ""}
            ${address}
            items{nodes{_id title variantTitle quantity ${ITEM_IMAGES} productSlug price{amount displayAmount} subtotal{displayAmount} productConfiguration{productId productVariantId}${rich ? ` ${KIT_ITEM}` : ""}}}
          }
          invoiceIssued dispatched delivered
          recurringOrderId } }`;

    const query = (rich: boolean) => withFulfillmentGroupAddress((address) =>
      this.gql<{ orderByReferenceId: any }>(selection(address, rich), { id: referenceId }));
    const d = await withLeanSelection("orderByReferenceId", () => query(true), () => query(false));
    return normalizeThumbnails(d.orderByReferenceId);
  }

  // -------------------------------------------------------- conta do cliente (OTP)
  // As três operações abaixo são de PRÉ-LOGIN: acontecem quando ainda não existe token de
  // cliente, então vão só com o token da LOJA no Authorization. O `x-customer-token` entra
  // depois, nas operações do cliente já autenticado (customer.ts). As duas primeiras são
  // protegidas por captcha do lado da Unbox, injetado na borda do gateway.

  /** Storefront pede OTP por e-mail. O captcha é injetado na borda do gateway. */
  async requestCustomerOtp(email: string): Promise<boolean> {
    const q = `mutation($i:CustomerOTPRequestInput!){ customerOTPRequest(input:$i){success} }`;
    const d = await this.gql<{ customerOTPRequest: { success: boolean } }>(q, { i: { email } }, { mutation: true });
    return d.customerOTPRequest.success;
  }

  /** Troca o OTP pelo token DO CLIENTE — é ele que vira o `x-customer-token` das chamadas da
   *  área do cliente (use-o no UnboxCustomerClient). */
  async customerSignIn(email: string, otp: string): Promise<{ accessToken: string; firstAccess: boolean }> {
    const q = `mutation($i:CustomerPasswordlessSignInInput){ customerPasswordlessSignIn(input:$i){
      accessToken idToken firstAccess newShopSignIn }}`;
    const d = await this.gql<{ customerPasswordlessSignIn: any }>(q, { i: { email, otp } }, { mutation: true });
    return { accessToken: d.customerPasswordlessSignIn.accessToken, firstAccess: d.customerPasswordlessSignIn.firstAccess };
  }

  async customerAccountExists(email: string): Promise<boolean> {
    const q = `query($i:HasCustomerAccountInput){ hasCustomerAccount(input:$i){result} }`;
    const d = await this.gql<{ hasCustomerAccount: { result: boolean } }>(q, { i: { email } });
    return d.hasCustomerAccount.result;
  }

  async getAddressByPostalCode(postalCode: string): Promise<any> {
    const q = `query($i:getAddressByPostalCodeInput!){ getAddressByPostalCode(input:$i){
      address1 neighborhood city region cityCode }}`;
    const d = await this.gql<{ getAddressByPostalCode: any }>(q, { i: { postalCode: postalCode.replace(/\D/g, "") } });
    return d.getAddressByPostalCode;
  }

  // --------------------------------------------------------------- payment links
  /**
   * Cria um Payment Link hospedado pela Unbox (bom para WhatsApp / compartilhar carrinho).
   * ⚠️ Operação de loja (admin-ish) — rode sob demanda. Retorna o PaymentLink; a página pública
   * é montada via getPublicPaymentLink(paymentLinkId).
   *
   * Os itens do Payment Link são PRODUTOS VIRTUAIS (`PaymentLinkItemInput`): título, quantidade e
   * preço são do link, e o vínculo com o catálogo, quando existe, é por código de ERP. Não é o
   * mesmo formato de um item de carrinho (productId/productVariantId).
   */
  async createPaymentLink(input: {
    title: string;
    items: PaymentLinkItemInput[];
    description?: string;
    constraints?: PaymentLinkConstraints;
    customerData?: Record<string, { value: string; editable: boolean }>;
  }): Promise<any> {
    const q = `mutation($i:CreatePaymentLinkInput!){ createPaymentLink(input:$i){
      _id referenceId status constraints{expirationDate usageLimit} }}`;
    const d = await this.gql<{ createPaymentLink: any }>(q, { i: {
      title: input.title,
      description: input.description,
      items: input.items,
      constraints: input.constraints,
      metadata: input.customerData ? { customerData: input.customerData } : undefined,
    } }, { mutation: true });
    return d.createPaymentLink;
  }

  /** Lê um payment link público (para montar a página de pagamento). discountCode é aplicado aqui. */
  async getPublicPaymentLink(paymentLinkId: string, discountCode?: string): Promise<any> {
    const q = `query($id:ID!,$discountCode:String){ publicPaymentLink(paymentLinkId:$id,discountCode:$discountCode){
      _id referenceId status }}`;
    const d = await this.gql<{ publicPaymentLink: any }>(q, { id: paymentLinkId, discountCode });
    return d.publicPaymentLink;
  }

  /** Cria um carrinho real a partir de um cart template (campanhas / "compre de novo").
   *  `CreateCartByTemplateInput` declara `shopId: ID!` explicitamente — por isso ele vai. */
  async createCartByTemplate(cartTemplateId: string): Promise<CartResult> {
    const q = `mutation($i:CreateCartByTemplateInput!){ createCartByTemplate(input:$i){
      token cart{ _id totalItemQuantity checkout{summary{total{amount displayAmount}}} } }}`;
    const d = await this.gql<{ createCartByTemplate: any }>(q, { i: { shopId: this.shopId, cartTemplateId } }, { mutation: true });
    const r = d.createCartByTemplate;
    return { cartId: r.cart._id, cartToken: r.token, cart: r.cart };
  }

  // -------------------------------------------------------------------- webhooks
  /** ⚠️ EFEITO REAL: cria uma assinatura de webhook na loja. Rode sob demanda (script). */
  async subscribeWebhook(eventType: string, endpoint: string): Promise<any> {
    const q = `mutation($i:SubscribeToWebhookInput){ subscribeToWebhook(input:$i){
      _id eventType endpoint secret createdAt }}`;
    const d = await this.gql<{ subscribeToWebhook: any }>(q, { i: { eventType, endpoint } }, { mutation: true });
    return d.subscribeToWebhook;
  }

  // ------------------------------------------------------------------ inventário
  /** Inventário de uma variante (simpleInventory). */
  async getSimpleInventory(productId: string, productVariantId: string): Promise<SimpleInventoryInfo | null> {
    const q = `query($pc:ProductConfigurationInput!){ simpleInventory(productConfiguration:$pc){
      _id canBackorder inventoryInStock inventoryReserved isEnabled lowInventoryWarningThreshold
      productConfiguration{productId productVariantId} }}`;
    const d = await this.gql<{ simpleInventory: SimpleInventoryInfo | null }>(q, { pc: { productId, productVariantId } });
    return d.simpleInventory ?? null;
  }
}
