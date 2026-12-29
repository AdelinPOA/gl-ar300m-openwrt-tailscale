'use strict';
// First setup of a new router: one form for the passwords, the Wi-Fi name and the country.

wireEye('setup-pass-eye', 'setup-pass');
wireEye('setup-key-eye', 'setup-key');

function showSetup() {
  $('login-form').classList.add('hidden');
  $('setup-form').classList.remove('hidden');
  fillCountries($('setup-country'), '<option value="">Choose...</option>');
  $('setup-country').value = guessCountry();
  document.title = 'Set up - POA-WRT';
  $('setup-pass').focus();
}

async function startSetup() {
  if (SID) return;
  try {
    const st = await ubus('luci.poaui', 'setup_state');
    if (!st.setup) return;
    const r = await ubus('session', 'login', { username: 'root', password: '' });
    if (!r.ubus_rpc_session) return;
    SID = r.ubus_rpc_session;
    const ap = await ubus('luci.poaui', 'ap_get');
    $('setup-ssid').value = ap.ssid || '';
    showSetup();
  } catch (e) { SID = ''; }
}

$('setup-form').onsubmit = async (e) => {
  e.preventDefault();
  const pass = $('setup-pass').value, ssid = $('setup-ssid').value.trim(), key = $('setup-key').value;
  const country = $('setup-country').value;
  const plain = /^[\x20-\x7e]+$/;
  const err = pass.length < 8 || !plain.test(pass) ? 'The router password needs at least 8 characters, without accents.'
    : !ssid ? 'Enter a Wi-Fi name.'
      : key.length < 8 || !plain.test(key) ? 'The Wi-Fi password needs at least 8 characters, without accents.'
        : key === 'goodlife' ? 'Choose another Wi-Fi password: this one is printed on every router.'
          : !country ? 'Choose the country you are in.' : '';
  $('setup-err').textContent = err;
  if (err) return;

  $('setup-btn').disabled = true;
  $('setup-btn').textContent = 'Saving...';
  try {
    const p = await ubus('luci', 'setPassword', { username: 'root', password: pass });
    if (!p.result) throw new Error('The router password was not saved. Try again.');
    const r = await ubus('luci.poaui', 'setup_apply', { ssid, key, country, zonename: browserZone() });
    if (r.rc !== 0) throw new Error(r.output || 'The setup failed.');
    $('setup-form').classList.add('hidden');
    $('setup-done').classList.remove('hidden');
    $('setup-done-msg').textContent = `The Wi-Fi restarts now. Join '${ssid}' with your new Wi-Fi password, then come back here and sign in with your router password.`;
    $('setup-login-btn').focus();
    SID = '';
  } catch (ex) {
    $('setup-err').textContent = `${ex.message} Nothing you typed is lost: press Finish setup again.`;
  }
  $('setup-btn').disabled = false;
  $('setup-btn').textContent = 'Finish setup';
};

$('setup-login-btn').onclick = () => {
  $('setup-done').classList.add('hidden');
  $('login-form').classList.remove('hidden');
  $('login-pass').focus();
};

startSetup();
