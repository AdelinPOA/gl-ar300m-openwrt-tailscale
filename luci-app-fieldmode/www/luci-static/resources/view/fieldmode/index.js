'use strict';
'require view';
'require rpc';

var callStatus = rpc.declare({ object: 'luci.fieldmode', method: 'status' });
var callApply = rpc.declare({
	object: 'luci.fieldmode',
	method: 'apply',
	params: [ 'mode', 'ot_ip', 'ot_netmask', 'ot_gateway', 'ot_routes', 'l2_client' ]
});
var callProbe = rpc.declare({ object: 'luci.fieldmode', method: 'probe', params: [ 'ot_ip' ] });
var callSaveProfile = rpc.declare({
	object: 'luci.fieldmode',
	method: 'save_profile',
	params: [ 'name', 'mode', 'ot_ip', 'ot_netmask', 'ot_gateway', 'ot_routes' ]
});
var callDeleteProfile = rpc.declare({ object: 'luci.fieldmode', method: 'delete_profile', params: [ 'id' ] });
var callJobStatus = rpc.declare({ object: 'luci.fieldmode', method: 'job_status', params: [ 'job_id' ] });

function pollFieldJob(res) {
	if (!res || !res.pending || !res.job_id) return Promise.resolve(res);
	var jobId = res.job_id;
	var deadline = Date.now() + 45000;
	var tick = function() {
		if (Date.now() >= deadline) return Promise.resolve(res);
		return new Promise(function(resolve) { setTimeout(resolve, 1000); }).then(function() {
			return callJobStatus(jobId);
		}).then(function(st) {
			if (!st || st.status === 'not_found') return res;
			if (st.status === 'done' && st.result) return st.result;
			if (st.status === 'error') return { rc: 1, output: st.error || 'Background job failed', error: st.error || 'Background job failed' };
			return tick();
		});
	};
	return tick();
}

var MODE_LABELS = {
	travel: 'Travel / Hotel Router',
	krones_line: 'Krones Line (Multi-Machine OT NAT)',
	krones_machine: 'Krones Machine (PROFINET 192.168.0.x NAT)',
	krones_l2: 'Krones L2 PROFINET Bridge (TIA DCP — NO DHCP)'
};

var MODE_COLORS = {
	travel: '#3b82f6',
	krones_line: '#f59e0b',
	krones_machine: '#10b981',
	krones_l2: '#ef4444'
};

return view.extend({
	load: function() { return callStatus(); },

	render: function(st) {
		st = st || {};
		var mode = st.mode || 'travel';
		var profiles = st.profiles || [];

		var modeSelect = E('select', { 'class': 'cbi-input-select', 'id': 'fm-mode' }, [
			E('option', { 'value': 'travel', 'selected': mode === 'travel' ? 'selected' : null }, MODE_LABELS.travel),
			E('option', { 'value': 'krones_line', 'selected': mode === 'krones_line' ? 'selected' : null }, MODE_LABELS.krones_line),
			E('option', { 'value': 'krones_machine', 'selected': mode === 'krones_machine' ? 'selected' : null }, MODE_LABELS.krones_machine),
			E('option', { 'value': 'krones_l2', 'selected': mode === 'krones_l2' ? 'selected' : null }, MODE_LABELS.krones_l2)
		]);

		var inIp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': st.ot_ip || '192.168.0.240', 'placeholder': '192.168.0.240' });
		var inMask = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': st.ot_netmask || '255.255.255.0', 'placeholder': '255.255.255.0' });
		var inGw = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': st.ot_gateway || '', 'placeholder': 'Line Gateway (e.g. 10.50.10.1)' });
		var inRoutes = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': st.ot_routes || '', 'placeholder': 'Optional CIDRs (e.g. 10.50.0.0/16)' });
		var inL2 = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': st.l2_client || '', 'placeholder': 'aa:bb:cc:dd:ee:ff' });
		var inProfName = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'placeholder': 'Profile name (e.g. Krones Filler Line 2)' });

		var msgBox = E('div', { 'style': 'margin-top:10px;white-space:pre-wrap;font-family:monospace;' });
		var probeBox = E('div', { 'style': 'margin-top:10px;' });

		var doApply = function() {
			var m = modeSelect.value;
			var gw = m === 'krones_line' ? inGw.value.trim() : '';
			var routes = m === 'krones_line' ? inRoutes.value.trim() : '';
			msgBox.textContent = 'Applying mode (with ARP duplicate-IP pre-flight check)...';
			callApply(m, inIp.value.trim(), inMask.value.trim(), gw, routes, m === 'krones_l2' ? inL2.value.trim() : '').then(pollFieldJob).then(function(r) {
				msgBox.textContent = (r && r.output) ? r.output : 'Applied!';
				if (r && r.rc === 0) setTimeout(function() { window.location.reload(); }, 1500);
			}).catch(function(e) { msgBox.textContent = 'Error: ' + e.message; });
		};

		var doProbe = function() {
			probeBox.textContent = 'Probing PLC (.2) and HMI VNC (.250)...';
			callProbe(inIp.value.trim()).then(pollFieldJob).then(function(r) {
				if (!r || r.error) {
					probeBox.textContent = (r && r.error) ? r.error : 'Probe failed';
					return;
				}
				var badge = function(ok, txt) {
					return E('span', {
						'style': 'display:inline-block;margin-right:6px;padding:2px 8px;border-radius:10px;color:#fff;font-size:12px;background:' + (ok ? '#22c55e' : '#64748b')
					}, txt + ': ' + (ok ? 'OK' : 'DOWN'));
				};
				probeBox.innerHTML = '';
				if (r.warning) {
					probeBox.appendChild(E('div', {
						'style': 'margin-bottom:8px;padding:6px 10px;border-radius:6px;background:#fef3c7;color:#92400e;font-size:12px;'
					}, r.warning));
				}
				probeBox.appendChild(E('div', { 'style': 'margin-bottom:6px;' }, [
					E('strong', {}, 'PLC (' + r.plc_ip + '): '),
					badge(r.plc_ping, 'Ping'),
					badge(r.plc_s7, 'S7/102'),
					badge(r.plc_http, 'HTTP/80')
				]));
				probeBox.appendChild(E('div', {}, [
					E('strong', {}, 'HMI (' + r.hmi_ip + '): '),
					badge(r.hmi_ping, 'Ping'),
					badge(r.hmi_vnc, 'VNC/5900')
				]));
			}).catch(function(e) { probeBox.textContent = 'Probe error: ' + e.message; });
		};

		var doSaveProfile = function() {
			var name = inProfName.value.trim();
			var m = modeSelect.value;
			var gw = m === 'krones_line' ? inGw.value.trim() : '';
			var routes = m === 'krones_line' ? inRoutes.value.trim() : '';
			if (!name) { msgBox.textContent = 'Enter a profile name first.'; return; }
			callSaveProfile(name, m, inIp.value.trim(), inMask.value.trim(), gw, routes).then(function(r) {
				if (r && r.rc !== 0) {
					msgBox.textContent = r.output || 'Failed to save profile';
					return;
				}
				window.location.reload();
			}).catch(function(e) { msgBox.textContent = 'Save error: ' + e.message; });
		};

		var profRows = profiles.map(function(p) {
			return E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td' }, E('strong', {}, p.name || p.id)),
				E('td', { 'class': 'td' }, MODE_LABELS[p.mode] || p.mode),
				E('td', { 'class': 'td' }, E('code', {}, (p.ot_ip || '—') + (p.ot_gateway ? ' / GW ' + p.ot_gateway : ''))),
				E('td', { 'class': 'td' }, [
					E('button', {
						'class': 'btn cbi-button cbi-button-apply',
						'style': 'margin-right:6px;',
						'click': function() {
							modeSelect.value = p.mode || 'krones_machine';
							inIp.value = p.ot_ip || '';
							inMask.value = p.ot_netmask || '255.255.255.0';
							inGw.value = p.ot_gateway || '';
							inRoutes.value = p.ot_routes || '';
							doApply();
						}
					}, _('Load & Apply')),
					E('button', {
						'class': 'btn cbi-button cbi-button-reset',
						'click': function() { callDeleteProfile(p.id).then(function() { window.location.reload(); }); }
					}, _('Delete'))
				])
			]);
		});

		return E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, _('Field Modes — Travel & Krones OT')),
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('Active Mode & Port Status')),
				E('table', { 'class': 'table' }, [
					E('tr', { 'class': 'tr' }, [
						E('td', { 'class': 'td left', 'width': '30%' }, _('Current Mode')),
						E('td', { 'class': 'td left' }, E('span', {
							'style': 'display:inline-block;padding:3px 12px;border-radius:12px;color:#fff;font-weight:bold;background:' + (MODE_COLORS[mode] || '#64748b')
						}, MODE_LABELS[mode] || mode))
					]),
					E('tr', { 'class': 'tr' }, [
						E('td', { 'class': 'td left' }, _('Port WAN / OT (eth1)')),
						E('td', { 'class': 'td left' }, (st.eth1_link ? 'LINK UP — ' : 'NO CABLE — ') + (st.eth1_ip || 'none'))
					]),
					E('tr', { 'class': 'tr' }, [
						E('td', { 'class': 'td left' }, _('Technician LAN (eth0 + POA-WRT)')),
						E('td', { 'class': 'td left' }, E('code', {}, (st.lan_ip || '192.168.8.1/24') + (st.dhcp_off ? ' (DHCP OFF — L2 Bridge)' : ' (DHCP ON)')))
					]),
					E('tr', { 'class': 'tr' }, [
						E('td', { 'class': 'td left' }, _('Physical Slide Switch')),
						E('td', { 'class': 'td left' }, _('LEFT = Travel Mode  |  RIGHT = Last Krones OT Mode'))
					])
				])
			]),
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('Switch Mode / Configure OT Interface (eth1)')),
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title' }, _('Operating Mode')),
					E('div', { 'class': 'cbi-value-field' }, modeSelect)
				]),
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title' }, _('Technician / PROFINET IP')),
					E('div', { 'class': 'cbi-value-field' }, inIp)
				]),
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title' }, _('Netmask')),
					E('div', { 'class': 'cbi-value-field' }, inMask)
				]),
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title' }, _('Line Gateway (Line Mode)')),
					E('div', { 'class': 'cbi-value-field' }, inGw)
				]),
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title' }, _('Extra Line Subnets (CIDR)')),
					E('div', { 'class': 'cbi-value-field' }, inRoutes)
				]),
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title' }, _('Laptop MAC (L2 Bridge only)')),
					E('div', { 'class': 'cbi-value-field' }, inL2)
				]),
				E('div', { 'style': 'margin-top:12px;display:flex;gap:8px;flex-wrap:wrap;align-items:center;' }, [
					E('button', { 'class': 'btn cbi-button cbi-button-apply', 'click': doApply }, _('Apply Mode')),
					E('button', { 'class': 'btn cbi-button cbi-button-action', 'click': doProbe }, _('Probe PLC (.2) & HMI VNC (.250)'))
				]),
				msgBox,
				probeBox
			]),
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('Saved Krones Profiles')),
				E('div', { 'style': 'display:flex;gap:8px;margin-bottom:10px;flex-wrap:wrap;' }, [
					inProfName,
					E('button', { 'class': 'btn cbi-button cbi-button-positive', 'click': doSaveProfile }, _('Save Current Settings as Profile'))
				]),
				E('table', { 'class': 'table' }, [
					E('tr', { 'class': 'tr table-titles' }, [
						E('th', { 'class': 'th' }, _('Name')),
						E('th', { 'class': 'th' }, _('Mode')),
						E('th', { 'class': 'th' }, _('OT IP / Gateway')),
						E('th', { 'class': 'th' }, _('Actions'))
					])
				].concat(profRows))
			])
		]);
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
