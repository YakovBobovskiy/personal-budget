const authPanel = document.querySelector('#auth');
const authForm = document.querySelector('#auth-form');
const authError = document.querySelector('#auth-error');
const authSubmit = document.querySelector('#auth-submit');
const loginTab = document.querySelector('#show-login');
const registerTab = document.querySelector('#show-register');
const startup = document.querySelector('#startup');
let registration = false;
let budgetVersion = null;
let authBusy = false;

async function accountRequest(path, {method = 'GET', body, version} = {}) {
  const headers = {'X-Budget-Request': '1'};
  if (version) headers['If-Match'] = version;
  if (typeof body === 'string') headers['Content-Type'] = 'application/json';
  let response;
  try {
    response = await fetch('/api/' + path, {method, body, headers, cache: 'no-store', credentials: 'same-origin'});
  } catch {
    throw new Error('Нет связи с сервером. Попробуйте ещё раз.');
  }
  if (!response.ok) {
    const error = new Error(await response.text() || 'Запрос не выполнен.');
    error.status = response.status;
    throw error;
  }
  return response;
}

async function readProfile(response) {
  return Object.fromEntries(new URLSearchParams(await response.text()));
}

async function loadAccountBudget() {
  const response = await accountRequest('budget');
  const values = await response.json();
  if (!Array.isArray(values.operations) || !Array.isArray(values.goals) || !values.limits) {
    throw new Error('Не удалось открыть сохранённый бюджет.');
  }
  budgetVersion = response.headers.get('ETag');
  data = {...values, profile: {name: accountProfile.name}};
}

async function storeAccountBudget() {
  const {operations, limits, goals} = data;
  const response = await accountRequest('budget', {
    method: 'PUT', body: JSON.stringify({operations, limits, goals}), version: budgetVersion
  });
  budgetVersion = response.headers.get('ETag');
}

async function updateAccountName(name) {
  const response = await accountRequest('profile', {method: 'PUT', body: new URLSearchParams({name})});
  accountProfile = await readProfile(response);
}

async function updateAccountPassword({currentPassword, password}) {
  await accountRequest('password', {
    method: 'PUT', body: new URLSearchParams({currentPassword, password})
  });
}

async function updateAccountEmail({email, currentPassword}) {
  const response = await accountRequest('email', {
    method: 'PUT', body: new URLSearchParams({email, currentPassword})
  });
  accountProfile = await readProfile(response);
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
  accountProfile = data = budgetVersion = null;
  startup.hidden = true;
  authForm.reset();
  authPanel.hidden = false;
  showAuthMode(false, message);
  if (focus) authForm.elements.email.focus();
}

async function enterAccount(response, focus = true) {
  accountProfile = await readProfile(response);
  await loadAccountBudget();
  const now = new Date();
  month = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0');
  authForm.reset();
  authPanel.hidden = startup.hidden = true;
  layout.hidden = false;
  route();
  render();
  if (focus) document.querySelector('#page-title').focus();
}

async function logoutAccount() {
  saving = saveButton.disabled = true;
  try {
    await accountRequest('logout', {method: 'POST'});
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
    lockAccount(error.status === 401 ? '' : error.message, false);
  }
}

if (serverMode) initializeAccount();
