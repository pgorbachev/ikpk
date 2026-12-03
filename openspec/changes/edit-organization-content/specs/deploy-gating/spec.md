## MODIFIED Requirements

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
предыдущим сохранённым релизам, кроме управляемых PDF сайта. Это безопасно именно для этого
класса имён: имя несёт хеш, поэтому старое имя не может отдать новое содержимое, и класс
неизменяемого кеширования от такой раздачи не страдает. Для адресов без хеша в имени
подобная раздача SHALL NOT вводиться — там старое имя означало бы старое содержимое под
действующим адресом.

**Окно доступности названо числом и мерой, в которой оно вообще существует.** Мера —
**общее количество каталогов релизов на хосте, включая действующий, и оно SHALL быть не меньше
пяти**: действующий плюс **четыре предыдущих**.

Файлы с хешем содержимого в имени, за исключением управляемых PDF, SHALL оставаться доступными для **всех** сохранённых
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
предыдущий релиз сохранён и возврат к нему атомарен при прохождении проверки совместимости; оно не
обещает, что возврат произойдёт сам. Автоматический возврат — отдельный долг, и он назван,
а не подразумевается закрытым.

Публичные версии из «Документов» SHALL NOT выдаваться из ранее сохранённых релизов. Перед каждым переключением, включая ручную выкладку, повторную публикацию снимка, восстановление и откат, допуск SHALL проверять, что ссылки на эти PDF работают в целевом релизе, снятые адреса останутся закрыты, а действующая оферта доступна в роли сборки с формой оплаты. При несовместимости допуск SHALL отказать до переключения и назвать документ. Проверка установленного релиза SHALL работать без CMS. Для управляемых PDF активация SHALL неделимо выбирать один набор страниц, разрешённых адресов и снятых адресов. Состояние активации SHALL переживать прерывание процесса. Проверки страниц и PDF, от которых зависит допуск, SHALL выполняться на запечатанном кандидате до публичной активации. Если процесс остановился или внешняя проверка не прошла после активации, восстановление SHALL использовать фактически активированное состояние и SHALL NOT переключаться на несовместимую версию. По адресам управляемых PDF из снимка проверка SHALL различать ожидаемый действующий файл и ожидаемое снятие. Для остальных публичных медиа SHALL сохраняться проверка доступности.

#### Scenario: релиз переключается во время запроса

- **WHEN** запрос приходит в момент переключения релиза
- **THEN** этот ответ отдан целиком из одного релиза — прежнего или нового

#### Scenario: страница получена из прежнего релиза, её файлы запрошены после переключения

- **WHEN** разметка отдана из прежнего релиза, а её стили и скрипты с хешем
  содержимого в имени запрошены уже после переключения
- **THEN** эти файлы отдаются кодом 200 из сохранённого прежнего релиза, а не 404
- **AND** проверка выполняется многозапросной загрузкой страницы, а не одним запросом:
  одним запросом этот случай не наблюдаем вовсе

#### Scenario: файл четвёртого предыдущего релиза ещё доступен

- **WHEN** запрошен файл стилей или скрипт с хешем содержимого в имени из четвёртого предыдущего релиза —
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

- **WHEN** выкладка завершилась и предыдущий релиз проходит проверку совместимости
- **THEN** предыдущий релиз доступен для возврата, и переключение на него — то же неделимое
  действие

#### Scenario: Явно подтверждённый совместимый откат

- **WHEN** оператор явно подтверждает откат на установленный релиз, который проходит проверку совместимости управляемых PDF
- **THEN** сайт атомарно переключается на выбранный релиз и диалог оплаты в нём открывает действующую оферту
- **AND** снятые URL по-прежнему отвечают 404 или 410

#### Scenario: Старый релиз указывает на снятый файл

- **WHEN** оператор пытается переключить сайт на установленный релиз со ссылкой на заменённую оферту
- **THEN** допуск отклоняет переключение, объясняет причину и сохраняет действующий релиз и оферту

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

### Requirement: Ручная публикация остаётся доступной

Публикация доступна только явной локальной команде доверенного оператора. GitHub `workflow_dispatch`, `workflow_run`, CMS webhook и календарное событие SHALL NOT публиковать сайт. Команда SHALL закрепить назначение и source до исполнения candidate code, проверить admission по предыдущему требованию, построить static candidate на сервере из admitted SHA как непривилегированный пользователь, выполнить local candidate checks для sealed snapshot и записать их исход вместе с source, snapshot и digest. Browser checks SHALL use the same sealed static bytes later served; canonical CI run proves the source SHA, а local checks prove the captured content pair. Для paired staging194 rehearsal CMS update и static publication используют один operation ID и fence; global commit разрешён только после приёмки обоих. До commit разрешена только явная recovery; после commit восстановление старой DB запрещено. Существующие production rules для provenance, freshness и подтверждённого rollback сохраняются за пределами scoped staging194 исключений.

Для staging194 static-only и production-static команда использует свежий read-only CMS/content/media capture и выполняет необходимые локальные и browser checks той же static-кандидатуры. Она SHALL switch только `currentStatic`; CMS release/symlink, service, environment, DB/WAL, uploads и CMS identities SHALL оставаться неизменными. Режим не требует CMS-кандидата, CMS-миграции, paired CMS/static SHA или writer fence; отдельный durable journal сохраняет старый static tree, а rollback требует явной причины и восстанавливает его только если pointer всё ещё указывает на принятый candidate. Production-static запрещает CMS-mutating commands. Paired staging194 rehearsal uses the source admission defined above; ordinary production admission remains unchanged.

Для ручной публикации, включая выбор прежнего тега, совместимость управляемых PDF SHALL проверяться по требованиям о переключении релиза. Явный выбор или подтверждение SHALL NOT обходить эту проверку.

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

#### Scenario: проверка проходит без команды публикации

- **WHEN** календарная проверка или проверка изменения контента проходит успешно, а оператор не запускает явную локальную команду публикации
- **THEN** указатель `currentStatic` и идентификатор опубликованного релиза сохраняются

### Requirement: Более старое состояние контента не публикуется поверх более нового

Production SHALL compare the snapshot content revision with the provenance high-water mark. A revision below the mark SHALL require explicit operator confirmation and a local command. Distinguish stale capture (a journal record newer than the snapshot's observed record) from restore regression (observed record is latest but revision is below the mark): stale capture always refuses and is recorded; it cannot be overridden by confirming the old snapshot. Tests may run on the latest state, but SHALL NOT publish it automatically. A local publication command checks the current source/snapshot pair; failed checks leave the site unchanged.

Confirming a restored CMS state SHALL append the existing acceptance event and advance the provenance mark. Publishing an older saved site release SHALL record the rollback but SHALL NOT mark CMS content accepted, because the database did not change. After that rollback, calendar or content checks do not return the site automatically; the accepted older site remains until a separate local command publishes the checked current CMS state. Each later restore below the mark requires its own confirmation. This rule preserves the production journal and high-water-mark contract; the staging194 frozen-capture exception is scoped by `cms-content-source`.

Подтверждение восстановленной ревизии SHALL NOT обходить проверку совместимости управляемых PDF. Если кандидат содержит ссылку на снятый файл или оферта формы недоступна, переключение SHALL отклоняться.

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


#### Scenario: Подтверждение несовместимого восстановления

- **WHEN** оператор подтверждает публикацию старого снимка или восстановленной ревизии, содержащих ссылку на снятую оферту
- **THEN** допуск отклоняет публикацию до переключения, называет несовместимый документ и сохраняет действующую форму оплаты
