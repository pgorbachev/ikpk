## MODIFIED Requirements

### Requirement: Публикация только после успешного прогона тестов

Успешный canonical push `Tests` run является необходимым свидетельством, но SHALL NOT запускать публикацию. Каждая публикация требует явной команды оператора вне GitHub Actions. CI SHALL NOT иметь host credentials. Для ordinary production публикации команда принимает только exact full SHA на canonical `main`, текущую main head и успешный run, где все обязательные jobs завершились успешно без `skipped` или `cancelled`. Отдельный approved `initial-prod` профиль использует тот же gate для exact current `main`, но закреплён за одним protected operation ID и production destination и становится permanently unavailable после commit. Для paired rehearsal staging194 по умолчанию выбирается exact full SHA текущего canonical `main`; оператор может явно выбрать полный SHA, остающийся предком canonical `main`. Для выбранного SHA обязательны успешные четыре canonical push CI workflow с записанными run/attempt; GitHub Release и `release-preflight` не требуются. Выбранный SHA фиксируется за operation, CMS и static outputs используют его один; дальнейшее продвижение `main` само по себе не отменяет операцию, но потеря ancestry SHALL приводить к отказу. Совместимость миграции проверяется на candidate после fence; для новых paired staging194 операций с disposable-контрактом off-host backup и его подтверждение не требуются, а требования production-paired и initial-prod к проверенному backup и существующие исключения сохраняются; production-static сохраняет свой отдельный контракт. При отсутствии обязательного подтверждения совместимости переключение SHALL NOT выполняться. Owner-approved staging194 static-only mode (`194.226.99.10`) requires exact current canonical `main` full SHA and successful push runs for `Tests`, `Lint and Typecheck`, `Security`, and `Lighthouse CI`, including successful required jobs without `skipped` or `cancelled`. For the shared tag-based production-static operator workflow (`--release-tag` plus validated in-memory Release admission), the default source is the green exact full SHA on canonical `main` at operation start; an operator may explicitly select an older stable published GitHub Release when the same four push workflows pass for that exact SHA and existing compatibility checks pass. The workflow records applicable run/attempt and Release evidence and continues with its tag-admitted SHA if `main` advances later. The legacy direct production-static `static-main` path without `--release-tag` retains its current-main pre-switch check. Both modes update only static output; production-static uses separate config, state, and capture namespaces. Run ID и attempt фиксируются. Артефакты canonical push `Tests` run, на которых держится operator admission (`publication-ci-counts`, `cms-candidate-<run>-<attempt>`, `host-helper-<run>-<attempt>`), хранятся 30 дней; истёкший артефакт admission SHALL отказывать и SHALL NOT заменять Release asset'ом или артефактом другого run того же SHA, кроме более нового schedule run на текущей вершине `main` для ordinary production. Срок совпадает с окном повторного запуска GitHub, поэтому полный повторный запуск того же push run (новый attempt) возможен только до истечения срока; после него выход оператора — новый SHA на `main` с собственным run. Для всех режимов у назначенной публикации записываются соответствующие SHA, CI evidence и digests. Перед ordinary production release CMS/static source tree SHALL совпадать после curated squash в `main`, но новый main SHA требует собственного canonical `Tests` run. GitHub Release и `release-preflight` SHALL завершиться до production deployment.

#### Scenario: тесты прошли и коммит остаётся вершиной

- **WHEN** canonical обязательный run успешен для текущего source SHA
- **THEN** публикация не запускается до явной локальной команды

#### Scenario: staging194 paired uses an explicitly selected revision without Release

- **WHEN** the operator selects a full SHA that remains on canonical `main` and its four exact-SHA push workflows succeeded
- **THEN** paired staging194 admits and pins that SHA without a GitHub Release or `release-preflight`
- **AND** a later advance of `main` does not replace the pinned SHA
- **AND** missing ancestry, CI or compatible artifact evidence causes refusal before fencing
- **AND** for new disposable staging194 operations, migration compatibility is checked after fence without requiring or claiming an off-host backup; legacy operations retain their recorded contract; absent compatibility evidence refuses activation

#### Scenario: тесты прошли, но коммит уже перекрыт

- **WHEN** source SHA is no longer the current canonical head at command time in a source-selection mode that requires a current head (ordinary production, initial-prod, staging194 static-only, or legacy direct production-static without `--release-tag`)
- **THEN** команда отказывает до host mutation

#### Scenario: тесты упали

- **WHEN** обязательный run завершился неуспехом
- **THEN** публикация не запускается

#### Scenario: прогон отменён

- **WHEN** run или обязательный job отменён либо пропущен
- **THEN** команда отказывает

#### Scenario: ручной запуск не обходит прогон

- **WHEN** оператор запускает публикацию вручную без точного успешного run
- **THEN** команда отказывает до исполнения candidate code

#### Scenario: только exact source и полный зелёный run допускают команду

- **WHEN** оператор выбирает ordinary production SHA, fixed initial-prod SHA, staging194 paired rehearsal SHA, staging194 static-only main SHA, production-static SHA through the tag-based operator workflow, or a production-static SHA through the legacy direct no-tag path
- **THEN** команда подтверждает назначенный canonical ref (including the selected Release tag where applicable), exact full SHA, run/attempt и успех всех обязательных jobs без пропусков или отмен
- **AND** несовпадение отказывает до исполнения candidate code или host mutation


#### Scenario: production backup is not bypassed by staging policy

- **WHEN** a production-paired or initial-prod operation is admitted
- **THEN** its existing verified off-host backup and recovery requirements remain mandatory; production-static and staging static-only retain their separate existing contracts

### Requirement: Устаревший результат не откатывает сайт

An operator publication command whose source-selection mode requires the current canonical head SHALL recheck that its exact SHA remains that head immediately before the atomic switch; a stale run SHALL NOT publish. This includes the legacy direct production-static `static-main` path without `--release-tag`. The shared tag-based production-static workflow (`--release-tag` plus validated in-memory Release admission) fixes its source SHA at operation start and SHALL NOT recheck whether that SHA remains current before switching. State-changing publication, deploy, restore, cleanup, and CMS refresh commands for a target site SHALL use its same existing host flock as the single shared writer gate; journal-specific locks protect journal integrity and do not replace this gate. GET and status requests SHALL NOT wait for a busy shared writer gate or mutate operation/site state while another state-changing operation holds it. An existing nonblocking probe MAY acquire the gate briefly to diagnose an unresolved same-process Restore. This does not promise availability while an existing journal-specific lock is held. Each state-changing command SHALL acquire the flock before inspecting durable operation state for admission. If the shared flock is busy, each state-changing command SHALL refuse without changing site state; a cleanup refusal SHALL leave its request retryable through the existing timer. Read-only cleanup-profile selection is not admission and SHALL NOT require the writer gate. Admission SHALL fail closed when durable state shows an active or unfinished operation, except for an already-supported continuation or recovery that verifies the existing operation identity where one is defined. Cleanup MAY complete an already-confirmed terminal cleanup-pending operation under the lock; admission relies on that verified terminal state, never on deleting or resetting its marker or journal. Cleanup under the lock SHALL preserve `current` and rollback targets protected by the existing contract or an unfinished operation. A process restart or released OS flock does not by itself clear unfinished state. Operations whose existing contract requires a storage-space preflight SHALL complete it before their first mutation; this requirement does not add a space preflight to restore or cleanup. Preserve existing rollback confirmation and target checks. Preserve existing verified backup requirements except for new paired staging194 operations under the disposable stand contract; existing unfinished operations and production retain their recorded requirements. If the source advances after the final applicable head check, the selected release remains identifiable by its exact SHA and the site is not automatically changed again. Returning to the new head requires a new explicit local command and the checks applicable to that source-selection mode. An older production pair remains available only through the separately confirmed rollback path; its original CI and artifact evidence must remain valid. The tag-based production-static workflow's explicit older stable Release selection is governed by its exact-SHA CI and compatibility checks above.

Подтверждённый откат на старый исходник SHALL пройти проверку совместимости управляемых PDF перед переключением.

#### Scenario: вершина сдвинулась, пока шла сборка

- **WHEN** the admitted SHA is no longer the canonical head at the final pre-switch check for a source-selection mode that requires a current head
- **THEN** publication refuses before switching

#### Scenario: вершина сдвинулась после последней сверки

- **WHEN** the canonical branch advances during the atomic switch after the last successful check
- **THEN** the served release remains one identified candidate; no automatic follow-up publication occurs

#### Scenario: перезапуск старого прогона

- **WHEN** a successful test run is restarted for a SHA that is no longer the admitted head in a source-selection mode that requires a current head
- **THEN** the local command refuses to publish it

#### Scenario: подтверждённый откат на перекрытый коммит

- **WHEN** an operator explicitly selects a retained older pair, supplies a reason, and confirms rollback
- **THEN** the local command verifies the original CI and artifact evidence and records the rollback

#### Scenario: событийный путь исключением не пользуется

- **WHEN** an automated CI or CMS event requests publication of a superseded pair
- **THEN** no publication occurs; only the separate confirmed operator rollback path can select an older pair

