import { useEffect, useState } from 'react';
import { Box, Button, Field, Flex, SingleSelect, SingleSelectOption, TextInput, Typography } from '@strapi/design-system';
import { useFetchClient } from '@strapi/strapi/admin';

type Connection = {
  id?: string;
  version: number;
  host: string;
  port: number;
  secure: boolean;
  login: string;
  from: string;
  auth: string;
  hasPassword: boolean;
  pending?: string;
};

const statuses = {
  recipient_conflict: 'Версии получателя расходятся. Сверьте адрес и историю изменений с оператором перед подтверждением.',
  unconfigured: 'Почта не настроена', ready: 'Сервис отправки готов', paused: 'Отправка приостановлена',
  expired: 'Ожидаем подтверждения от сервиса отправки', error: 'Ошибка сервиса отправки',
};

type View = {
  ready: boolean;
  automatic: { enabled: boolean; version: number; ready: boolean } | null;
  status: keyof typeof statuses;
  canConnect: boolean;
  canAddress: boolean;
  connection?: Connection;
  recipient: { address: string; version: number; pending?: string };
  addresses?: string[];
  actionId?: string;
  history: { actor: number; time: string; operation: keyof typeof operations; enabled?: boolean; result: keyof typeof outcomes }[];
};

const operations = {
  automatic: 'Автоматическая отправка',
  check: 'Проверка', apply: 'Применение настроек', recipient: 'Подтверждение адреса', test: 'Тестовое письмо',
};
const outcomes = {
  checked: 'проверено', applied: 'применено', accepted: 'принято SMTP', pending: 'запрос',
  blocked: 'заблокировано', limited: 'ограничение частоты', unknown: 'исход неизвестен', error: 'ошибка',
};
const results = {
  checked: 'Проверено. Вход выполнен без отправки письма. Нажмите «Применить» в течение 10 минут.',
  applied: 'Применено. Сервис отправки подтвердил изменение.',
  accepted: 'Принято SMTP. Проверьте получение в почтовом ящике.',
  unknown: 'Исход неизвестен. Обновите состояние и проверьте почту перед повтором.',
  blocked: 'Операция недоступна. Проверьте применённые настройки и доступ к сервису отправки.',
  limited: 'Слишком много запросов. Повторите через минуту.',
  error: 'Ошибка. Проверьте параметры подключения и доступ к почте.',
};
type Response = { result: keyof typeof results; draftId?: string };
const api = '/admin/payment-mail';

export default function PaymentMail() {
  const client = useFetchClient();
  const [view, setView] = useState<View>();
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState('');
  const [acknowledged, setAcknowledged] = useState(false);
  const [draft, setDraft] = useState('');
  const [password, setPassword] = useState('');
  const [address, setAddress] = useState('');
  const [profile, setProfile] = useState({ host: '', port: '', login: '' });

  async function load() {
    const { data } = await client.get<View>(api);
    setView(data);
    setAcknowledged(false);
    setAddress(data.recipient.pending ?? data.recipient.address);
    setDraft('');
    setPassword('');
    const connection = data.connection;
    if (connection) setProfile({ host: connection.host, port: String(connection.port), login: connection.login });
  }

  async function refresh() {
    setBusy(true);
    setMessage('');
    try {
      await load();
    } catch {
      setView(undefined);
      setMessage('Нет доступа к настройкам почты или защищённое хранилище ещё не подготовлено.');
    } finally { setBusy(false); }
  }
  useEffect(() => { void refresh(); }, []);

  const connection = view?.connection;
  const recipient = view?.recipient;
  const dirty = Boolean(connection && (password || draft || connection.host !== profile.host ||
    String(connection.port) !== profile.port || connection.login !== profile.login));
  const recover = view?.status === 'recipient_conflict';
  const addressChanged = recipient?.address !== address;
  const disabled = busy || !view?.ready;
  const pending = connection?.pending || recipient?.pending;
  const mode = view?.automatic;
  const canEnable = mode?.ready && connection?.id && recipient?.version &&
    view?.addresses?.includes(recipient.address) && !dirty && !pending && !addressChanged && !recover;

  async function send(operation: string, body: object) {
    if (busy) return;
    setBusy(true);
    setMessage('');
    setPassword('');
    setDraft('');
    try {
      const { data } = await client.post<Response>(api + '/' + operation, body);
      if (operation === 'check') setDraft(data.draftId ?? '');
      else await load();
      setMessage(operation === 'automatic' && data.result !== 'applied'
        ? 'Изменение режима не подтверждено. Сверьте состояние перед повтором.'
        : results[data.result]);
    } catch (reason) {
      const error = reason as { status?: number; response?: { status?: number } };
      const code = error?.status ?? error?.response?.status;
      if (code === 403 || code === 401) {
        setView(undefined);
        setMessage('Нет доступа к настройкам почты. Обновите состояние.');
        return;
      }
      if (operation === 'automatic') {
        setView(previous => previous && { ...previous, automatic: null });
        setMessage(code === 409
          ? 'Настройки устарели или сервис не готов. Обновите состояние.'
          : 'Изменение режима не подтверждено. Обновите состояние.');
        return;
      }
      setMessage(code === 429 ? results.limited :
        code === 409 ? 'Настройки устарели. Обновите состояние и повторите проверку.' :
          code === 400 ? 'Проверьте параметры. Разрешены только утверждённые настройки Яндекса.' :
            operation === 'test' ? results.unknown : 'Операция не подтверждена. Обновите состояние.');
    } finally { setBusy(false); }
  }

  return (
    <Box padding={6} background="neutral0">
      <Flex direction="column" alignItems="stretch" gap={4} maxWidth="680px">
        <Typography tag="h1" variant="alpha">Почта</Typography>
        <Typography>Без почты регистрация и оплата продолжают работать.</Typography>
        {view && <Typography variant="omega" fontWeight="bold">
          {view.ready ? statuses[view.status] : 'Канал связи с сервисом отправки ещё не настроен.'}
        </Typography>}
        <Flex gap={2} wrap="wrap">
          <Button variant="tertiary" disabled={busy} onClick={refresh}>Обновить состояние</Button>
          {busy && <Typography>Ожидание ответа…</Typography>}
        </Flex>
        {view && <Box padding={4} background="neutral100" hasRadius>
          <Flex direction="column" alignItems="stretch" gap={3}>
            <Typography tag="h2" variant="beta">Подтверждения с формы оплаты</Typography>
            <Typography fontWeight="bold" role="status">
              {!mode ? 'Режим отправки неизвестен. Обновите состояние.' :
                mode.enabled ? 'Автоматическая отправка включена' : 'Автоматическая отправка выключена'}
            </Typography>
            {mode?.enabled && <>
              {!mode.ready && <Typography>Сервис пока не готов к отправке.</Typography>}
              <Typography>Ожидающие письма будут отменены при выключении. Начатую передачу отозвать нельзя.</Typography>
              <Flex><Button variant="danger-light" disabled={busy}
                onClick={() => send('automatic', { enabled: false, version: mode.version })}>
                Выключить автоматическую отправку
              </Button></Flex>
            </>}
            {mode && !mode.enabled && <>
              {canEnable ? <>
                <Typography>Новые подтверждения с данными формы и документами будут поступать на {recipient.address}.</Typography>
                <label>
                  <input type="checkbox" checked={acknowledged} disabled={busy}
                    onChange={event => setAcknowledged(event.target.checked)} />{' '}
                  <Typography>Согласованы текст согласия и бессрочное хранение писем с вложениями.
                    Срок хранения временных копий в очереди и у почтового сервиса — до 24 часов.</Typography>
                </label>
              </> : <Typography>Примените настройки подключения, подтвердите адрес и обновите состояние.</Typography>}
              <Flex><Button disabled={busy || !canEnable || !acknowledged}
                onClick={() => send('automatic', {
                  enabled: true, version: mode.version, acknowledged,
                  connectionId: connection?.id, recipientVersion: recipient?.version, recipientAddress: recipient?.address,
                })}>
                Включить автоматическую отправку
              </Button></Flex>
            </>}
          </Flex>
        </Box>}
        {view && connection && <>
          <Typography tag="h2" variant="beta">Подключение</Typography>
          <Typography>Отправитель {connection.from}. Разрешён только профиль Яндекс Почты.</Typography>
          {(['host','port','login'] as const).map(field =>
            <Field.Root name={field} key={field}>
              <Field.Label>{{ host: 'Сервер SMTP', port: 'Порт', login: 'Логин' }[field]}</Field.Label>
              <TextInput name={field} autoComplete="off" disabled={disabled || !!connection.pending}
                value={profile[field]} onChange={event => {
                  setProfile({ ...profile, [field]: event.target.value });
                  setDraft('');
                  setMessage('');
                }} />
            </Field.Root>)}
          <Field.Root name="secure">
            <Field.Label>Защита соединения</Field.Label>
            <SingleSelect value="tls" disabled={disabled}><SingleSelectOption value="tls">SSL/TLS</SingleSelectOption></SingleSelect>
          </Field.Root>
          <Field.Root name="auth">
            <Field.Label>Авторизация</Field.Label>
            <SingleSelect value={connection.auth} disabled={disabled}>
              <SingleSelectOption value="app-password">Пароль приложения</SingleSelectOption>
            </SingleSelect>
          </Field.Root>
          <Field.Root name="password" hint="Не вводите основной пароль от ящика. Сохранённое значение скрыто.">
            <Field.Label>{connection.hasPassword ? 'Заменить пароль приложения' : 'Пароль приложения'}</Field.Label>
            <TextInput name="password" type="password" autoComplete="new-password" value={password}
              placeholder={connection.hasPassword ? 'Задан' : ''} disabled={disabled || !!connection.pending}
              onChange={event => { setPassword(event.target.value); setDraft(''); setMessage(''); }} />
            <Field.Hint />
          </Field.Root>
          {connection.pending && <Typography>Ожидаем подтверждения подключения. Если связь восстановлена, повторите применение.</Typography>}
          <Flex gap={2} wrap="wrap">
            <Button disabled={disabled || !!connection.pending || addressChanged || (!password && !connection.hasPassword)}
              variant="secondary" onClick={() => send('check', {
                ...profile, port: Number(profile.port), secure: connection.secure, auth: connection.auth,
                from: connection.from, password, version: connection.version,
              })}>Проверить подключение</Button>
            <Button disabled={disabled || addressChanged || !(draft || connection.pending)}
              onClick={() => send('apply', { version: connection.version, draftId: draft || connection.pending })}>
              {connection.pending ? 'Повторить применение' : 'Применить'}
            </Button>
          </Flex>
        </>}
        {view && recipient && <>
          <Typography tag="h2" variant="beta">Получатель подтверждений с формы оплаты</Typography>
          <Typography>{recipient.version ? 'Подтверждённый адрес — ' + recipient.address : 'Подтвердите адрес info@ikpk.su.'}</Typography>
          {view.canAddress && <>
            <Field.Root name="recipient">
              <Field.Label>Адрес ИКПК</Field.Label>
              <SingleSelect value={address} disabled={disabled || dirty || !!recipient.pending}
                onChange={value => { setAddress(String(value)); setMessage(''); }}>
                {view.addresses?.filter(item => recipient.version || item === recipient.address)
                  .map(item => <SingleSelectOption key={item} value={item}>{item}</SingleSelectOption>)}
              </SingleSelect>
            </Field.Root>
            {(addressChanged || recover) && <Typography>После смены версии ожидающие письма прежнему получателю будут отменены.</Typography>}
            <Flex><Button disabled={disabled || dirty || !view.addresses?.includes(address) ||
              (!!recipient.version && !addressChanged && !recipient.pending && !recover)}
              onClick={() => send('recipient', { address, version: recipient.version, ...(recover ? { recover: true } : {}) })}>
              {recover ? 'Подтвердить после сверки' : recipient.pending ? 'Повторить подтверждение' : 'Подтвердить получателя'}
            </Button></Flex>
          </>}
          {recipient.pending && <Typography>Ожидаем подтверждения нового адреса от сервиса отправки.</Typography>}
          {view.canConnect && <>
            <Typography tag="h2" variant="beta">Проверка отправки</Typography>
            <Typography>Одно письмо на подтверждённый адрес без данных посетителей и вложений.</Typography>
            <Flex><Button variant="secondary" disabled={disabled || dirty || !!pending || recover || addressChanged || !view.actionId}
              onClick={() => send('test', {
                actionId: view.actionId, connectionId: connection?.id, recipientVersion: recipient.version,
              })}>Отправить тестовое письмо</Button></Flex>
          </>}
        </>}
        <div role="status"><Typography fontWeight="bold">{message}</Typography></div>
        {view && view.history.length > 0 && <details>
          <summary><Typography>Последние действия</Typography></summary>
          {view.history.map((item, index) => <Box key={index} paddingTop={2}>
            <Typography>{new Date(item.time).toLocaleString('ru-RU')} · Администратор №{item.actor} · {operations[item.operation]}
              {item.operation === 'automatic' && (item.enabled ? ' (включение)' : ' (выключение)')} — {outcomes[item.result]}</Typography>
          </Box>)}
        </details>}
      </Flex>
    </Box>
  );
}
