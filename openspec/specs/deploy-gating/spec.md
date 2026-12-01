# deploy-gating Specification

## Purpose
Определяет, при каких условиях содержимое репозитория попадает на боевой сайт: какой
именно коммит публикуется, что обязано успешно завершиться до публикации, и как система
ведёт себя при повторных, ручных и устаревших запусках. Смысл капабилити — чтобы
опубликованное состояние сайта всегда соответствовало состоянию, которое прошло проверку.
## Requirements
### Requirement: Публикация только после успешного прогона тестов

Успешный canonical push `Tests` run является необходимым свидетельством, но SHALL NOT запускать публикацию. Каждая публикация требует явной команды оператора вне GitHub Actions. CI SHALL NOT иметь host credentials. Для ordinary production публикации команда принимает только exact full SHA на canonical `main`, текущую main head и успешный run, где все обязательные jobs завершились успешно без `skipped` или `cancelled`. Отдельный approved `initial-prod` профиль использует тот же gate для exact current `main`, но закреплён за одним protected operation ID и production destination и становится permanently unavailable после commit. Для paired rehearsal staging194 по умолчанию выбирается exact full SHA текущего canonical `main`; оператор может явно выбрать полный SHA, остающийся предком canonical `main`. Для выбранного SHA обязательны успешные четыре canonical push CI workflow с записанными run/attempt; GitHub Release и `release-preflight` не требуются. Выбранный SHA фиксируется за operation, CMS и static outputs используют его один; дальнейшее продвижение `main` само по себе не отменяет операцию, но потеря ancestry SHALL приводить к отказу. Совместимость миграции проверяется на candidate после fence и проверенного backup; при отсутствии подтверждения переключение SHALL NOT выполняться, а fenced recovery state сохраняется. Owner-approved staging194 static-only mode (`194.226.99.10`) requires exact current canonical `main` full SHA and successful push runs for `Tests`, `Lint and Typecheck`, `Security`, and `Lighthouse CI`, including successful required jobs without `skipped` or `cancelled`. For the shared tag-based production-static operator workflow (`--release-tag` plus validated in-memory Release admission), the default source is the green exact full SHA on canonical `main` at operation start; an operator may explicitly select an older stable published GitHub Release when the same four push workflows pass for that exact SHA and existing compatibility checks pass. The workflow records applicable run/attempt and Release evidence and continues with its tag-admitted SHA if `main` advances later. The legacy direct production-static `static-main` path without `--release-tag` retains its current-main pre-switch check. Both modes update only static output; production-static uses separate config, state, and capture namespaces. Run ID и attempt фиксируются. Артефакты canonical push `Tests` run, на которых держится operator admission (`publication-ci-counts`, `cms-candidate-<run>-<attempt>`, `host-helper-<run>-<attempt>`), хранятся 30 дней; истёкший артефакт admission SHALL отказывать и SHALL NOT заменять Release asset'ом или артефактом другого run того же SHA, кроме более нового schedule run на текущей вершине `main` для ordinary production. Срок совпадает с окном повторного запуска GitHub, поэтому полный повторный запуск того же push run (новый attempt) возможен только до истечения срока; после него выход оператора — новый SHA на `main` с собственным run. Для всех режимов у назначенной публикации записываются соответствующие SHA, CI evidence и digests. Перед ordinary production release CMS/static source tree SHALL совпадать после curated squash в `main`, но новый main SHA требует собственного canonical `Tests` run. GitHub Release и `release-preflight` SHALL завершиться до production deployment.

#### Scenario: тесты прошли и коммит остаётся вершиной

- **WHEN** canonical обязательный run успешен для текущего source SHA
- **THEN** публикация не запускается до явной локальной команды

#### Scenario: staging194 paired uses an explicitly selected revision without Release

- **WHEN** the operator selects a full SHA that remains on canonical `main` and its four exact-SHA push workflows succeeded
- **THEN** paired staging194 admits and pins that SHA without a GitHub Release or `release-preflight`
- **AND** a later advance of `main` does not replace the pinned SHA
- **AND** missing ancestry, CI or compatible artifact evidence causes refusal before fencing
- **AND** migration compatibility is checked after fence and verified backup; absent evidence refuses activation and preserves fenced recovery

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

### Requirement: Публикуется только проверенное содержимое

Опубликованная пара SHALL содержать CMS-снимок, собранный из точного допущенного source SHA и
опорной даты. Успешный canonical push `Tests` подтверждает source SHA и обязательные CI jobs;
локальные проверки оператора и browser checks подтверждают собранную запечатанную пару
CMS/static. Browser checks SHALL читать те же sealed static bytes, которые будут обслуживать
сайт; они выполняются off-host на машине оператора, вне CI, и не используют deployment credentials. Перед переключением
команда повторно проверяет admission. Если CMS изменилась после capture, текущая команда
отказывает: новое содержимое требует нового capture и проверок, автоматическая публикация не
запускается.

#### Scenario: во время прогона в ветку приехал новый коммит

- **WHEN** canonical run прошёл для source SHA A, но к моменту локальной команды назначенный ref уже указывает на B
- **THEN** команда отказывает до host mutation; CI не публикует A или B

#### Scenario: проверенный коммит остаётся вершиной

- **WHEN** exact admitted SHA остаётся вершиной, canonical run успешен, и локальные проверки включая browser checks прошли для sealed CMS/static pair
- **THEN** команда обслуживает только эту пару; browser checks использовали те же static bytes, которые будут обслуживаться

#### Scenario: во время прогона изменён контент

- **WHEN** live CMS content отличается от sealed snapshot перед переключением
- **THEN** команда отказывает до публикации; новое содержимое требует нового capture и проверок

### Requirement: Устаревший результат не откатывает сайт

An operator publication command whose source-selection mode requires the current canonical head SHALL recheck that its exact SHA remains that head immediately before the atomic switch; a stale run SHALL NOT publish. This includes the legacy direct production-static `static-main` path without `--release-tag`. The shared tag-based production-static workflow (`--release-tag` plus validated in-memory Release admission) fixes its source SHA at operation start and SHALL NOT recheck whether that SHA remains current before switching. State-changing publication, deploy, restore, cleanup, and CMS refresh commands for a target site SHALL use its same existing host flock as the single shared writer gate; journal-specific locks protect journal integrity and do not replace this gate. GET and status requests SHALL NOT wait for a busy shared writer gate or mutate operation/site state while another state-changing operation holds it. An existing nonblocking probe MAY acquire the gate briefly to diagnose an unresolved same-process Restore. This does not promise availability while an existing journal-specific lock is held. Each state-changing command SHALL acquire the flock before inspecting durable operation state for admission. If the shared flock is busy, each state-changing command SHALL refuse without changing site state; a cleanup refusal SHALL leave its request retryable through the existing timer. Read-only cleanup-profile selection is not admission and SHALL NOT require the writer gate. Admission SHALL fail closed when durable state shows an active or unfinished operation, except for an already-supported continuation or recovery that verifies the existing operation identity where one is defined. Cleanup MAY complete an already-confirmed terminal cleanup-pending operation under the lock; admission relies on that verified terminal state, never on deleting or resetting its marker or journal. Cleanup under the lock SHALL preserve `current` and rollback targets protected by the existing contract or an unfinished operation. A process restart or released OS flock does not by itself clear unfinished state. Operations whose existing contract requires a storage-space preflight SHALL complete it before their first mutation; this requirement does not add a space preflight to restore or cleanup. Preserve existing rollback confirmation, target checks, and verified backup requirements. If the source advances after the final applicable head check, the selected release remains identifiable by its exact SHA and the site is not automatically changed again. Returning to the new head requires a new explicit local command and the checks applicable to that source-selection mode. An older production pair remains available only through the separately confirmed rollback path; its original CI and artifact evidence must remain valid. The tag-based production-static workflow's explicit older stable Release selection is governed by its exact-SHA CI and compatibility checks above.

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

### Requirement: Ручная публикация остаётся доступной

Публикация доступна только явной локальной команде доверенного оператора. GitHub `workflow_dispatch`, `workflow_run`, CMS webhook и календарное событие SHALL NOT публиковать сайт. Команда SHALL закрепить назначение и source до исполнения candidate code, проверить admission по предыдущему требованию, построить static candidate на сервере из admitted SHA как непривилегированный пользователь, выполнить local candidate checks для sealed snapshot и записать их исход вместе с source, snapshot и digest. Browser checks SHALL use the same sealed static bytes later served; canonical CI run proves the source SHA, а local checks prove the captured content pair. Для paired staging194 rehearsal CMS update и static publication используют один operation ID и fence; global commit разрешён только после приёмки обоих. До commit разрешена только явная recovery; после commit восстановление старой DB запрещено. Существующие production rules для provenance, freshness и подтверждённого rollback сохраняются за пределами scoped staging194 исключений.

Для staging194 static-only и production-static команда использует свежий read-only CMS/content/media capture и выполняет необходимые локальные и browser checks той же static-кандидатуры. Она SHALL switch только `currentStatic`; CMS release/symlink, service, environment, DB/WAL, uploads и CMS identities SHALL оставаться неизменными. Режим не требует CMS-кандидата, CMS-миграции, paired CMS/static SHA или writer fence; отдельный durable journal сохраняет старый static tree, а rollback требует явной причины и восстанавливает его только если pointer всё ещё указывает на принятый candidate. Production-static запрещает CMS-mutating commands. Paired staging194 rehearsal uses the source admission defined above; ordinary production admission remains unchanged.

#### Scenario: ручной запуск, вершина не сдвинулась

- **WHEN** оператор запускает проверенную пару для допущенного source
- **THEN** локальная команда проверяет admission и candidate; hosted workflow не публикует

#### Scenario: новейшая проверенная пара отстала от контента

- **WHEN** production provenance показывает более новое состояние контента
- **THEN** команда отказывает, кроме явно подтверждённого rollback

#### Scenario: staging194 static-only main preserves CMS

- **WHEN** exact current `main` SHA has successful `Tests`, `Lint and Typecheck`, `Security`, and `Lighthouse CI` runs and the read-only CMS/content/media capture plus static candidate checks pass
- **THEN** the operator command atomically serves the candidate static tree on staging194
- **AND** the existing CMS code, service, environment, DB/WAL, uploads, roles, and users remain unchanged without a writer fence or paired CMS update
- **AND** explicit rollback restores the exact prior static tree only while the current pointer still identifies this candidate

#### Scenario: production-static source preserves CMS

- **WHEN** the shared tag-based workflow's current-main SHA fixed at operation start, or explicitly selected stable older Release SHA, passes all four required workflows for that exact SHA and production-static capture plus candidate checks pass; or the legacy direct no-tag path's exact current-main SHA passes all four required workflows, remains current through its pre-switch check, and production-static capture plus candidate checks pass
- **THEN** the operator atomically serves only the candidate static tree on production
- **AND** CMS code, service, environment, DB/WAL, uploads, roles, and users remain unchanged
- **AND** CMS-mutating actions refuse before host mutation and explicit rollback uses the separate production-static journal

#### Scenario: для вершины проверенной пары нет

- **WHEN** нет проверенной пары для выбранной production вершины
- **THEN** команда отказывает

#### Scenario: подтверждённый откат на более старую проверенную пару

- **WHEN** оператор выбирает сохранённую ранее проверенную пару, указывает причину и подтверждает rollback
- **THEN** локальная команда проверяет исходное свидетельство, целостность артефакта и применимость назначения

#### Scenario: пара старше срока хранения не выкладывается

- **WHEN** требуемый production snapshot или media уже истёк
- **THEN** команда отказывает

#### Scenario: CI-артефакты старше срока хранения не допускаются

- **WHEN** у выбранного SHA истекли артефакты push run `Tests`, на которых держится admission
- **THEN** команда отказывает до изменения состояния хоста

#### Scenario: откат без подтверждения не выполняется

- **WHEN** более старая production pair запрошена без причины или явного подтверждения
- **THEN** команда отказывает

#### Scenario: ручной запуск, вершина сдвинулась во время сборки

- **WHEN** source identity меняется во время подготовки candidate
- **THEN** команда отказывает до host mutation

### Requirement: Код из стороннего репозитория не исполняется привилегированно

Путь публикации SHALL NOT выгружать и исполнять код, происходящий из репозитория, отличного
от основного. Проверка происхождения SHALL выполняться ДО выгрузки кода и любых шагов
сборки, а не только перед самой публикацией.

Основание: прогон, запущенный событием о завершении другого прогона, получает секреты и
токены записи, даже если исходный прогон их не имел (документация GitHub Actions,
событие `workflow_run`). Исполнение чужого кода на этом пути равносильно выдаче прав
публикации автору кода — независимо от того, дойдёт ли дело до публикации.

**Изменено: привилегия пути публикации — доступ записи на хост раздачи, и радиус поражения
вырос.** Прежде этой привилегией было право публикации на сторонней площадке: худший исход —
подменённое содержимое сайта. Доступ записи на хост означает сверх того файловую систему
хоста, его конфигурацию раздачи и всё, что на нём установлено. Поэтому требование не
ослабляется, а усиливается двумя запретами:

- учётные данные выкладки SHALL быть недоступны прогону, происхождение которого не
  подтверждено. Недостаточно остановить такой прогон шагом проверки: шаг исполняется уже
  внутри прогона, которому учётные данные выданы, а значит уже доступны коду, исполнившемуся
  до него;
- учётная запись, которой выполняется выкладка, SHALL NOT быть привилегированной на хосте.
  Её права SHALL ограничиваться каталогом релизов, конфигурацией раздачи и перезагрузкой
  сервера раздачи. Привилегированная учётная запись превращает любую утечку ключа выкладки в
  полный доступ к хосту, и разница между этими двумя исходами — единственное, что здесь
  вообще можно ограничить: сам ключ по построению доступен пути публикации.

#### Scenario: прогон тестов запущен из форка

- **WHEN** прогон тестов был запущен изменением из стороннего репозитория (pull request из
  форка) и завершился успешно
- **THEN** путь публикации не выгружает этот код, не выполняет шагов сборки и не публикует
  ничего

#### Scenario: проверка происхождения стоит раньше выгрузки

- **WHEN** событие о завершении прогона получено
- **THEN** происхождение проверяется до шага выгрузки кода, и при постороннем источнике
  выполнение прекращается до того, как какой-либо код из него будет исполнен

#### Scenario: учётные данные выкладки и неподтверждённое происхождение

- **WHEN** событие о завершении прогона получено, а происхождение прогона не подтверждено
- **THEN** прогон не получает учётных данных выкладки вовсе, а не получает их и
  останавливается шагом проверки

#### Scenario: права учётной записи выкладки

- **WHEN** проверяется учётная запись, которой выполняется выкладка
- **THEN** её права ограничены каталогом релизов, конфигурацией раздачи и перезагрузкой
  сервера раздачи, и она не является привилегированной на хосте

### Requirement: Проверки демо-режима входят в обязательный прогон

Прогон, успех которого является условием публикации, SHALL включать сборку сайта в
демо-режиме и проверки, предметом которых является её вывод. Неудача любой из этих
проверок SHALL NOT приводить к публикации — наравне с неудачей любой другой проверки того
же прогона.

**Цена названа и принята:** сломанное демо останавливает публикацию боевого сайта. Это
осознанный выбор, а не побочный эффект: демо — часть продукта, и его дефект есть дефект
продукта.

**Требование выполняется положением проверок, а не их описанием.** Вынести демо-сборку в
отдельный workflow и назвать его невходящим в гейт — формально совместимо с требованием
«Объём гейта назван явно», но данное требование при этом нарушено: гейтом является ровно
то, что лежит внутри обязательного прогона. Документация здесь не заменяет положения.

Вывод демо-сборки и вывод боевой сборки SHALL проверяться как отдельные предметы:
проверка, написанная про один из них, SHALL NOT получать на вход другой. Без этого гейт
теряет предмет в обе стороны — проверка «счётчики присутствуют» прошла бы по демо-выводу,
где их нет по замыслу, а проверка «счётчиков нет» — по боевому.

Проверка, лишившаяся своего предмета — вывод отсутствует, список проверяемых файлов пуст,
— SHALL считаться непройденной, а не пройденной.

**Предмет проверки определяется объявленной ролью артефакта, и отсутствие предмета по
контракту роли отличается от его потери.** Артефакт SHALL объявлять свою роль машинно
читаемым признаком. Проверка, предметом которой является платёжная форма или объявленный
платёжный эндпоинт, SHALL получать на вход роль артефакта и SHALL утверждать **ожидаемое для
этой роли** число форм и ожидаемое значение адреса: для роли, обязанной нести активную форму,
ноль форм — отказ; для роли, у которой формы нет по контракту, наличие формы или объявленного
платёжного эндпоинта — тоже отказ; для роли с mock-формой — отказ и при нуле форм, и при
адресе установленного контура. Отсутствие объявленной роли SHALL считаться непройденной
проверкой, а не разрешением пропустить её: иначе потерянная роль читается как «предмета нет».

**Роль SHALL определять ожидание однозначно, и второго признака для этого SHALL NOT
вводиться** (решение владельца от 2026-08-19). Роль, покрывающая два разных артефакта — с
формой и без, — делает это требование неисполнимым: у проверки нет объективного критерия, и
любой её ответ обоснован. Поэтому ролей четыре (`ci`, `preview`, `stand`, `prod`), а
уточняющий флаг рядом с ролью запрещён — он вернул бы ту же неоднозначность в другое место.
Состав ролей и ожидаемый для каждой артефакт — `online-payment`, Requirement «Роль сборки
объявлена перечислением, а не признаком «демо»».

Это различение SHALL NOT ослаблять правило выше: «предмета нет» без объявленной роли, а также
пустой список файлов и отсутствующий вывод сборки остаются непройденной проверкой.

#### Scenario: проверка демо-вывода упала, остальные прошли

- **WHEN** в обязательном прогоне проверка по выводу демо-сборки завершилась неудачей, а
  остальные проверки прошли успешно
- **THEN** прогон неуспешен, публикация не запускается, и на сайте остаётся предыдущее
  опубликованное состояние

#### Scenario: проверки двух сборок не подменяют друг друга

- **WHEN** в обязательном прогоне присутствуют вывод боевой сборки и вывод демо-сборки
- **THEN** каждая проверка получает на вход ровно тот вывод, про который она написана, и
  ни одна из них не проходит за счёт чужого

#### Scenario: демо-вывода нет вовсе

- **WHEN** проверка по демо-выводу не находит предмета проверки
- **THEN** она считается непройденной, и публикация не запускается

#### Scenario: роль без формы проверяется на отсутствие формы

- **WHEN** проверяется артефакт, объявивший роль, у которой платёжной формы нет по контракту
- **THEN** проверка требует ноль платёжных форм и отсутствие объявленного платёжного
  эндпоинта, и падает при их наличии

#### Scenario: роль с формой проверяется на её наличие

- **WHEN** проверяется артефакт, объявивший роль, обязанную нести активную форму
- **THEN** проверка требует ожидаемое для этой роли число форм и буквальное равенство
  объявленной базы эндпоинта ожидаемой для роли, и падает при нуле форм

#### Scenario: роль с mock-формой проверяется на mock-адрес

- **WHEN** проверяется артефакт, объявивший роль, которая несёт форму, ведущую только на mock
- **THEN** проверка требует наличия формы и mock-адреса, и падает как при нуле форм, так и
  при объявленной базе установленного контура

#### Scenario: роль не объявлена

- **WHEN** проверяемый артефакт не объявляет роли
- **THEN** проверка считается непройденной, и публикация не запускается

### Requirement: Объём гейта назван явно

Documentation SHALL list the checks required before an operator publication. A check outside the canonical `Tests` workflow does not block a command only when all mandatory CI jobs passed and the local checks for the exact candidate pair pass. The local command SHALL record its gate results; moving a required check outside the canonical workflow without updating this list is not allowed.

#### Scenario: проверка вне гейта завершилась неудачей

- **WHEN** a check outside the canonical CI gate fails, the exact mandatory run succeeds, and an operator starts publication with a candidate that passes local checks
- **THEN** that check does not block publication, and the process documentation identifies it as outside the gate; CI success alone still does not publish

### Requirement: Опубликованное состояние сайта одно

Для production SHALL быть один доверенный локальный operator entrypoint; CI и hosted workflows
не публикуют и не получают host deployment credentials. При переходе со старого пути он может
оставаться доступен только до проверки новой раздачи. Старый путь и его права отключаются после
того, как запрос по имени целевой раздачи вернул 200 без смены hostname и раздача объявила
ожидаемый `release.json` commit. Наблюдение SHALL проверять именно целевую раздачу.

#### Scenario: прежний путь публикации остался

- **WHEN** операторский entrypoint не стал единственным production-путём после проверки новой раздачи
- **THEN** старый путь и его права отключаются; hosted publication отказывает

#### Scenario: путей публикации не найдено

- **WHEN** целевой operator entrypoint отсутствует
- **THEN** приёмка отказывает, а отсутствие публикации не считается успешной проверкой

#### Scenario: наблюдение осталось на прежней площадке

- **WHEN** наблюдение не проверяет целевую раздачу и её ожидаемый `release.json` commit
- **THEN** публикация не принимается как проверенная

#### Scenario: новая раздача ещё не подтверждена достижимой

- **WHEN** целевая раздача не возвращает ожидаемый ответ и release commit
- **THEN** прежний путь не отключается

#### Scenario: раздача отвечает, но не тем

- **WHEN** целевая раздача отдаёт ошибку, другой hostname или неожиданный release commit
- **THEN** новая публикация не считается подтверждённой и прежний путь остаётся доступным

### Requirement: Опубликованный коммит наблюдаем на самой раздаче

Действующий релиз SHALL объявлять коммит, из которого он собран, по машинно читаемому
адресу той же раздачи. Наблюдение за опубликованным состоянием SHALL читать это значение
**с раздачи**, а не из записи системы публикации о выполненной выкладке.

Причина в разнице между выводом и снимком. Запись системы публикации описывает намерение и
факт запуска выкладки; она не знает ни про переключение симлинка релиза руками, ни про
откат, ни про ручную правку на хосте, ни про то, что после успешной выкладки на хосте
действует другой релиз. Раздача знает, потому что отвечает тем, что отдаёт.

Недоступность или нечитаемость этого значения SHALL считаться непройденной проверкой, а не
отсутствием расхождения. Ровно здесь легче всего получить ложный зелёный: адрес не ответил,
сравнивать нечего, «расхождений не обнаружено».

Адрес, по которому объявлен коммит, SHALL принадлежать классу адресов состояния раздачи —
иначе наблюдение будет читать закешированный ответ и сообщать про релиз, которого уже нет
(см. `static-serving`, требование о кеш-политике по классам адресов).

**Изменено: коммита недостаточно, объявляется пара «коммит и снимок».** До этого change
опубликованное состояние отождествлялось с коммитом, и наблюдение с раздачи отвечало на
вопрос «какой коммит сейчас выложен» полностью. С контентом из внешней базы это перестаёт
быть верным по той же причине, что и у требования «Публикуется только проверенное
содержимое»: один и тот же коммит с другим снимком даёт другой сайт. Действующий релиз
SHALL объявлять по тому же адресу состояния также **идентификатор снимка**, использованного
при сборке, и наблюдение SHALL сравнивать оба значения — коммит и снимок, — а не только
коммит.

Место объявления зафиксировано: адрес **`/release.json`** (класс адресов состояния принятой
capability `static-serving`). Объявление SHALL быть JSON с полями `commit` и `snapshotId`.
Адрес **`/published-at.json`** (метка времени — соседний change «свежесть публикации») SHALL NOT
подменять `/release.json`: разные вопросы (*когда* против *что*). Конкретная форма записи
раньше оставалась выбором реализации (задача 5.3a) — выбор закрыт.

#### Scenario: выкладка прошла

- **WHEN** выкладка завершилась успешно
- **THEN** раздача по `/release.json` отвечает JSON с `commit`, равным опубликованному коммиту,
  и `snapshotId`, равным идентификатору снимка этой выкладки

#### Scenario: релиз переключён на предыдущий вручную

- **WHEN** на хосте действующий релиз переведён на предыдущий, а запись системы публикации
  по-прежнему говорит об успешной выкладке нового
- **THEN** наблюдение видит расхождение с вершиной основной ветки, потому что читает
  раздачу (`/release.json`), а не запись

#### Scenario: адрес состояния не ответил

- **WHEN** `/release.json` недоступен или ответ нечитаем
- **THEN** проверка не пройдена, и это не читается как отсутствие расхождения

#### Scenario: коммит тот же, снимок другой

- **WHEN** `/release.json` объявляет коммит, совпадающий с ожидаемым, но идентификатор
  снимка отличается от того, что проверялся прогоном
- **THEN** наблюдение видит расхождение, а не совпадение — сверка коммита одного недостаточно

### Requirement: Переключение релиза атомарно, а предыдущие релизы остаются доступными

Выкладка SHALL переключать действующий релиз одним неделимым действием, и **область этой
неделимости — один ответ HTTP**: каждый отдельный ответ SHALL быть отдан целиком из одного
релиза — прежнего или нового, — и SHALL NOT содержать частично загруженного содержимого.
Загрузка содержимого SHALL завершаться до переключения.

**Дальше неделимость не распространяется, и это названо, а не обойдено молчанием.** Страница
загружается несколькими запросами: сначала разметка, затем перечисленные в ней файлы стилей и
скриптов с хешем в имени. Посетитель, получивший разметку прежнего релиза за миг до
переключения, запросит её файлы уже после — и у нового релиза этих имён нет, потому что хеш
сменился вместе с содержимым. Ответ будет 404, страница придёт без стилей. Обещание «либо
прежний релиз целиком, либо новый целиком» на уровне страницы механизмом симлинка **не
обеспечивается**, и формулировать его так значило бы обещать то, чего нет.

Поэтому раздача SHALL продолжать отдавать файлы с хешем содержимого в имени, принадлежащие
предыдущим сохранённым релизам, а не только действующему. Это безопасно именно для этого
класса имён: имя несёт хеш, поэтому старое имя не может отдать новое содержимое, и класс
неизменяемого кеширования от такой раздачи не страдает. Для адресов без хеша в имени
подобная раздача SHALL NOT вводиться — там старое имя означало бы старое содержимое под
действующим адресом.

**Окно доступности названо числом и мерой, в которой оно вообще существует.** Мера —
**общее количество каталогов релизов на хосте, включая действующий, и оно SHALL быть не меньше
пяти**: действующий плюс **четыре предыдущих**.

Граница названа так, а не «пять предыдущих», потому что это уже действующее поведение, и
требование его закрепляет, а не меняет: удаление идёт по списку каталогов, построенному
**после** переключения релиза — `scripts/deploy-web.sh@9bde6c579033fc97c7760f4da8c7b4cccb920bd3:328`, `mapfile -t releases` — то есть
действующий релиз в этом списке уже присутствует, а `scripts/deploy-web.sh@9bde6c579033fc97c7760f4da8c7b4cccb920bd3:40`, `KEEP_RELEASES="${KEEP_RELEASES:-5}"`
считает именно общее число. Формулировка «пять
предыдущих» означала бы шесть каталогов и тихо расходилась бы с кодом на единицу — а
расхождение на единицу в границе хуже отсутствия границы: гейт по нему зелен, а предмет
другой.

Файлы с хешем содержимого в имени SHALL оставаться доступными для **всех** сохранённых
релизов — то есть для действующего и четырёх предыдущих, — а не только для непосредственно
предыдущего.

Во **времени** окно не обещается, и это названо прямо: пять релизов — это столько времени,
сколько занимают пять выкладок, и при частых выкладках оно короче, чем при редких.
Требование во времени было бы неисполнимо иначе, чем через хранение неограниченного числа
релизов, — то есть через отказ от удаления старых, которого никто не заказывал.

Это SHALL NOT читаться как отмена требования о неизменяемости на ответах об отсутствии
(`static-serving`): за пределами пяти сохранённых каталогов и для файлов, которых не было ни в
одном сохранённом релизе, ответ 404 остаётся возможным — и потому обязан оставаться без
годового `immutable`. Требование сужает окно, а не отменяет случай.

Выкладка SHALL сохранять на хосте **не менее пяти каталогов релизов, считая действующий** —
то есть не менее четырёх предыдущих, — и SHALL удалять только самые старые сверх этого числа.
Слово «достаточно» здесь SHALL NOT употребляться: оно не проверяемо, а от этого числа зависят
сразу два свойства — возможность возврата к предыдущему состоянию и доступность файлов
прежних релизов. Число SHALL записываться в одной и той же мере во всех трёх местах, где о нём
говорят: требование, чек-лист и проверка границы.

**Что этим требованием не обещано, названо здесь.** Возврат к предыдущему релизу при провале
проверки после переключения остаётся ручным, и цена этого с переездом растёт: сломанный
релиз остаётся действующим на боевом сайте, а не на стенде. Требование обеспечивает, что
возврат **возможен** — предыдущий релиз есть и переключение на него атомарно; оно не
обещает, что возврат произойдёт сам. Автоматический возврат — отдельный долг, и он назван,
а не подразумевается закрытым.

#### Scenario: релиз переключается во время запроса

- **WHEN** запрос приходит в момент переключения релиза
- **THEN** этот ответ отдан целиком из одного релиза — прежнего или нового

#### Scenario: страница получена из прежнего релиза, её файлы запрошены после переключения

- **WHEN** разметка отдана из прежнего релиза, а перечисленные в ней файлы с хешем
  содержимого в имени запрошены уже после переключения
- **THEN** эти файлы отдаются кодом 200 из сохранённого прежнего релиза, а не 404
- **AND** проверка выполняется многозапросной загрузкой страницы, а не одним запросом:
  одним запросом этот случай не наблюдаем вовсе

#### Scenario: файл четвёртого предыдущего релиза ещё доступен

- **WHEN** запрошен файл с хешем содержимого в имени из четвёртого предыдущего релиза —
  последнего, который ещё сохраняется при границе «пять каталогов, считая действующий»
- **THEN** ответ 200

#### Scenario: релиз вытеснен за пределы границы

- **WHEN** запрошен файл с хешем содержимого в имени из пятого предыдущего релиза — первого,
  который удаляется как самый старый сверх границы
- **THEN** ответ 404, и он не несёт годового `immutable`
- **AND** проверка утверждает **обе** стороны границы: только одна из них не отличает
  «граница на месте» от «границы нет вовсе»

#### Scenario: файл без хеша в имени не отдаётся из прежнего релиза

- **WHEN** запрошен адрес, имя которого не несёт хеша содержимого
- **THEN** он отдаётся из действующего релиза, и раздача из прежних релизов на него не
  распространяется

#### Scenario: предыдущий релиз доступен для возврата

- **WHEN** выкладка завершилась
- **THEN** на хосте остаётся предыдущий релиз, и переключение на него — то же неделимое
  действие

### Requirement: Выкладка не устанавливает соединение с неопознанным хостом

Выкладка боевой раздачи SHALL проверять подлинность хоста, к которому подключается, и SHALL
NOT иметь способа эту проверку отключить. Ожидаемый признак хоста SHALL задаваться заранее и
храниться вместе с остальной конфигурацией выкладки, а не приниматься при первом соединении.

Требование появляется вместе с переездом, а не существовало раньше в ослабленном виде:
прежде путь публикации не подключался ни к какому хосту вовсе. Теперь у него есть учётные
данные записи на хост раздачи, и соединение с подменённым хостом отдаёт их тому, кто подмену
устроил, — независимо от того, что произойдёт с содержимым дальше.

Отключаемая проверка защитой не является: возможность отключения существует в тот же момент,
что и сама проверка, и выбирается тем, кто запускает выкладку, — в том числе автоматикой,
которой удобнее без неё.

#### Scenario: признак хоста не совпал

- **WHEN** хост, к которому подключается выкладка, предъявляет признак, отличный от
  ожидаемого
- **THEN** выкладка отказывает и содержимого не передаёт

#### Scenario: способа отключить проверку нет

- **WHEN** проверяется конфигурация выкладки боевой раздачи
- **THEN** в ней нет параметра, отключающего проверку подлинности хоста

### Requirement: Выкладка отказывает при несоответствии заказанного режима назначению

Выкладка SHALL получать назначение и заказанный режим сборки и SHALL отказывать, если этот
режим для этого назначения не объявлен. Перечень допустимых режимов SHALL задаваться для
каждого назначения **явно**, а не выводиться из имени или адреса хоста.

Отказ SHALL наступать **до** загрузки содержимого на хост, а не после: проверка, стоящая
после загрузки, оставляет на хосте релиз, который туда не предназначался.

Причина в том, что у одного пути выкладки появляются два назначения с противоположными
режимами, и обе ошибки молча дорогие: боевой режим на публичный стенд выставляет живые формы
заказчика, а стендовый режим на боевой сайт заглушает обращения клиентов. До появления
второго назначения это была возможность; с ним — обычная опечатка.

Назначение, для которого перечень режимов не объявлен, SHALL приводить к отказу. «Про это
назначение ничего не сказано» — не разрешение: именно так выглядит новый хост, добавленный
без правила.

#### Scenario: боевой режим на адрес стенда

- **WHEN** выкладка запущена в боевом режиме с назначением, для которого боевой режим не
  объявлен
- **THEN** выкладка отказывает до загрузки содержимого

#### Scenario: стендовый режим на боевое назначение

- **WHEN** выкладка запущена в стендовом режиме с боевым назначением
- **THEN** выкладка отказывает до загрузки содержимого

#### Scenario: назначение не объявлено

- **WHEN** выкладка запущена с назначением, для которого перечень допустимых режимов не
  объявлен
- **THEN** выкладка отказывает, а не считает режим допустимым по умолчанию

### Requirement: Проверки и выкладка используют один и тот же снимок

Снимок контента SHALL создаваться в прогоне **один раз одним шагом** и передаваться всем
последующим проверкам и выкладке как неизменяемый артефакт с идентификатором, вычисленным
из его содержимого. Ни одна проверка и ни один шаг выкладки SHALL NOT получать контент
самостоятельным обращением к системе управления.

Каждый шаг, работающий с контентом, SHALL записывать идентификатор использованного снимка,
и опубликованное состояние SHALL называть его.

Опубликованное состояние SHALL называть идентификатор **вне разметки страниц** — машинно
читаемым объявлением `/release.json` (поля `commit` и `snapshotId`). Адрес SHALL принадлежать
классу кеширования для адресов состояния (`static-serving`) — иначе объявление отвечает из
кеша. Исключение разметки — не
осторожность: идентификатор меняется с каждой правкой контента, и видимый на странице он
двигал бы визуальные эталоны, снимаемые целой страницей, при неизменной раскладке. Побайтовое
совпадение двух сборок этим доводом не затрагивается — у двух сборок одной пары идентификатор
один и тот же; тот довод относится к метке времени публикации, а она предметом этого
требования не является, и смешивать их нельзя.

Причина: сегодня сайт собирается в обязательном прогоне и при выкладке несколько раз
независимо. При контенте из внешней базы независимые сборки получили бы разные снимки — то
есть проверялся бы один сайт, а публиковался другой, причём расхождение не оставляло бы
следов.

#### Scenario: все шаги прогона используют один снимок

- **WHEN** прогон завершился публикацией
- **THEN** идентификатор снимка, записанный каждым шагом, который работал с контентом,
  одинаков
- **AND** опубликованное состояние называет этот идентификатор

#### Scenario: идентификатор снимка объявлен вне разметки страниц

- **WHEN** опубликовано состояние, собранное из пары «коммит и снимок»
- **THEN** идентификатор снимка доступен в машинно читаемом объявлении опубликованного
  состояния
- **AND** в разметке страниц его нет

#### Scenario: шаг выкладки не обращается к системе управления

- **WHEN** выполняется шаг выкладки
- **THEN** обращений к системе управления не происходит; используется переданный артефакт

### Requirement: Более старое состояние контента не публикуется поверх более нового

Production SHALL compare the snapshot content revision with the provenance high-water mark. A revision below the mark SHALL require explicit operator confirmation and a local command. Distinguish stale capture (a journal record newer than the snapshot's observed record) from restore regression (observed record is latest but revision is below the mark): stale capture always refuses and is recorded; it cannot be overridden by confirming the old snapshot. Tests may run on the latest state, but SHALL NOT publish it automatically. A local publication command checks the current source/snapshot pair; failed checks leave the site unchanged.

Confirming a restored CMS state SHALL append the existing acceptance event and advance the provenance mark. Publishing an older saved site release SHALL record the rollback but SHALL NOT mark CMS content accepted, because the database did not change. After that rollback, calendar or content checks do not return the site automatically; the accepted older site remains until a separate local command publishes the checked current CMS state. Each later restore below the mark requires its own confirmation. This rule preserves the production journal and high-water-mark contract; the staging194 frozen-capture exception is scoped by `cms-content-source`.

#### Scenario: устаревший снимок отменяется без участия человека

- **WHEN** operator candidate snapshot has a journal record newer than its observed record
- **THEN** the local command refuses and records the reason; confirming the old snapshot cannot override staleness

#### Scenario: новое состояние не прошло проверки

- **WHEN** checks for the latest journal state fail
- **THEN** the site remains unchanged and the unpublishable state is reported

#### Scenario: восстановление базы не считается устареванием

- **WHEN** a restored DB snapshot observes the latest journal record but its content revision is below the mark
- **THEN** it is classified as restore regression and requires explicit confirmation

#### Scenario: база восстановлена из резервной копии

- **WHEN** a DB backup is restored and a check runs
- **THEN** the snapshot is below the high-water mark and no publication occurs before confirmation and a local command

#### Scenario: явное подтверждение разрешает публикацию

- **WHEN** a trusted operator confirms a restored state below the mark and starts the local command
- **THEN** acceptance is recorded with the revision and mark, and the current checked pair may publish

#### Scenario: ручная выкладка старой пары не пишет в журнал происхождения

- **WHEN** an operator explicitly rolls back to an older saved site pair
- **THEN** the rollback is recorded, but no CMS acceptance event is added; restoring current CMS content later requires another local command

#### Scenario: после принятого отката обычные прогоны не требуют подтверждения

- **WHEN** a calendar check runs after an accepted rollback on unchanged content
- **THEN** the site does not change automatically; another local command is required to publish

#### Scenario: второй откат подряд снова требует подтверждения

- **WHEN** the CMS database is restored to a still older state after a prior acceptance
- **THEN** publication stops until the operator separately confirms that restore

### Requirement: Внешний триггер не выбирает, что собирать

Аутентифицированное CMS оповещение MAY запросить только проверки canonical source; оно SHALL NOT выбирать ref, SHA, назначение или candidate и SHALL NOT публиковать сайт. Неаутентифицированный запрос игнорируется. Даже успешная проверка требует отдельной локальной команды оператора для публикации.

#### Scenario: запрос без действительной аутентификации игнорируется

- **WHEN** приходит CMS оповещение без действительной аутентификации
- **THEN** проверки не запускаются и сайт не меняется

#### Scenario: параметры запроса не влияют на собираемое

- **WHEN** аутентифицированное оповещение содержит ref, SHA или назначение
- **THEN** параметры игнорируются, CMS может запросить только проверки canonical source, и публикация не происходит

### Requirement: Host helper is installed from a provenance-bound release artifact

The host helper SHALL be packaged as `host-helper.tar.gz` from the existing installer, modules, and configuration templates. For each use, its CI evidence SHALL bind it to the exact SHA admitted by that mode and the successful canonical `main` `Tests` push run and attempt for that SHA. Staging194 static-only SHALL retain its current-head requirement; paired staging194 SHALL retain its selected eligible ancestor revision without a GitHub Release; production SHALL retain the existing current-head or explicitly selected older stable Release rules for the applicable operator path. Artifact retrieval SHALL reuse the existing CMS artifact admission checks: exactly one artifact for the run, unexpired, bound to its workflow run/head SHA, GitHub's digest for the downloaded ZIP verified, and exactly the expected helper payload in that ZIP. The verified payload SHA-256 SHALL be recorded for the operation. CI SHALL upload the artifact without host credentials. Staging194 may use the exact-SHA CI artifact without a GitHub Release; production SHALL use the same payload bytes attached to the GitHub Release, and SHALL verify the Release asset SHA-256 matches the verified CI payload SHA-256. Destination configurations remain separate. Installation SHALL use the existing installer and SHALL NOT replace installed lock/configuration state, weaken admission gates, or introduce a new delivery service or transport. The existing operator has no self-update behavior. Installation SHALL proceed only over an existing channel proven to be permitted for the destination; an unknown or forbidden channel SHALL cause refusal before installation. Calling the installed helper remotely is not by itself evidence that helper-update delivery is available.

#### Scenario: staging194 static-only installs the exact current-head CI artifact

- **WHEN** the exact current canonical `main` head SHA, successful `Tests` push run/attempt, unique unexpired run-bound artifact, downloaded ZIP GitHub digest, and exact expected helper payload all verify, and an existing delivery channel is proven permitted
- **THEN** the existing explicit staging194 publication command obtains/verifies that CI artifact, invokes the existing installer through the proven channel, and continues the existing publication flow
- **AND** staging194-specific configuration remains separate
- **AND** acceptance verifies the actually served release and required routes

#### Scenario: paired staging194 uses an eligible ancestor artifact without a Release

- **WHEN** paired staging194 admits an eligible ancestor SHA under its existing source and CI gates, the helper artifact is bound to that exact SHA and its successful canonical `main` `Tests` run/attempt, artifact integrity checks pass, and a permitted delivery channel is evidenced
- **THEN** the existing paired operation can use the CI artifact without requiring a GitHub Release
- **AND** the admitted SHA remains pinned under the existing paired-operation rules

#### Scenario: production reuses the CI artifact in a GitHub Release

- **WHEN** the verified CI helper payload for a SHA admitted by the existing production mode (including an eligible explicitly selected older stable Release) is attached to its GitHub Release, the canonical `main` push run/attempt is successful for that exact SHA, the Release asset SHA-256 matches the verified CI payload SHA-256, and an existing delivery channel is proven permitted
- **THEN** production installs those same artifact bytes through the existing installer with production-specific configuration

#### Scenario: artifact channel is not permitted

- **WHEN** the artifact channel is forbidden or unknown for the destination, the exact-SHA/CI/integrity evidence is missing, or the production Release asset digest differs from the verified CI payload
- **THEN** the existing publication command refuses before installation or changing installed helper, lock, or configuration state; if no permitted delivery channel can be evidenced, the change remains blocked on that concrete channel decision

