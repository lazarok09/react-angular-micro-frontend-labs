# Lab: Task Board Angular moderno

**Objetivo:** um board de tarefas enxuto que force standalone, signals, router, HTTP, forms e optimistic UI. Sem NgRx, sem design system, sem monólito.

**Stack mínima:** Angular 19+ (ou a LTS atual com signals estáveis), standalone only, `provideHttpClient`, router funcional.

**Fora de escopo:** SSR, PWA, i18n, microfrontends, state library, autenticação real.

---

## Mapa conceito → onde aparece

| Conceito | Onde cobrir |
|---|---|
| Standalone components / pipes | Tudo; zero `NgModule` |
| `inject()` | Auth, HTTP, router, services |
| `input()` / `output()` / `model()` | Card, filtros, paginação |
| Signals + `computed` | Lista, filtros, loading, user |
| `effect` (com parcimônia) | Sync URL ↔ filtros, toast de erro |
| Control flow `@if` `@for` `@empty` | Board, empty state, auth shell |
| `@defer` | Painel de detalhe ou stats |
| Router `loadComponent` | Login, board, detalhe |
| Functional guard / interceptor | `authGuard`, `authInterceptor` |
| Reactive forms (ou signal forms) | Login + criar/editar task |
| HttpClient + paginação | `GET /tasks?page=&q=&status=` |
| Optimistic UI | Toggle done / delete / move |
| `OnPush` (default em standalone moderno) | Todos os componentes |
| Error / empty / loading states | Board e detalhe |

---

## Requisitos funcionais

### 1. Auth fake

- Tela de login com email/senha.
- Qualquer credencial válida no form → grava token fake em `localStorage` (ou `sessionStorage`).
- Rotas do board protegidas.
- Logout limpa token e redireciona.

### 2. Board

- Lista de tasks da API (json-server, MSW ou API mock).
- Campos: `id`, `title`, `status` (`todo` \| `doing` \| `done`), `priority`, `updatedAt`.
- Filtros: texto, status, priority. Combináveis.
- Paginação server-side (`page`, `pageSize`, `total`).
- Criar task no board.
- Marcar done / desfazer com **optimistic UI** (UI atualiza antes da resposta; rollback se falhar).
- Delete com optimistic UI + confirmação simples.
- Clique abre **detalhe** (rota filha ou rota irmã).

### 3. Detalhe

- Editar título/status/priority.
- Carrega sob demanda (`@defer` ou `loadComponent`).
- Volta pro board preservando filtros na URL.

### 4. URL como fonte de verdade dos filtros

- `?q=&status=&priority=&page=`
- Refresh mantém o estado visível.

---

## Etapas (o que codar × o que se espera ver)

### Etapa 0 — Skeleton

**Codar:** app standalone, rotas vazias, `provideHttpClient`, layout shell (header com slot de user).

**Cobrir:** bootstrap standalone, `ApplicationConfig`, `provideRouter`.

**Pronto quando:**

- `ng serve` sobe sem `NgModule`.
- Rotas `/login` e `/board` existem (mesmo que placeholder).
- Nenhum `constructor(private ...)` — só `inject()` a partir daqui.

---

### Etapa 1 — Auth fake

**Codar:** `LoginPage`, `AuthService` (signal `user` / `token`), `authGuard`, `authInterceptor` (header `Authorization: Bearer fake`).

**Cobrir:** forms, guard funcional, interceptor funcional, signals de sessão, `@if` no header.

**Pronto quando:**

- Form inválido não submete; mensagens claras.
- Login → navega pra `/board`.
- Acessar `/board` sem token → `/login`.
- Request HTTP (mesmo um ping) leva o Bearer.
- Logout zera signal + storage.

**Auto-check:** o guard lê o signal/token e retorna `true` ou `UrlTree` pro login.

---

### Etapa 2 — Modelo + API + service com signals

**Codar:** `Task` type, `TasksApi` (só HTTP), `TasksStore` ou facade com signals: `tasks`, `total`, `loading`, `error`, `filters`.

**Cobrir:** `HttpClient`, tipagem, `computed` (ex.: `hasResults`, `pageCount`), separação API vs estado.

**Pronto quando:**

- `load()` preenche signals a partir de `GET /tasks`.
- `loading` true durante o request; `error` preenchido em falha.
- Componente de board **não** chama HttpClient direto.

**Auto-check:** componente fala com store; store fala com API.

---

### Etapa 3 — Board + filtros + paginação

**Codar:** `BoardPage`, `TaskFilters`, `TaskCard`, `Pager`. Filtros ligados à query string.

**Cobrir:** `input()`/`output()`, `@for` + `track`, `@empty`, `computed` da lista da página atual.

Filtros são **server-side**: o `computed` reflete o estado da página atual, não refiltra o dataset inteiro no client.

**Pronto quando:**

- Mudar filtro dispara novo GET com query params.
- URL atualiza; F5 restaura filtros.
- Pager mostra página atual / total; next/prev desabilitam nos limites.
- Empty state quando `total === 0`.
- Card usa `input()` tipado; não recebe o service inteiro.

**Auto-check:** filtros vivem na URL; o effect ou subscription de `queryParamMap` chama `store.load(filters)`.

---

### Etapa 4 — Optimistic UI

**Codar:** `toggleDone`, `remove`. UI muda na hora; API em seguida; rollback + toast/erro se 4xx/5xx/timeout.

**Cobrir:** atualização imutável de signal (`update`), rollback, estado `pendingIds` opcional (desabilita double-click).

**Pronto quando:**

- Toggle done não espera a rede pra pintar.
- Se a API falhar, o card volta ao estado anterior.
- Não aparece lista inconsistente (item sumindo e voltando sem regra).
- Há feedback visível de falha.

**Auto-check:** salva snapshot → patch local → request → em erro, restaura snapshot.

---

### Etapa 5 — Criar / editar + detalhe

**Codar:** form de create no board; rota `/board/:id` com `loadComponent`; edit form; `@defer` no bloco secundário (ex.: histórico fake ou painel lateral).

**Cobrir:** reactive forms (ou signal forms), route params via `input` bind / `toSignal`, `loadComponent`, `@defer (on viewport)` ou `on interaction`.

**Pronto quando:**

- Create adiciona na lista (otimista ou reload da página atual — documenta a escolha).
- Detalhe carrega a task; 404 mostra estado próprio.
- Salvar edit navega de volta ou atualiza in place.
- Chunk do detalhe não vai no bundle inicial do board (confere no Network em lazy).

---

### Etapa 6 — Polimento de conceitos modernos

**Codar:** checklist final, sem feature nova grande.

**Cobrir / provar:**

- Zero `NgModule`, zero `*ngIf`/`*ngFor` (só control flow novo).
- Zero `@Input()` decorator — usar `input()`.
- DI só com `inject()`.
- Pelo menos 1 `computed` não trivial (ex.: `canNext`, label do pager, contagem por status na página).
- `effect` só onde sincroniza efeito colateral (URL ↔ filtros ou title). Se não precisar, não force.
- Interceptor + guard testados manualmente (fluxo feliz e bloqueado).

**Pronto quando:** dá pra narrar em 2 min onde cada conceito está no código.

---

## Definição de pronto (DoD)

- Fluxo login → board filtrado → paginar → toggle otimista → detalhe → edit → logout.
- F5 no board com query string mantém a view.
- Falha simulada na API (DevTools offline ou mock 500) faz rollback no toggle.
- README curto (ou seção neste lab): como subir mock + app, e tabela “conceito → arquivo”.

---

## Perguntas de fechamento

Resposta em uma frase cada.

1. Por que o board não injeta `HttpClient`?
2. O que o guard retorna quando não há token?
3. Onde está o rollback do optimistic update?
4. Qual signal deriva de outros sem novo GET?
5. O que prova que o detalhe é lazy?

### Respostas esperadas

1. Pra isolar UI de IO; o store/API encapsula HTTP.
2. `false` ou `UrlTree` / redirect pro `/login`.
3. No `catch`/`error` do toggle, restaurando o snapshot do signal.
4. Ex.: `pageCount` ou `canNext` a partir de `total` + `page` + `pageSize`.
5. Network mostra chunk separado ao abrir `/board/:id`, ou o route usa `loadComponent`.

---

## Ordem de leitura (curta) antes de cada etapa

- E0–E1: Essentials + Routing + Forms em [angular.dev](https://angular.dev)
- E2–E3: HTTP client + Signals
- E4: fluxo snapshot/rollback (não tem página mágica; é o exercício)
- E5: Lazy loading routes + deferrable views

---

## Checklist de PR (por etapa)

- [ ] E0 Skeleton standalone + rotas + `inject()` only
- [ ] E1 Auth fake + guard + interceptor
- [ ] E2 Task model + API + store com signals
- [ ] E3 Board + filtros na URL + paginação server-side
- [ ] E4 Optimistic UI com rollback
- [ ] E5 Create/edit + detalhe lazy / `@defer`
- [ ] E6 Checklist moderno (sem `NgModule`, sem `*ngIf`/`*ngFor`, sem `@Input()`)
