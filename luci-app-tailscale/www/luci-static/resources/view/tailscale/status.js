'use strict';
'require view';
'require rpc';

var callStatus = rpc.declare({
	object: 'luci.tailscale',
	method: 'status'
});

var callApply = rpc.declare({
	object: 'luci.tailscale',
	method: 'apply',
	params: [ 'exit_node', 'accept_routes', 'ssh', 'advertise_exit', 'accept_dns' ]
});

var callAction = rpc.declare({
	object: 'luci.tailscale',
	method: 'action',
	params: [ 'cmd' ]
});

return view.extend({
	load: function() {
		return callStatus();
	},

	render: function(res) {
		var data = (res && res.data) || {};
		var self = data.Self || {};
		var peers = data.Peer || {};
		var state = data.BackendState || (res && res.running ? 'Starting' : 'Stopped');
		var selfIp = (self.TailscaleIPs && self.TailscaleIPs[0]) || '—';
		var authUrl = data.AuthURL || '';
		var currentExit = (data.ExitNodeStatus && data.ExitNodeStatus.TailscaleIPs && data.ExitNodeStatus.TailscaleIPs[0]) ? data.ExitNodeStatus.TailscaleIPs[0].split('/')[0] : '';

		var badgeColor = (state === 'Running') ? '#22c55e' : (state === 'NeedsLogin' ? '#f59e0b' : '#ef4444');

		var exitSelect = E('select', { 'class': 'cbi-input-select', 'id': 'ts-exit-node' }, [
			E('option', { 'value': '' }, _('None (Direct Internet)'))
		]);

		var peerRows = [];
		Object.keys(peers).sort(function(a, b) {
			return (peers[a].HostName || '').localeCompare(peers[b].HostName || '');
		}).forEach(function(k) {
			var p = peers[k];
			var ip = (p.TailscaleIPs && p.TailscaleIPs[0]) || '—';
			if (p.ExitNodeOption && ip !== '—') {
				var opt = E('option', { 'value': ip }, (p.HostName || ip) + ' (' + ip + ')');
				if (ip === currentExit) opt.selected = true;
				exitSelect.appendChild(opt);
			}
			var conn = p.Online ? (p.CurAddr ? 'Direct (' + p.CurAddr + ')' : (p.Relay ? 'DERP (' + p.Relay + ')' : 'Idle')) : 'Offline';
			peerRows.push(E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td' }, E('strong', {}, p.HostName || '—')),
				E('td', { 'class': 'td' }, ip),
				E('td', { 'class': 'td' }, p.OS || '—'),
				E('td', { 'class': 'td' }, E('span', {
					'style': 'font-weight:bold;color:' + (p.Online ? '#22c55e' : '#94a3b8')
				}, p.Online ? 'Online' : 'Offline')),
				E('td', { 'class': 'td' }, conn),
				E('td', { 'class': 'td' }, p.ExitNodeOption ? 'Yes' : '—')
			]));
		});

		var prefs = (res && res.prefs) || {};
		var advRoutes = Array.isArray(prefs.AdvertiseRoutes) ? prefs.AdvertiseRoutes : [];
		// LuCI writes 'checked' for every value except null, and any value ticks the box
		var tick = function(on) { return on ? '' : null; };
		var cbAcceptRoutes = E('input', { 'type': 'checkbox', 'checked': tick(prefs.RouteAll !== undefined ? !!prefs.RouteAll : true), 'id': 'ts-accept-routes' });
		var cbSsh = E('input', { 'type': 'checkbox', 'checked': tick(prefs.RunSSH !== undefined ? !!prefs.RunSSH : true), 'id': 'ts-ssh' });
		var cbAdvExit = E('input', { 'type': 'checkbox', 'checked': tick(advRoutes.indexOf('0.0.0.0/0') >= 0 || advRoutes.indexOf('::/0') >= 0), 'id': 'ts-adv-exit' });
		var cbAcceptDns = E('input', { 'type': 'checkbox', 'checked': tick(prefs.CorpDNS), 'id': 'ts-accept-dns' });
		var statusMsg = E('div', { 'id': 'ts-msg', 'style': 'margin-top:10px;white-space:pre-wrap;font-family:monospace;' });

		var doApply = function() {
			statusMsg.textContent = 'Applying Tailscale configuration...';
			callApply(exitSelect.value, cbAcceptRoutes.checked, cbSsh.checked, cbAdvExit.checked, cbAcceptDns.checked).then(function(r) {
				statusMsg.textContent = (r && r.output) ? r.output : 'Applied! Refreshing...';
				setTimeout(function() { window.location.reload(); }, 1500);
			}).catch(function(err) {
				statusMsg.textContent = 'Error: ' + err.message;
			});
		};

		var doAction = function(cmd) {
			statusMsg.textContent = 'Running: ' + cmd + '...';
			callAction(cmd).then(function(r) {
				statusMsg.textContent = (r && r.output) ? r.output : 'Done! Refreshing...';
				setTimeout(function() { window.location.reload(); }, 1500);
			}).catch(function(err) {
				statusMsg.textContent = 'Error: ' + err.message;
			});
		};

		var nodes = [
			E('h2', {}, _('Tailscale')),
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('Status')),
				E('table', { 'class': 'table' }, [
					E('tr', { 'class': 'tr' }, [
						E('td', { 'class': 'td left', 'width': '30%' }, _('State')),
						E('td', { 'class': 'td left' }, E('span', {
							'style': 'display:inline-block;padding:2px 10px;border-radius:12px;color:#fff;font-weight:bold;background:' + badgeColor
						}, state))
					]),
					E('tr', { 'class': 'tr' }, [
						E('td', { 'class': 'td left' }, _('Tailscale IP')),
						E('td', { 'class': 'td left' }, E('code', {}, selfIp))
					]),
					E('tr', { 'class': 'tr' }, [
						E('td', { 'class': 'td left' }, _('Hostname')),
						E('td', { 'class': 'td left' }, self.HostName || 'GL-AR300M')
					]),
					E('tr', { 'class': 'tr' }, [
						E('td', { 'class': 'td left' }, _('Version')),
						E('td', { 'class': 'td left' }, (res && res.version) || '—')
					]),
					E('tr', { 'class': 'tr' }, [
						E('td', { 'class': 'td left' }, _('Active Exit Node')),
						E('td', { 'class': 'td left' }, currentExit || _('None (Direct)'))
					])
				])
			])
		];

		if (authUrl) {
			nodes.push(E('div', { 'class': 'alert-message warning', 'style': 'margin:12px 0;' }, [
				E('strong', {}, _('Authentication required: ')),
				E('a', { 'href': authUrl, 'target': '_blank' }, authUrl)
			]));
		}

		nodes.push(
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('Configuration & Quick Actions')),
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title' }, _('Exit Node')),
					E('div', { 'class': 'cbi-value-field' }, exitSelect)
				]),
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title' }, _('Accept Routes from the Tailnet')),
					E('div', { 'class': 'cbi-value-field' }, cbAcceptRoutes)
				]),
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title' }, _('Tailscale SSH')),
					E('div', { 'class': 'cbi-value-field' }, cbSsh)
				]),
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title' }, _('Advertise as Exit Node')),
					E('div', { 'class': 'cbi-value-field' }, cbAdvExit)
				]),
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title' }, _('Accept Tailscale DNS')),
					E('div', { 'class': 'cbi-value-field' }, cbAcceptDns)
				]),
				E('div', { 'style': 'margin-top:12px;display:flex;gap:8px;flex-wrap:wrap;' }, [
					E('button', { 'class': 'btn cbi-button cbi-button-apply', 'click': doApply }, _('Apply & Connect')),
					E('button', { 'class': 'btn cbi-button cbi-button-neutral', 'click': function() { doAction('up'); } }, _('Up')),
					E('button', { 'class': 'btn cbi-button cbi-button-reset', 'click': function() { doAction('down'); } }, _('Disconnect')),
					E('button', { 'class': 'btn cbi-button cbi-button-action', 'click': function() { doAction('restart'); } }, _('Restart Daemon'))
				]),
				statusMsg
			]),
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('Tailnet Peers')),
				E('table', { 'class': 'table' }, [
					E('tr', { 'class': 'tr table-titles' }, [
						E('th', { 'class': 'th' }, _('Hostname')),
						E('th', { 'class': 'th' }, _('Tailscale IP')),
						E('th', { 'class': 'th' }, _('OS')),
						E('th', { 'class': 'th' }, _('Status')),
						E('th', { 'class': 'th' }, _('Connection')),
						E('th', { 'class': 'th' }, _('Exit Node'))
					])
				].concat(peerRows))
			])
		);

		return E('div', { 'class': 'cbi-map' }, nodes);
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
