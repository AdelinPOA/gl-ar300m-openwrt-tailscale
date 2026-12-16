'use strict';
'require view';
'require rpc';

var callStatus = rpc.declare({ object: 'luci.repeater', method: 'status' });
var callScan = rpc.declare({ object: 'luci.repeater', method: 'scan' });
var callConnect = rpc.declare({
	object: 'luci.repeater',
	method: 'connect',
	params: [ 'ssid', 'password', 'encryption', 'channel', 'bssid', 'macaddr' ]
});
var callDisconnect = rpc.declare({ object: 'luci.repeater', method: 'disconnect' });

return view.extend({
	load: function() { return callStatus(); },

	render: function(st) {
		st = st || {};

		var inSsid = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'placeholder': 'Wi-Fi Name (SSID)' });
		var inPass = E('input', { 'type': 'password', 'class': 'cbi-input-text', 'placeholder': 'Password (leave empty if Open)' });
		var inEnc = E('select', { 'class': 'cbi-input-select' }, [
			E('option', { 'value': 'psk2' }, 'WPA2-PSK (Default)'),
			E('option', { 'value': 'none' }, 'Open (No Password)'),
			E('option', { 'value': 'sae-mixed' }, 'WPA2/WPA3 Mixed')
		]);
		var inChan = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'placeholder': 'Auto (filled on scan)' });
		var inBssid = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'placeholder': 'Optional: Lock to specific AP MAC' });
		var inMac = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'placeholder': 'Optional: Clone MAC (for hotel portals)' });

		var msgBox = E('div', { 'style': 'margin-top:10px;white-space:pre-wrap;font-family:monospace;' });
		var scanBox = E('div', { 'style': 'margin-top:12px;' });

		var doConnect = function() {
			var ssid = inSsid.value.trim();
			if (!ssid) { msgBox.textContent = 'Select a Wi-Fi network or enter an SSID first.'; return; }
			msgBox.textContent = 'Connecting to ' + ssid + '...';
			callConnect(ssid, inPass.value, inEnc.value, inChan.value.trim(), inBssid.value.trim(), inMac.value.trim()).then(function(r) {
				msgBox.textContent = (r && r.output) ? r.output : 'Connecting...';
				setTimeout(function() { window.location.reload(); }, 6000);
			}).catch(function(e) { msgBox.textContent = 'Error: ' + e.message; });
		};

		var doDisconnect = function() {
			msgBox.textContent = 'Disconnecting repeater...';
			callDisconnect().then(function(r) {
				msgBox.textContent = (r && r.output) ? r.output : 'Disconnected.';
				setTimeout(function() { window.location.reload(); }, 3000);
			}).catch(function(e) { msgBox.textContent = 'Error: ' + e.message; });
		};

		var doScan = function() {
			scanBox.textContent = 'Scanning 2.4 GHz Wi-Fi networks...';
			callScan().then(function(res) {
				var list = (res && res.results) || [];
				list.sort(function(a, b) { return (b.signal || -100) - (a.signal || -100); });
				if (!list.length) { scanBox.textContent = 'No networks found. Click Scan again.'; return; }

				var rows = [E('tr', { 'class': 'tr table-titles' }, [
					E('th', { 'class': 'th' }, _('SSID')),
					E('th', { 'class': 'th' }, _('Signal')),
					E('th', { 'class': 'th' }, _('Ch')),
					E('th', { 'class': 'th' }, _('Security')),
					E('th', { 'class': 'th' }, _('Action'))
				])];

				list.forEach(function(ap) {
					if (!ap.ssid) return;
					var sig = ap.signal || -99;
					var sigColor = sig >= -65 ? '#22c55e' : (sig >= -78 ? '#f59e0b' : '#ef4444');
					var isOpen = !(ap.encryption && ap.encryption.enabled);
					var secLabel = isOpen ? 'Open' : 'WPA2/WPA3';

					rows.push(E('tr', { 'class': 'tr' }, [
						E('td', { 'class': 'td' }, E('strong', {}, ap.ssid)),
						E('td', { 'class': 'td' }, E('span', {
							'style': 'display:inline-block;padding:2px 8px;border-radius:10px;color:#fff;font-size:12px;background:' + sigColor
						}, sig + ' dBm')),
						E('td', { 'class': 'td' }, String(ap.channel || '—')),
						E('td', { 'class': 'td' }, secLabel),
						E('td', { 'class': 'td' }, E('button', {
							'class': 'btn cbi-button cbi-button-apply',
							'click': function() {
								inSsid.value = ap.ssid;
								inChan.value = String(ap.channel || '');
								inEnc.value = isOpen ? 'none' : 'psk2';
								inPass.value = '';
								if (isOpen) {
									doConnect();
								} else {
									msgBox.textContent = 'Selected "' + ap.ssid + '" (Ch ' + ap.channel + '). Enter password above and click Connect.';
									inPass.focus();
								}
							}
						}, isOpen ? _('Connect') : _('Select')))
					]));
				});

				scanBox.innerHTML = '';
				scanBox.appendChild(E('table', { 'class': 'table' }, rows));
			}).catch(function(e) { scanBox.textContent = 'Scan error: ' + e.message; });
		};

		var badgeColor = st.connected ? '#22c55e' : '#64748b';

		return E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, _('Wi-Fi Repeater (Simple & Pro)')),
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('Repeater Status')),
				E('table', { 'class': 'table' }, [
					E('tr', { 'class': 'tr' }, [
						E('td', { 'class': 'td left', 'width': '30%' }, _('State')),
						E('td', { 'class': 'td left' }, E('span', {
							'style': 'display:inline-block;padding:2px 10px;border-radius:12px;color:#fff;font-weight:bold;background:' + badgeColor
						}, st.connected ? ('Connected: ' + (st.ssid || '')) : 'Disconnected'))
					]),
					E('tr', { 'class': 'tr' }, [
						E('td', { 'class': 'td left' }, _('Uplink IP / Channel / Signal')),
						E('td', { 'class': 'td left' }, E('code', {}, (st.ip || 'none') + '  |  Ch ' + (st.channel || '—') + '  |  ' + (st.signal || '—') + ' dBm'))
					])
				]),
				E('div', { 'style': 'margin-top:10px;display:flex;gap:8px;flex-wrap:wrap;' }, [
					E('button', { 'class': 'btn cbi-button cbi-button-action', 'click': doScan }, _('Scan Nearby Wi-Fi')),
					E('button', { 'class': 'btn cbi-button cbi-button-reset', 'click': doDisconnect }, _('Disconnect Repeater'))
				])
			]),
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('Connect to Wi-Fi')),
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title' }, _('SSID')),
					E('div', { 'class': 'cbi-value-field' }, inSsid)
				]),
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title' }, _('Password')),
					E('div', { 'class': 'cbi-value-field' }, inPass)
				]),
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title' }, _('Security')),
					E('div', { 'class': 'cbi-value-field' }, inEnc)
				]),
				E('details', { 'style': 'margin:10px 0;' }, [
					E('summary', { 'style': 'cursor:pointer;font-weight:bold;' }, _('Advanced Options (Channel Lock, BSSID, MAC Clone)')),
					E('div', { 'class': 'cbi-value', 'style': 'margin-top:8px;' }, [
						E('label', { 'class': 'cbi-value-title' }, _('Channel Lock')),
						E('div', { 'class': 'cbi-value-field' }, inChan)
					]),
					E('div', { 'class': 'cbi-value' }, [
						E('label', { 'class': 'cbi-value-title' }, _('Lock BSSID (AP MAC)')),
						E('div', { 'class': 'cbi-value-field' }, inBssid)
					]),
					E('div', { 'class': 'cbi-value' }, [
						E('label', { 'class': 'cbi-value-title' }, _('MAC Clone (Hotel Portal)')),
						E('div', { 'class': 'cbi-value-field' }, inMac)
					])
				]),
				E('button', { 'class': 'btn cbi-button cbi-button-apply', 'click': doConnect }, _('Connect')),
				msgBox,
				scanBox
			])
		]);
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
