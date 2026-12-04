# STATUS — Closy Delivery Agent

> Registro vivo. **Solo el Integrador lo escribe**, y lo hace al inicio (lock) y al final de cada corrida.
> Las corridas programadas leen este archivo **primero** para decidir qué hacer.

## Lock
```
LOCK: free
```
Formato cuando está tomado: `LOCK: run-<YYYYMMDD-HHmm> since <ISO-8601 -05:00>`.
Si existe un lock con menos de 110 minutos de antigüedad, la corrida nueva **no trabaja**: reporta "corrida anterior activa" y termina.
Un lock con más de 110 minutos se considera abandonado: se toma y se anota en el log.

## Ventana de ejecución
- Inicio: 2026-11-27 18:00 America/Bogota · Fin: 2026-11-29 06:00 America/Bogota (18 corridas, cada 2 h).
- Después del fin: la corrida no hace cambios, solo reporta "ventana cerrada".

## Entorno (verificado el 2026-11-27 por la sesión de planeación)
| Recurso | Estado | Cómo usarlo |
|---|---|---|
| Node 22 + pnpm 10 | ✅ | `pnpm install --frozen-lockfile` |
| Postgres 16 local | ✅ (docker **no** corre) | `pg_ctlcluster 16 main start`; rol/db: `su postgres -c "psql -c \"CREATE ROLE closy LOGIN SUPERUSER PASSWORD 'closy_dev_password';\" -c 'CREATE DATABASE closy_dev OWNER closy;'"` (ignorar "already exists"). `DATABASE_URL=postgresql://closy:closy_dev_password@localhost:5432/closy_dev` |
| Prisma engines (`binaries.prisma.sh`) | ✅ disponibles desde run-20261127-2008 (`pnpm db:generate` y `db push` funcionan) | Si vuelve a fallar: ver "Generar cliente" |
| Groq / Meta | ❌ sin credenciales y **no se usan** (Tier 3). Conectores MCP de Meta (Social Technologies y WhatsApp Business Tools) disponibles **solo** en la sesión de planeación del owner, no en las corridas | `FakeLlmProvider` / fakes de media + **Meta Sandbox** (S1.5) |

**Generar cliente (para tsc + unit), funciona sin engines:**
```bash
touch /tmp/fake-engine && chmod +x /tmp/fake-engine
PRISMA_SCHEMA_ENGINE_BINARY=/tmp/fake-engine PRISMA_QUERY_ENGINE_LIBRARY=/tmp/fake-engine \
PRISMA_ENGINES_CHECKSUM_IGNORE_MISSING=1 npx prisma generate --no-engine --schema=prisma/schema.prisma
```
**`.env` local para e2e (no se commitea):** copiar `apps/api/.env.example` a `apps/api/.env` y a `.env`, poner valores ficticios a las variables vacías (`sed -E 's/^([A-Z_]+)=$/\1=dummy-test-value/'`), borrar las líneas `R2_*` y `NODE_ENV=test`. **Exportar `DATABASE_URL` en el shell** antes de los e2e (los `delivery-*` lanzan `npx tsx prisma/seed-delivery.ts` como subproceso y sin la variable fallan 14 tests extra; `delivery.module.spec` unit también necesita el `.env`). Correr cada G-slice sobre una BD nueva (`DROP/CREATE DATABASE`, `prisma db push --skip-generate`) y con `--runInBand --forceExit` y un sequencer alfabético para que la lista de fallos sea comparable.
**E2E:** primero intenta `pnpm db:generate && pnpm db:push`. Si falla con 403 de `binaries.prisma.sh`, los e2e son `BLOCKED-ENV`: aplica la degradación de IMPLEMENTATION-PLAN §1 y anótalo en el log.

## Baseline (rama `dev` @ dcd6783, 2026-11-27)
- `tsc --noEmit` (api): ✅ 0 errores (con el cliente generado como arriba).
- Unit: 87/89 suites, 991/996 tests. **Fallos preexistentes (no son de esta vertical, no se arreglan salvo que bloqueen):**
  - `src/onboarding/onboarding.service.spec.ts`: 4 tests de `getProgress`/percentage
  - `src/persistence/repositories/outbox.repository.spec.ts`: `claimBatch › SKIP LOCKED`
- E2E (medido en run-20261127-2008, engines disponibles, BD nueva con `db push`, orden alfabético determinista): 9/27 suites, 164/288 tests, **121 fallos preexistentes** (limpieza con FK `categories_merchant_id_fkey`, `api_key` duplicada entre suites, FTS legacy `search_text_weighted` sin trigger/tsvector no deserializable). Con orden por defecto de jest los fallos varían (115–124) por contaminación entre suites. Comparación de G-slice: lista de tests fallidos idéntica a esta baseline.
- Al cierre de run-20261127-2008: unit 1621/1626 (mismos 5 fallos), e2e 199/323 (mismos 121 fallos + 35 tests nuevos de la vertical en verde), idéntico con `FEATURES_MODE=mvp` y con `FEATURES_MODE=dev DELIVERY_ENABLED=true`.

## Slices
| Slice | Track | Estado | PR | Commits | AC cubiertos | Notas |
|---|---|---|---|---|---|---|
| S1.1 | Integrador | MERGED | #138 | 6 | AC-01 (parcial), AC-02 (schema) | schema aditivo, flag, router, contratos, seed demo |
| S1.2 | B | MERGED | #141 | 7 | AC-02, AC-10/11/12 (base), AC-41 (función) | preset restaurante vacío (D-024) |
| S1.3 | C | MERGED | #140 | 4 | base AC-03/04/07 | generateWithTools, generateJson, FakeLlm, runToolLoop |
| S1.4 | A | MERGED | #142 | 10 | AC-34, AC-35 (parcial), AC-36, AC-37 (base), AC-38 a/b/e | WABA DTO (D-027), WHATSAPP_SANDBOX (D-028) |
| S1.5 | Integrador | MERGED | #139 | 7 | AC-38 a–d | Meta Sandbox + DEMO.md |
| S2.1 | A | MERGED | #144 | 6 | AC-05/06/07/09/39/40/42 (base) | matcher, menú, consultar_negocio, fallback parser |
| S2.2 | B | MERGED | #143 | 6 | AC-04, AC-08, AC-03/14 (parcial) | notas + extras en cart/checkout (D-031) |
| S2.3 | Integrador | MERGED | #145 | 9 | AC-03, 04, 05, 06, 07, 10, 22, 23, 33, 35, 39, 40, 41 | agente + handler + e2e delivery-order |
| S3.1 | A | MERGED | #147 | 5 | AC-11, AC-12, AC-32 (parcial) | CheckoutDraftStore, DeliveryQuoteService, fijar_entrega, cotizar_domicilio |
| S3.2 | B | MERGED | #148 | 5 | AC-10, AC-13, AC-24 (base) | fijar_pago, guard de horario, AmountLimitGuard |
| S3.4 | C | MERGED | #146 | 5 | AC-30 | registry + Noop/Fake + kit de contrato + PosOrderSink |
| S3.3 | Integrador | MERGED | #149 | 7 | AC-14, AC-15, AC-24, AC-30, AC-32, AC-37 | resumen/confirmar, comanda, ORDER_SINKS, e2e delivery-checkout |
| S4.1 | A | MERGED | #151 | 5 | AC-16, AC-34 (notifier), AC-20 (cableado) | lifecycle + notifier + delegación de comandos (D-042); e2e lifecycle en PR #154 (IN_REVIEW) |
| S4.2 | B | MERGED | #152 | 3 | AC-17, AC-18, AC-19 | estado/cancelar/repetir; e2e customer en PR #154 (IN_REVIEW) |
| S4.3 | C | MERGED | #150 | 4 | AC-20, AC-21 | ⚠️ criterio de facturable (§0.2) a revisar (D-041) |
| S5.0 | Integrador | MERGED | #153 | 4 | — (base de AC-26/27/31) | mergeado manualmente por el owner |
| S5.1 | A | MERGED | #156 | 3 | AC-25 | mergeado por el owner (28-nov) |
| S5.2 | B | MERGED | #155 | 3 | AC-26 | incluye fix DTO `audio.voice` (D-050); mergeado por el owner |
| S5.3 | C | MERGED | #157 | 5 + merge de S5.2 | AC-27, AC-31 | mergeado por el owner |
| S5.4 | C | MERGED | #159 | 7 | AC-28 | mergeado por el owner; ⚠️ D-054/D-055 |
| S5.5 | Integrador | MERGED | #158 | 3 | AC-29, AC-01 | T1–T3 en #158 (mergeado por el owner); T2 re-verificado sobre la rama integrada y T4 hecho en run-20261128-0809: PR #137 → dev **ready for review** con el checklist §7 (D-058) |

Estados: `TODO` · `IN_PROGRESS(run-id)` · `IN_REVIEW(PR#)` · `MERGED` · `BLOCKED-HUMAN(motivo)` · `BLOCKED-ENV(motivo)` · `CUT(P1 recortado)`

## App de prueba de Meta (para smoke tests manuales; las corridas NO la usan)
| Dato | Valor |
|---|---|
| App | **Closy-bot-qa** · App ID `1579465619796698` · modo desarrollo · el owner es admin |
| Portfolio | `927651103585574` ("Closy App") |
| Caso de uso | `WHATSAPP_BUSINESS_MESSAGING` configurado (número de prueba de Meta) |
| Webhook `whatsapp_business_account` | campos: `messages`, `account_update`, `message_template_status_update`, `template_category_update`, `phone_number_quality_update`, `message_template_quality_update` (los 4 últimos agregados el 2026-11-27 vía MCP Meta Social Technologies) |
| Callback | apunta a una URL ngrok antigua: hay que cambiarla a la URL pública vigente cuando se haga la prueba de humo |
| Secretos | App Secret, access token, WABA ID y Phone Number ID **no van en el repo**. El owner los carga como variables de entorno solo en su entorno local de prueba |

Las corridas programadas siguen usando **solo el Meta Sandbox (S1.5)**: no tienen ni deben tener credenciales reales. La prueba de humo contra Closy-bot-qa es manual y está en `DEMO.md` §"Prueba real con Closy-bot-qa" (la escribe S1.5-T4).

## Post-desarrollo (por cliente, NO lo hace el agente)
- [ ] Crear o vincular la app de Meta y el WABA del comercio (Embedded Signup existente, PR-13) y su número.
- [ ] Suscribir el webhook a los campos `messages`, `message_template_status_update`, `template_category_update` y `phone_number_quality_update`.
- [ ] Cargar `WHATSAPP_APP_SECRET`, `WHATSAPP_WEBHOOK_VERIFY_TOKEN`, `META_*` y `CHANNEL_CREDENTIALS_KEY` (una sola vez para la plataforma, no por cliente) en el entorno de producción. Los tokens de cada cliente los guarda el Embedded Signup, cifrados.
- [ ] `scripts/register-whatsapp-templates.ts --apply` en el WABA del comercio y esperar la aprobación de las 10 plantillas.
- [ ] Verificación del negocio, medio de pago en Meta y prueba de humo con un número real.
- [ ] `GROQ_API_KEY` real + revisar los modelos `DELIVERY_*_MODEL`.

## Bloqueos para el humano
- **Release listo: revisar y mergear el PR #137 (`feat/delivery-agent → dev`)**, que ya está en *ready for review*. El agente no lo mergea (Tier 3). Tiene el checklist §7 completo (AC → test), las decisiones Tier 2 y la deuda.
- Resuelto: el owner mergeó #154–#159 en orden el 28-nov (antes de run-20261128-0809). El bloqueo de `merge_pull_request` (D-052) ya no frena nada.
- Resuelto por #160 (D-060): el hallazgo legacy de `from` sin "+" frente a `merchant.whatsappNumber` quedó cubierto por la comparación de teléfonos solo por dígitos.
- Ventana cerrada tras run-20261129-0409: **desactivar la tarea programada "Closy bot"** (el agente no la modifica, Tier 3). Pendiente humano: merge de #161 (correr `docker build` antes) y de #137.

Revisar en el PR final (⚠️ Tier 2/criterio):
- D-041: criterio de "pedido facturable" usado por `reporte` (§0.2 no tiene campo de confirmación explícita; se usa `createdAt` y cancelación < 24 h).
- D-016: `db push` en producción pedirá `--accept-data-loss` por el unique nuevo de `cart_items` (superconjunto del anterior, no hay pérdida real).
- Deuda: **resuelta** el 29-nov (D-061): unit spec de `confirm.tools`, duplicados de `formatCop`/`paymentInstructions`/draft unificados y logs legacy sin texto del cliente.
- D-062 (B4, Graph API v27.0) y D-063 (B5, cifrado de `channels.credentials`, variable nueva `CHANNEL_CREDENTIALS_KEY`): revisar en el PR y hacer la prueba de humo con Closy-bot-qa.

## Log de corridas
| Run | Inicio | Fin | Slices tocados | Resultado | Siguiente |
|---|---|---|---|---|---|
| plan | 2026-11-27 16:40 | 2026-11-27 17:20 | docs | SPEC, PLAN, CONTRACTS, MASTER-PROMPT, CLAUDE.md · PR #137 (draft → dev) | Run 1: S1.1 |
| run-20261127-2008 | 2026-11-27 20:08 | 2026-11-27 21:26 | S1.1–S1.5, S2.1–S2.3, S3.1–S3.4, S4.1–S4.3 (15 slices, PR #138–#152) | ✅ F1–F4 MERGED. Lock previo (run-20261127-1801) abandonado >110 min. Engines Prisma disponibles → e2e reales; baseline e2e medida (121 fallos preexistentes) | Run siguiente: S5.0 (Integrador) → S5.1 ∥ S5.2 ∥ S5.3; pendientes e2e lifecycle/customer |
| run-20261127-2210 | 2026-11-27 22:10 | 2026-11-27 22:28 | S5.0 (T1-T4 completos, PR #153 abierto, no mergeado) | ⚠️ BLOCKED-HUMAN: `merge_pull_request` denegado por el clasificador de auto-mode del entorno (ver §Bloqueos). Entorno verificado contra baseline (tsc 0 errores, unit 1640/1645 mismos 5 fallos preexistentes + 19 nuevos en verde, engines Prisma disponibles, e2e sin regresión en `whatsapp-webhook*`/`delivery-*`/`whatsapp-onboarding`). No se arrancaron S5.1/S5.2/S5.3 (dependen del código de S5.0, que solo vive en la rama `da/S5.0-media-plumbing` hasta que se mergee #153) | Mergear #153 manualmente; luego S5.1 ∥ S5.2 ∥ S5.3 |
| run-20261128-0008 | 2026-11-28 00:08 | 2026-11-28 00:26 | S5.1, S5.2, S5.3 (subagentes en paralelo) + e2e de deuda F4 | 🔄 4 PRs IN_REVIEW (#154–#157) con G-slice verde: unit 1680/1685 (con S5.2+S5.3), e2e sin regresión (mismos 121 fallos) y lo mismo en modo mvp. #153 ya estaba mergeado por el owner. ⚠️ El merge sigue denegado por el entorno (D-052) | Merge humano de #154→#155→#156→#157; después S5.4 (P1) ∥ S5.5 (release) |
| run-20261128-0208 | 2026-11-28 02:08 | 2026-11-28 02:26 | S5.4 (subagente, apilado sobre #157), S5.5-T1/T3 (Integrador, apilado sobre #154) | 🔄 2 PRs nuevos IN_REVIEW (#158, #159) con G-slice verde: S5.5 unit 1640/1645 · e2e 206/330 · S5.4 unit 1707/1712 · e2e 214/338, mismos 121 fallos de la baseline e idéntico en modo mvp. Baseline de la rama re-medida: unit 1640/1645, e2e 199/323 (sin cambios). Merge aún denegado (D-052) | Merge humano #154→#155→#156→#157→#158→#159; luego S5.5-T2/T4 (verificación integrada + PR #137 a ready) |
| run-20261128-0408 | 2026-11-28 04:08 | 2026-11-28 04:30 | S5.5-T2 (integración en seco de #154–#159) | 🔄 Sin merges del owner desde la corrida anterior. La integración local de los 6 PRs no tiene conflictos; encontró y corrigió un e2e roto entre #158 y #159 (harness → `SEND_INTERACTIVE`, `38efbbd` en #158). Integrado: unit 1727/1732 · e2e 225/349, la misma lista de fallos que la baseline (feat @ f091752: 199/323), idéntico en modos mvp y dev+delivery. Merge denegado (D-052) | Merge humano #154→#155→#156→#157→#158→#159; luego S5.5-T4 (#137 a ready). Si no hay merges, la corrida de las 04:00 del 29-nov hace T4 igual (release) |
| run-20261128-0609 | 2026-11-28 06:09 | 2026-11-28 06:09 | ninguno (solo chequeo de estado) | ⏸️ Sin merges del owner y heads de #154–#159 sin cambios → nada que integrar y ningún slice desbloqueado. Un intento de merge de #154: denegado (D-052). No se re-corrieron tsc/unit/e2e porque el código es idéntico al verificado en run-0408 | Merge humano #154→#155→#156→#157→#158→#159; luego S5.5-T4 (#137 a ready). Si no hay merges, la corrida de las 04:00 del 29-nov hace T4 igual |
| run-20261128-0809 | 2026-11-28 08:09 | 2026-11-28 08:40 | S5.5-T2 (re-verificación integrada) + S5.5-T4 (release) | ✅ El owner mergeó #154–#159 → **21/21 slices MERGED**. Rama integrada @ 47d14d3: tsc 0 errores · unit 1727/1732 (mismos 5 fallos de la baseline) · e2e 225/349 con la misma lista de 121 fallos legacy, idéntica en modo mvp y en dev+delivery. Lint: 4 errores `no-explicit-any` legacy preexistentes (fuera de la vertical). PR #137 actualizado (checklist §7, Tier 2, deuda) y pasado a *ready for review*; no se mergea | Revisión humana y merge de #137. Las corridas siguientes de la ventana solo verifican que la rama siga verde (no quedan slices) |
| run-20261128-1008 | 2026-11-28 10:08 | 2026-11-28 10:12 | ninguno (solo chequeo de estado) | ⏸️ 21/21 MERGED y sin slices pendientes. Rama @ 500310e: el código es idéntico al verificado en run-0809 (desde 47d14d3 solo cambiaron STATUS/DECISIONS), `dev` sigue en dcd6783 (sin conflictos nuevos) y el PR #137 sigue *ready for review* sin reviews ni comentarios → no se re-corrieron tsc/unit/e2e. Lock libre al entrar y al salir | Revisión humana y merge de #137. Si hay comentarios de review o `dev` avanza, la corrida siguiente los atiende/re-verifica |
| run-20261128-1209 | 2026-11-28 12:09 | 2026-11-28 12:13 | ninguno (solo chequeo de estado) | ⏸️ 21/21 MERGED y sin slices pendientes. Rama @ 940025b: desde 47d14d3 (verificado en run-0809) solo cambiaron STATUS/DECISIONS, `dev` sigue en dcd6783 (merge limpio, `mergeable_state: clean`) y el PR #137 sigue abierto y *ready for review*, sin reviews, comentarios ni checks → no se re-corrieron tsc/unit/e2e. Lock libre al entrar y al salir | Revisión humana y merge de #137. Si hay comentarios de review o `dev` avanza, la corrida siguiente los atiende/re-verifica |
| run-20261128-1408 | 2026-11-28 14:08 | 2026-11-28 14:12 | ninguno (solo chequeo de estado) | ⏸️ 21/21 MERGED y sin slices pendientes. Rama @ 7912ff5 al entrar: desde 47d14d3 (verificado en run-0809) solo cambiaron STATUS/DECISIONS, `dev` sigue en dcd6783 (merge local limpio) y el PR #137 sigue abierto y *ready for review*, sin reviews, comentarios ni hilos → no se re-corrieron tsc/unit/e2e. Lock libre al entrar y al salir | Revisión humana y merge de #137. Si hay comentarios de review o `dev` avanza, la corrida siguiente los atiende/re-verifica |
| run-20261128-1609 | 2026-11-28 16:09 | 2026-11-28 16:09 | ninguno (solo chequeo de estado) | ⏸️ 21/21 MERGED y sin slices pendientes. Rama @ 6858b20 al entrar: desde 47d14d3 (verificado en run-0809) solo cambiaron STATUS/DECISIONS, `dev` sigue en dcd6783 (merge local limpio, `mergeable_state: clean`) y el PR #137 sigue abierto y *ready for review*, sin reviews, comentarios ni hilos → no se re-corrieron tsc/unit/e2e. Lock libre al entrar y al salir | Revisión humana y merge de #137. Si hay comentarios de review o `dev` avanza, la corrida siguiente los atiende/re-verifica |
| run-20261128-1809 | 2026-11-28 18:09 | 2026-11-28 18:15 | ninguno (re-verificación por código nuevo) | ✅ 21/21 MERGED. Desde la última verificación entraron `be2957d` (fix media con token del canal, D-059) y `7fd940a` (docs PRODUCCION/ALTA-CLIENTE) → se re-verificó la rama @ f9de5bc: tsc 0 errores · unit 1731/1736 (mismos 5 fallos de la baseline) · e2e 225/349 con la misma lista de 121 fallos legacy, idéntica en `FEATURES_MODE=mvp` y en dev+delivery · lint 4 errores legacy (`pnpm lint` aplica `--fix` sobre 3 archivos legacy: esos cambios se revirtieron, no se commitean). `dev` sigue en dcd6783; PR #137 abierto, *ready for review*, sin reviews ni comentarios (su cuerpo ya documenta be2957d/7fd940a, no se tocó). Lock libre al entrar y al salir | Revisión humana y merge de #137 (atención a los bloqueantes P0 B1–B3 de `PRODUCCION.md`, fuera del alcance del agente) |
| run-20261128-2009 | 2026-11-28 20:09 | 2026-11-28 20:14 | ninguno (re-verificación por código nuevo) | ✅ 21/21 MERGED. Entró el merge de #160 (`dff8309`, B2/B3: columna aditiva `merchants.email`, `PATCH /merchants/me { whatsappNumber }`, comparación de teléfonos por dígitos, D-060) después de la verificación de run-1809 → se re-verificó la rama @ 8211d08: tsc 0 errores · unit 1744/1749 (mismos 5 fallos de la baseline + 13 nuevos) · e2e 228/352 con la lista de 121 fallos **idéntica** a la del código previo a #160 (bdafaca, re-medido en esta corrida: 225/349) e idéntica en `FEATURES_MODE=mvp` y en dev+delivery · lint 4 errores legacy (autofix revertido). `dev` sigue en dcd6783; PR #137 abierto, *ready for review*, sin reviews ni comentarios (su cuerpo ya documenta #160 con estas mismas cifras, no se tocó). #161 (Dockerfiles, B1) sigue abierto | Revisión humana y merge de #161 y #137 |
| run-20261128-2208 | 2026-11-28 22:08 | 2026-11-28 22:12 | ninguno (solo chequeo de estado) | ⏸️ 21/21 MERGED y sin slices pendientes. Rama @ 2bb34ca al entrar: desde 8211d08 (verificado en run-2009) solo cambiaron STATUS, `dev` sigue en dcd6783 y el PR #137 sigue abierto y *ready for review*, sin reviews ni comentarios → no se re-corrieron tsc/unit/e2e. #161 (Dockerfiles, B1) sigue abierto. Lock libre al entrar y al salir | Revisión humana y merge de #161 y #137. La corrida de las 04:00 del 29-nov es la última de la ventana |
| run-20261129-0008 | 2026-11-29 00:08 | 2026-11-29 00:09 | ninguno (solo chequeo de estado) | ⏸️ 21/21 MERGED y sin slices pendientes. Rama @ e332fb1 al entrar: desde 8211d08 (verificado en run-2009) solo cambió STATUS, `dev` sigue en dcd6783 y el PR #137 sigue abierto y *ready for review*, sin reviews ni comentarios → no se re-corrieron tsc/unit/e2e. #161 (Dockerfiles, B1) sigue abierto. Lock libre al entrar y al salir | Revisión humana y merge de #161 y #137. La corrida de las 04:00 del 29-nov es la última de la ventana (release: refrescar #137) |
| run-20261129-0208 | 2026-11-29 02:08 | 2026-11-29 02:11 | ninguno (solo chequeo de estado) | ⏸️ 21/21 MERGED y sin slices pendientes. Rama @ 5c8db37 al entrar: desde 8211d08 (verificado en run-2009) solo cambió STATUS, `dev` sigue en dcd6783 y el PR #137 sigue abierto y *ready for review*, sin reviews ni comentarios → no se re-corrieron tsc/unit/e2e. #161 (Dockerfiles, B1) sigue abierto. Lock libre al entrar y al salir | Revisión humana y merge de #161 y #137. La corrida de las 04:00 del 29-nov es la última de la ventana (release: refrescar #137) |
| run-20261129-0409 | 2026-11-29 04:09 | 2026-11-29 04:20 | S5.5-T4 (release final de la ventana) | ✅ 21/21 MERGED. Rama @ c6fc42f (código idéntico a 8211d08; `dev` sigue en dcd6783). Re-verificación final: tsc 0 errores · unit 1744/1749 (mismos 5 fallos de la baseline) · e2e 228/352 con la misma lista de 121 fallos legacy, diff vacío en `FEATURES_MODE=mvp`; las 11 suites `delivery-*` + `meta-sandbox` pasan. PR #137 refrescado (verificación final, D-060 en Tier 2, deuda al día), sigue *ready for review* sin reviews; no se mergea. #161 sigue abierto. Lock libre al salir | Fin de la ventana: desactivar la tarea programada. Revisión humana y merge de #161 y #137 |
| post-release-20261129 | 2026-11-29 | 2026-11-29 | Deuda técnica + B4 + B5 (sesión con el owner, rama `claude/loving-cerf-jwqs9g`) | ✅ Deuda cerrada (D-061), Graph API v27.0 por defecto (B4, D-062; v18.0 estaba retirada desde ene-2026) y cifrado AES-256-GCM de `channels.credentials` con `CHANNEL_CREDENTIALS_KEY` obligatoria en producción (B5, D-063). tsc 0 errores · unit 1790/1795 (mismos 5 fallos de la baseline, +46 tests nuevos) · e2e 228/352 con la lista de 121 fallos **idéntica** a 818ac3e, igual sin clave, con clave y en `FEATURES_MODE=mvp` (las 11 `delivery-*` + `meta-sandbox` pasan con las credenciales cifradas) · lint igual que la baseline (10 errores legacy sin `--fix`, ninguno en archivos tocados) · script de cifrado probado contra Postgres (cifra, idempotente, rota) | PR de la rama → `feat/delivery-agent` (revisión humana de D-062/D-063); generar `CHANNEL_CREDENTIALS_KEY` antes del primer deploy |
