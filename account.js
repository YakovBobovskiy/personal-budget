const authPanel = document.querySelector('#auth');
const authForm = document.querySelector('#auth-form');
const authError = document.querySelector('#auth-error');
const authSubmit = document.querySelector('#auth-submit');
const loginTab = document.querySelector('#show-login');
const registerTab = document.querySelector('#show-register');
const startup = document.querySelector('#startup');
let registration = false;
let authBusy = false;
let accountGeneration = 0;
let syncRun = null;
let syncState = '';
const activeAccountKey = 'personal-budget.active-account';
const replicaKey = id => 'personal-budget.replica.' + id;
const syncNotice = document.querySelector('#sync-notice');
const syncMessage = document.querySelector('#sync-message');
const syncRetry = document.querySelector('#sync-retry');

async function accountRequest(path, {method = 'GET', body, version, accountId} = {}) {
  const headers = {'X-Budget-Request': '1'};
  if (version) headers['If-Match'] = version;
  if (accountId) headers['X-Budget-Account'] = accountId;
  if (typeof body === 'string') headers['Content-Type'] = 'application/json';
  let response;
  try {
    response = await fetch('/api/' + path, {
      method, body, headers, cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(6000)
    });
  } catch {
    throw Object.assign(new Error('Нет связи с сервером. Попробуйте ещё раз.'), {offline: true});
  }
  if (!response.ok) {
    const error = new Error(await response.text() || 'Запрос не выполнен.');
    error.status = response.status;
    throw error;
  }
  return response;
}

async function readProfile(response) {
  const profile = Object.fromEntries(new URLSearchParams(await response.text()));
  profile.offlineUntil = Number(profile.offlineUntil);
  if (!/^[\da-f-]{36}$/.test(profile.id) || !Number.isFinite(profile.offlineUntil)) {
    throw new Error('Сервер не передал данные кабинета.');
  }
  return profile;
}

async function fetchBudget(id) {
  const response = await accountRequest('budget', {accountId: id});
  const budget = await response.json();
  const version = response.headers.get('ETag');
  if (!Array.isArray(budget.operations) || !Array.isArray(budget.goals) || !budget.limits || !version) {
    throw new Error('Не удалось открыть сохранённый бюджет.');
  }
  return {budget, version};
}

function withLock(name, work) {
  return navigator.locks ? navigator.locks.request(name, work) : Promise.resolve().then(work);
}

function writeReplica(id, replica) {
  try {
    localStorage.setItem(replicaKey(id), JSON.stringify(replica));
  } catch {
    throw new Error('Браузер не смог сохранить бюджет. Проверьте доступное место и настройки хранилища.');
  }
  return replica;
}

function readReplica(id) {
  return readStorage(replicaKey(id));
}

function showReplica(replica) {
  if (!accountProfile || !replica) return;
  const changed = !data || !sameValue(budgetValues(data), replica.budget) ||
    data.profile.name !== accountProfile.name;
  data = {...structuredClone(replica.budget), profile: {name: accountProfile.name}};
  if (changed) budgetChanges.dispatchEvent(new Event('budget'));
  budgetChanges.dispatchEvent(new Event('sync'));
}

function rememberAccount(profile) {
  localStorage.setItem(activeAccountKey, JSON.stringify(profile));
}

function forgetAccount(id) {
  try {
    const saved = readStorage(activeAccountKey);
    if (!saved || saved.id === id) localStorage.removeItem(activeAccountKey);
  } catch {}
}

async function saveAccountBudget(previous, next) {
  const id = accountProfile.id;
  return withLock(replicaKey(id), () => {
    const replica = readReplica(id);
    if (!replica) throw new Error('Локальная копия бюджета недоступна.');
    const {budget, conflicts} = mergeBudgets(previous, next, replica.budget);
    const saved = writeReplica(id, {base: replica.base, budget});
    return {saved, conflicts};
  });
}

function setSyncState(state) {
  syncState = state;
  budgetChanges.dispatchEvent(new Event('sync'));
}

function renderSync() {
  const replica = accountProfile && readReplica(accountProfile.id);
  const pending = replica && !sameValue(replica.base, replica.budget);
  const message = {
    offline: pending ? 'Нет связи с сервером. Изменения сохранены в браузере.' : 'Автономный режим. Открыта локальная копия.',
    error: 'Синхронизация не завершена. Повторите попытку.',
    syncing: pending ? 'Синхронизация изменений…' : ''
  }[syncState] || (pending ? 'Изменения ожидают синхронизации.' : '');
  syncNotice.hidden = !accountProfile || !message;
  if (syncMessage.textContent !== message) syncMessage.textContent = message;
  syncRetry.disabled = syncState === 'syncing';
}

async function synchronize(id, generation) {
  const current = () => generation === accountGeneration && accountProfile?.id === id;
  let conflicts = 0;
  for (let attempt = 0; attempt < 4 && current(); attempt++) {
    const remote = await fetchBudget(id);
    if (!current()) return;
    const outgoing = await withLock(replicaKey(id), () => {
      if (!current()) return null;
      const replica = readReplica(id);
      if (!replica) throw new Error('Локальная копия бюджета недоступна.');
      const merged = mergeBudgets(replica.base, replica.budget, remote.budget);
      conflicts += merged.conflicts;
      const next = {base: remote.budget, budget: merged.budget};
      if (!sameValue(replica, next)) writeReplica(id, next);
      showReplica(next);
      return next.budget;
    });
    if (!outgoing || !current()) return;
    if (!sameValue(outgoing, remote.budget)) {
      try {
        await accountRequest('budget', {
          method: 'PUT', body: JSON.stringify(outgoing), version: remote.version, accountId: id
        });
      } catch (error) {
        if (error.status === 409) continue;
        throw error;
      }
      const pending = await withLock(replicaKey(id), () => {
        if (!current()) return false;
        const latest = readReplica(id);
        const saved = writeReplica(id, {base: outgoing, budget: latest.budget});
        showReplica(saved);
        return !sameValue(saved.base, saved.budget);
      });
      if (pending) continue;
    }
    if (conflicts && current()) announce('При совпавших правках сохранена версия из этого браузера.');
    return;
  }
  if (current()) throw new Error('Бюджет меняется в другом окне. Синхронизация повторится.');
}

function syncAccount() {
  if (!accountProfile || syncRun) return;
  const {id, offlineUntil} = accountProfile;
  const generation = accountGeneration;
  const current = () => generation === accountGeneration;
  if (!navigator.onLine) {
    if (Date.now() >= offlineUntil) lockAccount('Войдите снова после подключения к серверу.');
    else setSyncState('offline');
    return;
  }
  setSyncState('syncing');
  const run = withLock(replicaKey(id) + '.sync', () => synchronize(id, generation));
  syncRun = run;
  run.then(() => {
    if (current()) setSyncState('');
  }).catch(error => {
    if (!current()) return;
    if (error.status === 401 || (error.offline && Date.now() >= offlineUntil)) {
      lockAccount('Войдите снова. Правки на этом устройстве сохранены.');
    } else {
      if (error.offline) setSyncState('offline');
      else setSyncState('error');
    }
  }).finally(() => {
    if (syncRun === run) syncRun = null;
  });
}

async function updateAccountName(name) {
  const response = await accountRequest('profile', {
    method: 'PUT', body: new URLSearchParams({name}), accountId: accountProfile.id
  });
  accountProfile = await readProfile(response);
  rememberAccount(accountProfile);
}

async function updateAccountPassword({currentPassword, password}) {
  await accountRequest('password', {
    method: 'PUT', body: new URLSearchParams({currentPassword, password}), accountId: accountProfile.id
  });
}

async function updateAccountEmail({email, currentPassword}) {
  const response = await accountRequest('email', {
    method: 'PUT', body: new URLSearchParams({email, currentPassword}), accountId: accountProfile.id
  });
  accountProfile = await readProfile(response);
  rememberAccount(accountProfile);
}

function showAuthMode(createAccount, message = '') {
  registration = createAccount;
  const {name, password, confirmation} = authForm.elements;
  for (const [label, field] of [['registration-name', name], ['registration-confirm', confirmation]]) {
    document.getElementById(label).hidden = !createAccount;
    field.disabled = !createAccount;
    field.required = createAccount;
  }
  document.querySelector('#auth-title').textContent = createAccount ? 'Создать аккаунт' : 'Вход в кабинет';
  loginTab.setAttribute('aria-pressed', String(!createAccount));
  registerTab.setAttribute('aria-pressed', String(createAccount));
  password.autocomplete = createAccount ? 'new-password' : 'current-password';
  password.minLength = createAccount ? 12 : 1;
  confirmation.minLength = 12;
  password.value = confirmation.value = '';
  authForm.querySelectorAll('[data-action=toggle-password]').forEach(button => setPasswordVisibility(button, false));
  authSubmit.textContent = createAccount ? 'Зарегистрироваться' : 'Войти';
  authError.textContent = message;
  document.title = (createAccount ? 'Регистрация' : 'Вход') + ' | Личный бюджет';
}

function lockAccount(message = '', focus = true) {
  if (dialog.open) dialog.close();
  if (mobileOpen) dismissMobile(false);
  layout.hidden = true;
  content.replaceChildren();
  status.textContent = '';
  forgetAccount(accountProfile?.id || readStorage(activeAccountKey)?.id);
  accountGeneration++;
  syncRun = null;
  accountProfile = data = null;
  setSyncState('');
  startup.hidden = true;
  authForm.reset();
  authPanel.hidden = false;
  showAuthMode(false, message);
  if (focus) authForm.elements.email.focus();
}

async function enterAccount(response, focus = true) {
  const profile = await readProfile(response);
  const replica = await withLock(replicaKey(profile.id), async () => {
    const saved = readReplica(profile.id);
    if (saved) return saved;
    const {budget} = await fetchBudget(profile.id);
    return writeReplica(profile.id, {base: budget, budget});
  });
  rememberAccount(profile);
  openAccount(profile, replica, focus);
  syncAccount();
}

function openAccount(profile, replica, focus) {
  accountGeneration++;
  syncRun = null;
  accountProfile = profile;
  data = null;
  const now = new Date();
  month = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0');
  authForm.reset();
  authPanel.hidden = startup.hidden = true;
  layout.hidden = false;
  route();
  showReplica(replica);
  if (focus) document.querySelector('#page-title').focus();
}

async function logoutAccount() {
  saving = saveButton.disabled = true;
  try {
    await accountRequest('logout', {method: 'POST', accountId: accountProfile.id});
    history.replaceState(null, '', '#overview');
    lockAccount();
  } catch (error) {
    formError.textContent = error.message;
  } finally {
    saving = saveButton.disabled = false;
  }
}

loginTab.addEventListener('click', () => showAuthMode(false));
registerTab.addEventListener('click', () => showAuthMode(true));
authForm.addEventListener('input', () => { authError.textContent = ''; });
authForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (authBusy) return;
  const values = new URLSearchParams(new FormData(authForm));
  if (registration && values.get('password') !== values.get('confirmation')) {
    authError.textContent = 'Пароли не совпадают.';
    authForm.elements.confirmation.focus();
    return;
  }
  values.delete('confirmation');
  authBusy = authSubmit.disabled = loginTab.disabled = registerTab.disabled = true;
  authError.textContent = '';
  try {
    const response = await accountRequest(registration ? 'register' : 'login', {method: 'POST', body: values});
    await enterAccount(response);
  } catch (error) {
    authError.textContent = error.message;
  } finally {
    authBusy = authSubmit.disabled = loginTab.disabled = registerTab.disabled = false;
  }
});

async function initializeAccount() {
  startup.hidden = false;
  try {
    await enterAccount(await accountRequest('session'), false);
  } catch (error) {
    const profile = readStorage(activeAccountKey);
    const replica = profile && readReplica(profile.id);
    if (error.offline && replica && Date.now() < profile.offlineUntil) {
      openAccount(profile, replica, false);
      setSyncState('offline');
      return;
    }
    lockAccount(error.status === 401 ? '' : error.message, false);
  }
}

if (serverMode) {
  budgetChanges.addEventListener('sync', renderSync);
  syncRetry.addEventListener('click', syncAccount);
  window.addEventListener('online', syncAccount);
  window.addEventListener('offline', () => setSyncState('offline'));
  window.addEventListener('focus', syncAccount);
  window.addEventListener('storage', event => {
    if (!accountProfile) return;
    if (event.key === activeAccountKey) {
      const profile = readStorage(activeAccountKey);
      if (profile?.id !== accountProfile.id) lockAccount('Войдите, чтобы открыть бюджет.');
      else {
        accountProfile = profile;
        budgetChanges.dispatchEvent(new Event('budget'));
      }
    } else if (event.key === replicaKey(accountProfile.id)) {
      showReplica(readReplica(accountProfile.id));
    }
  });
  window.setInterval(syncAccount, 12000);
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js', {updateViaCache: 'none'}).catch(error => {
      console.warn('Не удалось подготовить автономный запуск.', error);
    });
  }
  initializeAccount();
}
