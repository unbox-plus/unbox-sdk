# @unbox-plus/sdk

A camada de comunicação com a **API de parceiros da Unbox** (`partners.unbox.com.br/graphql`),
em um pacote só: catálogo, carrinho, checkout, `placeOrder`, pedido, área do cliente,
assinaturas, cupons, CEP, OTP, inventário, payment links e webhooks.

Sem dependências de runtime. Sem `next`, sem `react`: o pacote fala com a Unbox, e quem decide o
que é rota, o que é cache e o que é componente é a loja.

## Por que ele existe

Até a v0.24 do [`@unbox-plus/cli`](https://github.com/unbox-plus/unbox-cli) esse código vivia
dentro do template, em `lib/unbox/*.ts`, e era **copiado** para cada loja gerada. Consequência:
toda correção na integração, inclusive as de segurança e as de cobrança, exigia substituir
arquivo a arquivo em cada loja no ar, uma por uma, e descobrir quais lojas estavam atrás.

Com o SDK à parte, atualizar a integração é:

```bash
npm install @unbox-plus/sdk@latest
```

Nenhum arquivo da loja muda.

## Instalação

```bash
npm install @unbox-plus/sdk
```

Node >= 20.11 (usa `fetch` nativo). Funciona em Node, no runtime serverless da Vercel e no Edge
Runtime; a verificação de webhook (`node:crypto`) é a única parte que exige Node.

## Uso

```ts
import { connectUnboxStore } from "@unbox-plus/sdk";

// Uma instância por processo: um signIn, o token da loja em cache, re-signin quando vence.
export const unbox = connectUnboxStore(() => ({
  partnerApiKey: process.env.UNBOX_PARTNER_API_KEY!, // do PARCEIRO, vale para todas as lojas dele
  user: process.env.UNBOX_USER!,                     // QUAL loja é o user/senha que diz
  pass: process.env.UNBOX_PASS!,
}));

// A vitrine
const catalogo = await unbox.withStoreClient((c) => c.getCatalog({ first: 24 }));
const produto = await unbox.withStoreClient((c) => c.getProductBySlug("camiseta-preta"));

// O carrinho
const { cartId, cartToken } = await unbox.withStoreClient((c) =>
  c.createCart([{ productId, productVariantId, price, quantity: 1 }]),
);
```

As credenciais podem entrar como objeto ou como **função**. Como função, são lidas no primeiro
uso e não no import — é o que permite um `next build` sem ambiente configurado.

`credentialsFromEnv()` monta o objeto a partir das variáveis padrão (`UNBOX_PARTNER_API_KEY`,
`UNBOX_USER`, `UNBOX_PASS`, `UNBOX_SHOP_ID`, `UNBOX_SHOP_SLUG`,
`UNBOX_PARTNER_GRAPHQL_URL`), e `hasUnboxCredentials(creds)` diz se as três obrigatórias estão
lá — é a régua do "modo mockup" (loja de pé, sem nenhuma chamada à Unbox).

### ⚠️ Server-only

A api key do **parceiro** e o token da **loja** passam por aqui. A api key vale para todas as
lojas do parceiro, e o token de loja lê **qualquer** pedido dela só pelo `referenceId`.
Instanciar `UnboxClient` no navegador entrega as duas ao visitante.

O que pode ir ao navegador com segurança é texto: `friendlyError`, `cartEventLabel` e os rótulos
de status. Eles estão no mesmo índice, e a árvore de exports é lateral-efeito-zero
(`sideEffects: false`), então um bundler moderno leva só o rótulo que você importou.

### Os três cabeçalhos

Toda chamada passa por um endpoint só, e é o cabeçalho que diz quem é quem:

| Cabeçalho | O que leva | Quando |
|---|---|---|
| `x-api-key` | a api key do **parceiro** | sempre |
| `Authorization` | o token da **loja** (o do `signIn`) | sempre, depois do signIn |
| `x-customer-token` | o token do **cliente final** | só na área do cliente |

É de `Authorization` que o gateway extrai o `shopId`, e é por isso que **nenhuma operação manda
shopId**. As duas exceções são campos que o próprio schema declara: o `shopId` de cada
`fulfillmentGroup` no `placeOrder` e o de `CreateCartByTemplateInput`.

## O que tem dentro

### `connectUnboxStore(credentials, { tokenStore? })`

| Método | Para |
|---|---|
| `withStoreClient(fn)` | roda `fn` com o client de loja e repete **uma vez**, com token novo, só se a recusa for de sessão: `Unauthorized - No authenticated user`, `UNAUTHENTICATED` ou HTTP 401. Recusa da operação (cupom vencido, cartão recusado, token de cartão) sobe sem repetir, e é isso que impede um `placeOrder` cobrado duas vezes |
| `getStoreClient()` | o client cru, já autenticado |
| `getShopContext()` | `{ shopId, shopSlug }` resolvidos (credencial explícita ganha; senão sai do claim do token) |
| `getCustomerClient(token)` | client da área do cliente; `null` se o token estiver ausente ou vencido |
| `loadAllCatalogItems(opts?)` | o catálogo inteiro, paginado por offset (sitemap, llms.txt) |
| `hasCredentials` | as três credenciais estão preenchidas? |
| `invalidateToken()` | descarta o token em cache |

**Não faça `signIn` por request.** O token da loja vale ~24h e o signIn é a chamada mais lenta da
API; o cache renova com 1h de folga e deduplica as chamadas concorrentes (dez páginas pedindo
token no mesmo instante fazem um signIn, não dez).

Em serverless o cache é por lambda: um signIn por lambda fria. Para compartilhar entre elas,
passe um `tokenStore` (Vercel KV, Edge Config, Redis) — é o único ponto que muda:

```ts
connectUnboxStore(credentials, {
  tokenStore: {
    read: () => kv.get("unbox:token"),
    write: (t) => kv.set("unbox:token", t),
  },
});
```

**`authScheme`.** Sem ele, o client mede o formato do `Authorization` que o gateway aceita (token
puro ou `Bearer`) e memoriza para o processo: antes da primeira mutação faz uma consulta leve
(`shopBySlug`), e uma consulta recusada por auth é repetida no outro formato. Com
`authScheme: "raw"` (ou `"bearer"`), o header sai sempre naquele formato, sem a consulta extra, sem
repetição e sem tocar no formato memorizado. É o que serve a uma ferramenta de linha de comando
com conta restrita, que não pode depender do `shopBySlug` nem aceitar `Bearer`:

```ts
connectUnboxStore({ ...credentialsFromEnv(env), authScheme: "raw" });
```

**`maxRequestsPerSecond` e `maxQueueWaitMs`.** A API de parceiros limita as chamadas **por api key**
(600 por minuto, janela móvel). A chave é do parceiro, então um `next build` que estoura o limite
bloqueia também as lojas dele que estão no ar. `maxRequestsPerSecond` é um teto por **processo** e
por api key: as chamadas saem em fila, espaçadas `ceil(1000/n) + 2` ms entre uma saída e a próxima.
Toda requisição conta: o `signIn`, a consulta, a mutação e cada tentativa de formato do
`Authorization`. Todas as instâncias do processo dividem a mesma fila, e aceita fração (`0.5` = uma
a cada ~2 s). Sem o campo, ou com valor ≤ 0, não há fila, como antes.

`maxQueueWaitMs` (padrão 20000) é a espera máxima na fila. Se a espera prevista já passa disso, ou se
o prazo vence com a chamada na fila, ela lança `UnboxError` com `code` `UNBOX_QUEUE_TIMEOUT` sem
enviar nada. O prazo do `timeoutMs` só começa quando a chamada sai da fila.

```ts
// num build com 4 workers e um teto total de 8 chamadas/s
connectUnboxStore({ ...credentialsFromEnv(env), authScheme: "raw", maxRequestsPerSecond: 2 });
```

**Rastreio (`UNBOX_TRACE_CALLS`).** Com a variável de ambiente apontando para um arquivo, cada
requisição HTTP que sai acrescenta uma linha JSON:

```json
{"t":1765720000000,"pid":4242,"op":"shopBySlug","kind":"query","status":200,"code":null,"ms":183}
```

- `t`: instante do envio, em epoch ms. É o relógio de parede, que pode saltar; para medir intervalos
  finos, compare com cuidado.
- `op`: o primeiro campo da operação, ou `signIn`.
- `kind`: `query`, `mutation` ou `signIn`.
- `status`: o status HTTP; `0` em timeout ou falha de rede.
- `code`: o código do erro, ou `null`.
- `ms`: a duração, sem o tempo na fila.

A escrita é síncrona e em append, então vários processos (os workers do build) podem dividir o mesmo
arquivo. Nunca entram token, api key, variáveis da operação nem corpo da resposta. Uma chamada
barrada pelo bloqueio (ver `UNBOX_RATE_LIMITED`) não vai à rede e não gera linha. O rastreio exige
Node ≥ 20.16 (`process.getBuiltinModule`); abaixo disso fica desligado, com um aviso. Sem a variável,
nada é feito.

### `UnboxClient` — operações de loja

- **Catálogo**: `getCatalog`, `getProductBySlug`, `getProductById`, `getProductsByIds`, `getProductKit`, `getSubscribableCatalog`, `getTags`, `getSimpleInventory`
- **Loja**: `getShop`, `getPaymentMethods`, `listDiscountCodes`, `findDiscountIdByCode`
- **Carrinho**: `createCart`, `addCartItems`, `updateItemQuantity`, `removeCartItems`, `getCart`,
  `setEmailOnCart`, `setCartRecurringFrequency`, `applyDiscount`, `removeDiscount`, `createCartByTemplate`
- **Entrega**: `setShippingAddress`, `getFulfillmentGroupIds`, `quoteShipping`, `selectShipping`,
  `quoteShippingForProduct`, `getAddressByPostalCode`
- **Checkout**: `getInstallments`, `buildOrderItems`, `placeOrder`, `getOrder`
- **Conta (pré-login)**: `requestCustomerOtp`, `customerSignIn`, `customerAccountExists`
- **Payment links**: `createPaymentLink`, `getPublicPaymentLink`
- **Webhooks**: `subscribeWebhook`
- **Cru**: `gql(query, variables, opts)` para o que não tem método

#### Assinatura: onde mora a frequência

Item de assinatura é `isRecurring: true` no `createCart`/`addCartItems`, mas a frequência não cabe
nesses inputs. Ela vai em dois lugares, e os dois são necessários:

- **No carrinho**, com `setCartRecurringFrequency(cartId, cartToken, frequencyId)` logo depois do
  create/add. É dali que o checkout hospedado da Unbox lê a frequência; sem isso ele abre a
  assinatura como "Frequência: Não selecionada". `null` limpa o campo (o carrinho deixou de ter item
  recorrente). O servidor não confere o id contra `allowedFrequencies`: mande só um que veio de lá.
- **No `placeOrder`**, em `recurrence.recurringItemsFrequencyId`, quando o checkout é o da loja.
  Sem ele o pedido sai como compra avulsa, sem erro.

`getCart` devolve `recurringItemsFrequencyId` para conferir o que está gravado.

### `UnboxCustomerClient` — a área do cliente

Duas identidades na mesma requisição: a loja no `Authorization`, o cliente no
`x-customer-token`. Por isso ele carrega um `UnboxClient` de loja já autenticado — sem o token da
loja não há contexto de loja, sem o do cliente não há conta.

`me`, `updateAccount`, `orders`, `order`, `subscriptions`, `subscription`, `subscriptionCycles`,
`pause`, `skipNextCycle`, `cancel`, `updateItems`, `updateCard`, `updateAddress`,
`addressBooks`, `upsertAddress`, `deleteAddresses`, `purchasedProducts`.

#### Kits

Kit é o produto em que o cliente escolhe sabores até completar uma cota.

- `getProductsByIds` devolve `productType` (`"KIT"` para kits), `requiredPicksPerGroup` (a cota),
  `kitGroupDescription` e `relatedInfo { title highlightLabel showUnitPrice }`. O `getCatalog` não
  pede esses campos.
- `getProductKit(productId)` devolve o `ProductKit` com `kitComponents` (os sabores possíveis:
  `productId`, `productVariantId`, `label`, `price`...), ou `null` se o id não existe.
- O item da assinatura (`subscription()`) traz `productKitId` e `productKitItemsConfigurations`
  (`null` fora de kit). Para editar, passe os dois em `updateItems` (sem `productId`/`variantId`):

```ts
await customer.updateItems(recurringOrderId, [{
  productKitId, quantity: 1,
  productKitItemsConfigurations: [{ productId: a, productVariantId: va, quantity: 2 }],
}]);
```

O `updateItems` envia o item de kit só com o kit e os sabores (sem `productId`/`variantId`), que é o
formato que o backend aceita. Por isso o item de kit da assinatura volta de `subscription()` com
`productId` e `variantId` nulos: o produto do kit é o `productKitId`.

Página de kit (PDP) e carrinho:

- `getProductBySlug` devolve `group.linkedProducts` (as outras opções do bundle). `kitOptions(produto)`
  monta o seletor (vinculados + o atual, do mais barato ao mais caro); trocar de opção é navegar para o
  `slug` dela. `groupKitsByTitle` reúne kits de mesmo título numa listagem. Cada opção traz o preço
  (`catalog.pricing[0]`, com `minCompareAtPrice` para o "de"), o preço por unidade
  (`catalog.pricingPerUnit[0]` com `catalog.unitPriceLabel`) e a descrição (`catalog.kitGroupDescription`).
- Os sabores vêm de `getProductKit(id).kitComponents`. Confira a escolha com `kitPicksProblem(picks, cota)`
  antes de enviar: a API recusa cota errada com `MISSING_ITEMS_ERROR`, sem dizer o motivo.
- No carrinho o kit vai sem `productId`/`productVariantId`, e o `price` é o do kit:

```ts
await client.createCart([{
  kit: { productKitId, picks: [{ productId: a, productVariantId: va, quantity: 2 }] },
  price: kitPrice, quantity: 1,
}]);
```

  Os itens do carrinho e do pedido trazem `kitItemConfigurations` (`null` fora de kit).
  `buildOrderItems` já repassa o kit ao `placeOrder`.
- `fetchKitTemplate(product.publishedUrl)` lê `kitDisplay` e `relatedKits` do template publicado (`null`
  se falhar). Use o `publishedUrl` só para ler, nunca como canonical.

### Feedback ao cliente final (PT-BR)

- `friendlyError(err)` — o código do erro (`DISCOUNT_EXPIRED_ERROR`, o corpo OAuth do login por
  código) vira frase que a pessoa entende. O bloqueio da API (`UNBOX_RATE_LIMITED`) e a fila
  estourada (`UNBOX_QUEUE_TIMEOUT`) têm texto próprio, também exportado em `RATE_LIMIT_MESSAGES`.
- `invalidAddressMessage(err)` — a Unbox diz QUAL campo do endereço recusou
  (`invalidAddressFields`); isto traduz o nome técnico para o nome do campo no formulário.
- `cartEventLabel(type)` — os `cartEvents` (brinde ganho, cupom removido).
- `orderStatusLabel`, `paymentStatusLabel`, `paymentSeal`, `fulfillmentStatusLabel`,
  `fulfillmentTypeLabel`, `trackingStatusLabel`, `subscriptionStatusLabel` — status cru
  (`"SHIPPING · new"`) não é texto para cliente. Cada um devolve o valor original quando ainda
  não conhece o status: novidade da API aparece crua, mas aparece.

### Erros para quem integra

Toda falha da API sai como `UnboxError`, com `message` e `errors[]` (o que o GraphQL devolveu).

- **`err.code`** — `errors[0].extensions.code`, senão `errors[0].errorType`; `"TIMEOUT"` no
  timeout; `HTTP_<status>` quando o gateway respondeu HTTP de erro sem `errors[]`. Sem nenhum
  deles, `undefined`, e aí o que resta é a `message`.
- **HTTP de erro sem `errors[]`** (403 `{"message":"Forbidden"}` de api key errada, HTML de 502)
  lança `UnboxError` com `code` `HTTP_<status>` e `message` `HTTP <status>: <início do corpo>`.
  Até a 0.3.0, o `gql()` devolvia `undefined` em silêncio nesse caso. O `errors[0].message` fica só
  `HTTP <status>`, sem o corpo, para um texto qualquer na página de erro não ser lido como token
  vencido e repetir a chamada.
- **Erro do `signIn`** começa sempre com `signIn: ` (`signIn: Incorrect username or password.`,
  `signIn: HTTP 502: ...`): é assim que se separa falha de login de falha da operação. Timeout do
  `signIn` é `UNBOX_TIMEOUT`, como no resto.
- **`isMissingPermissionError(err)`** — a sessão é válida, mas a conta não pode fazer aquela
  operação (`Unauthorized - Missing required permissions`). Renovar o token não resolve; é pedir a
  liberação. **Não confundir com `isSessionError`**, que casa "unauthorized" de forma ampla e casa
  esta recusa também: use `isSessionError` para decidir "mandar para o login" na área do cliente, e
  `isMissingPermissionError` para separar permissão de sessão.
- **`isUnboxTimeout(err)`** — sem resposta no prazo. Em leitura, tente de novo; em `placeOrder`,
  **não**: o pedido pode ter nascido.
- **`isRateLimited(err)` / `code` `UNBOX_RATE_LIMITED`** — a API de parceiros bloqueou a api key
  por excesso de chamadas: um 403 do WAF, por ~1 min, que vale para todas as lojas do parceiro. O
  SDK lança na hora, sem esperar e sem tentar de novo. O erro mantém a mensagem original
  (`403 Forbidden`, `signIn: 403 Forbidden`).

  Depois do primeiro bloqueio, o processo fecha um portão por 60 s (fixo, sem opção para mudar nem
  desligar). Toda chamada com a mesma chave
  lança `UNBOX_RATE_LIMITED` sem ir à rede, porque as chamadas bloqueadas também podem contar e
  esticar o bloqueio. Quem estava na fila do `maxRequestsPerSecond` também cai. **Não repita**: no
  build, deixe a página falhar ou use o dado de reserva; em produção, mostre o erro.

  O bloqueio é reconhecido assim: status 403, e (`errorType` com `WAF`, ou mensagem exatamente
  `403 Forbidden`, ou corpo que não é JSON). Um 403 de autorização do GraphQL (`Unauthorized...`)
  não é bloqueio, e o 403 `{"message":"Forbidden"}` da api key errada continua `HTTP_403`.
- **`UNBOX_QUEUE_TIMEOUT`** — a chamada esperaria na fila do `maxRequestsPerSecond` mais que
  `maxQueueWaitMs`. Nada foi enviado.
- **`gql(query, variables, { mutation: true })`** marca a operação como mutação, que nunca é
  repetida. O SDK também reconhece pelo texto (`mutation` no início), mas um comentário antes
  engana essa regra: quem chama `gql` com mutação própria deve passar a marca.

### Webhooks

```ts
import { parseUnboxWebhook } from "@unbox-plus/sdk/webhooks";

const evt = await parseUnboxWebhook(req, process.env.UNBOX_WEBHOOK_SECRET!.split(","));
if (evt.type === "PING") return new Response("ok");
```

Subpath próprio porque usa `node:crypto`: um builtin do Node no bundle do navegador derruba o
build, e a tradução de erro (que a loja usa no cliente) está no índice principal.

`verifyUnboxWebhook(rawBody, signature, secret)` aceita **lista** de secrets — cada assinatura de
webhook tem o seu, e uma loja com `ORDER_CREATED` e `ORDER_STATUS_UPDATE` tem dois. Passe o corpo
**cru**: re-serializar o JSON antes muda a assinatura.

### JWT da loja

`decodeJwtClaims`, `isJwtExpired`, `shopClaimsFromToken`, `SHOP_ID_CLAIM`, `SHOP_SLUG_CLAIM`.
Leem, não validam — quem valida é o gateway, a cada chamada. Sem `Buffer`, para rodarem também
no Edge Runtime.

## O que o SDK não faz

De propósito, porque é decisão da loja e não da API:

- **cache de página/dados** (`unstable_cache`, ISR, tags de revalidação);
- **shaping para a tela** (formatar dinheiro, montar a linha do tempo do rastreio);
- **cookies e sessão** (o cookie httpOnly do cliente, o cookie assinado de posse do pedido);
- **rate-limit e locks** do BFF;
- **verificação de posse do pedido** — `getOrder(referenceId)` com token de loja devolve
  **qualquer** pedido. Quem checa posse é a loja, antes de chamar.

## Peculiaridades do gateway, medidas ao vivo

Estão escritas no código, ao lado de cada chamada. As que mais custaram:

- **Argumento opcional não aceita `null`.** A query é montada só com os args presentes.
- **Union exige `__typename`** na seleção, ou o servidor não resolve o tipo.
- **Uma seleção a mais derruba a resposta INTEIRA**, não o campo (`displayStatus`,
  `totalItemQuantity`, `payments.amount.amount`). Por isso as consultas de pedido tentam a
  seleção rica e caem para a enxuta (`withLeanSelection`): perder o histórico de rastreio é
  aceitável, o cliente não ver o pedido que pagou não é.
- **`summary` só volta quando a consulta pede `payments`** (o resolver lê `payments[0].summary`).
  Pedir o total sem pedir o pagamento é GraphQL válido que devolve a lista vazia.
- **`payments.data` é `AWSJSON` assimétrico**: na entrada espera a string já serializada, na
  saída devolve objeto.
- **`placeOrder` tem prazo próprio (90s) e erro próprio (`UNBOX_TIMEOUT`).** Abortar no cliente
  não aborta no servidor: o pedido pode nascer depois que a loja desistiu. Nunca trate timeout de
  `placeOrder` como "tente de novo" — é a cobrança dupla.
- **Mutação nunca repete por erro de auth.** "not authorized" também é o que a adquirente
  responde num cartão recusado.
- **O limite é por api key, e o bloqueio é um 403.** A regra do WAF na frente do gateway conta
  600 requisições em 60 s por `x-api-key` e bloqueia por ~1 min, sem `Retry-After`. Ver
  `UNBOX_RATE_LIMITED` e `maxRequestsPerSecond`.
- **`Authorization` aceita token puro e `Bearer`.** A doc pública diz só puro. Sem `authScheme`,
  o client mede e memoriza; com ele, o formato é fixo.
- **Produto oculto no painel não entra em vitrine.** `catalogItems` não filtra visibilidade; o
  filtro está no ponto por onde todo catálogo passa, e desconta o `totalCount`.
- **O preço final vem sempre do catálogo.** O servidor sobrescreve o preço enviado, e
  `incorrectPriceFailures` vem vazio na prática.
- **`catalogItemProductById` não existe** na API de parceiros; o equivalente é
  `catalogItems(productIdsOrERPCodes: [id], first: 1)`.

## Migrar uma loja que tem `lib/unbox/` internalizado

Lojas geradas pelo CLI até a v0.24 têm a cópia dentro de `lib/unbox/`. Para passar ao pacote:

1. `npm install @unbox-plus/sdk`
2. Apague `lib/unbox/client.ts`, `customer.ts`, `types.ts`, `errors.ts`, `pedido.ts`,
   `webhooks.ts` e `index.ts`.
3. Troque `lib/unbox/store.ts` por um `lib/unbox.ts` que só amarra o ambiente ao pacote
   (o template do CLI tem o arquivo pronto, com `import "server-only"` na primeira linha).
4. Reaponte os imports: `@/lib/unbox/{client,types,errors,customer}` → `@unbox-plus/sdk`,
   `@/lib/unbox/webhooks` → `@unbox-plus/sdk/webhooks`, `@/lib/unbox/store` → `@/lib/unbox`.
5. `lib/config.ts`: `hasUnboxCredentials`, `decodeJwtClaims` e os dois `SHOP_*_CLAIM` saem de lá
   e passam a vir do pacote.
6. `npm run typecheck && npm run build`.

## Desenvolvimento

```bash
npm install
npm run build       # tsc → dist/ (ESM + .d.ts)
npm run typecheck
node tools/check-errors.mjs   # auth e erros contra o dist/, com fetch falso (depois do build)
```

Para testar contra uma loja antes de publicar, aponte o `package.json` dela para o caminho local:

```bash
npm install ../unbox-sdk   # grava file:../unbox-sdk; troque de volta antes de commitar
```

## Versionamento

Semver, com a convenção do `0.x`: `^0.1.0` aceita `0.1.x` e recusa `0.2.0`. Mudança de contrato
sobe a minor, e a loja escolhe quando entrar nela; correção sobe a patch e chega com
`npm update`.

## Licença

Proprietária. Veja [LICENSE.md](./LICENSE.md).
