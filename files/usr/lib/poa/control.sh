# POA-WRT Shared Control-Plane Lock, State & Guard IPC Library
# Sourced by field-mode.sh, smart-mode.sh, luci.fieldmode, and BTN_0/BTN_1 fallback.
# Strict two-tier lock hierarchy (never invert):
#   Tier 1: POA_CONTROL_LOCK  (FD 9) — serializes UCI/network/firewall/DHCP/probe mutations
#   Tier 2: POA_STATE_LOCK    (FD 7) — micro-lock (<5 ms) for atomic POA_STATE_FILE rename

POA_RUN_DIR="${POA_RUN_DIR:-/tmp/run}"
POA_LOCK_DIR_BASE="${POA_LOCK_DIR_BASE:-/var/lock}"
POA_CONTROL_LOCK="${POA_CONTROL_LOCK:-${POA_LOCK_DIR_BASE}/poa-control.lock}"
POA_CONTROL_LOCKDIR="${POA_CONTROL_LOCKDIR:-/tmp/poa-control.lock}"
POA_STATE_LOCK="${POA_STATE_LOCK:-${POA_LOCK_DIR_BASE}/poa-state.lock}"
POA_STATE_LOCKDIR="${POA_STATE_LOCKDIR:-/tmp/poa-state.lock}"
POA_STATE_FILE="${POA_STATE_FILE:-${POA_RUN_DIR}/poa-state.json}"
POA_BTN_DESIRED_FILE="${POA_BTN_DESIRED_FILE:-${POA_RUN_DIR}/poa-btn-desired}"
POA_BTN_WORKER_LOCK="${POA_BTN_WORKER_LOCK:-${POA_LOCK_DIR_BASE}/poa-btn-worker.lock}"
POA_FIELDMODE_BIN="${POA_FIELDMODE_BIN:-/usr/sbin/field-mode.sh}"
POA_BTN_DEBOUNCE_US="${POA_BTN_DEBOUNCE_US:-400000}"

POA_LOCK_INHERITED="${POA_LOCK_INHERITED:-0}"
POA_USE_CONTROL_LOCKDIR="${POA_USE_CONTROL_LOCKDIR:-0}"

_poa_pid_alive() {
	case "${1:-}" in
		''|*[!0-9]*) return 1 ;;
	esac
	kill -0 "$1" 2>/dev/null
}

poa_lock_acquire() {
	local _timeout="${POA_LOCK_TIMEOUT:-${1:-15}}"
	local _owner_file="${POA_CONTROL_LOCK}.owner"
	local _cur_owner=""
	local _tries=0
	local _max_tries=0
	local _has_usleep=0

	case "$_timeout" in
		''|*[!0-9]*) _timeout=15 ;;
	esac

	# Verified lock inheritance (e.g., smart-mode.sh -> field-mode.sh)
	if [ -n "${POA_CONTROL_LOCK_OWNER:-}" ] && _poa_pid_alive "$POA_CONTROL_LOCK_OWNER"; then
		_cur_owner="$(cat "$_owner_file" 2>/dev/null || echo "")"
		if [ "$_cur_owner" = "$POA_CONTROL_LOCK_OWNER" ]; then
			POA_LOCK_INHERITED=1
			POA_USE_CONTROL_LOCKDIR=0
			return 0
		fi
	fi

	command -v usleep >/dev/null 2>&1 && _has_usleep=1
	if [ "$_has_usleep" = "1" ]; then
		_max_tries=$((_timeout * 5))
	else
		_max_tries="$_timeout"
	fi

	mkdir -p "$(dirname "$POA_CONTROL_LOCK")" "$POA_RUN_DIR" 2>/dev/null || true

	if command -v flock >/dev/null 2>&1; then
		POA_USE_CONTROL_LOCKDIR=0
		exec 9>"$POA_CONTROL_LOCK"
		while ! flock -n 9; do
			if [ "$_timeout" -eq 0 ] || [ "$_tries" -ge "$_max_tries" ]; then
				exec 9>&- 2>/dev/null || true
				return 1
			fi
			_tries=$((_tries + 1))
			if [ "$_has_usleep" = "1" ]; then
				usleep 200000 2>/dev/null || sleep 1
			else
				sleep 1
			fi
		done
	else
		POA_USE_CONTROL_LOCKDIR=1
		while ! mkdir "$POA_CONTROL_LOCKDIR" 2>/dev/null; do
			_cur_owner="$(cat "$POA_CONTROL_LOCKDIR/pid" 2>/dev/null || echo "")"
			if [ -n "$_cur_owner" ] && ! _poa_pid_alive "$_cur_owner"; then
				rm -rf "$POA_CONTROL_LOCKDIR"
				continue
			fi
			if [ "$_timeout" -eq 0 ] || [ "$_tries" -ge "$_max_tries" ]; then
				return 1
			fi
			_tries=$((_tries + 1))
			if [ "$_has_usleep" = "1" ]; then
				usleep 200000 2>/dev/null || sleep 1
			else
				sleep 1
			fi
		done
		printf '%s\n' "$$" > "$POA_CONTROL_LOCKDIR/pid"
	fi

	printf '%s\n' "$$" > "$_owner_file"
	POA_CONTROL_LOCK_OWNER="$$"
	export POA_CONTROL_LOCK_OWNER
	POA_LOCK_INHERITED=0
	return 0
}

poa_lock_release() {
	local _owner_file="${POA_CONTROL_LOCK}.owner"
	local _cur_owner=""

	if [ "${POA_LOCK_INHERITED:-0}" = "1" ]; then
		return 0
	fi

	_cur_owner="$(cat "$_owner_file" 2>/dev/null || echo "")"
	if [ "$_cur_owner" = "$$" ]; then
		rm -f "$_owner_file"
	fi

	if [ "${POA_USE_CONTROL_LOCKDIR:-0}" = "1" ]; then
		_cur_owner="$(cat "$POA_CONTROL_LOCKDIR/pid" 2>/dev/null || echo "")"
		if [ "$_cur_owner" = "$$" ] || [ -z "$_cur_owner" ]; then
			rm -rf "$POA_CONTROL_LOCKDIR"
		fi
		POA_USE_CONTROL_LOCKDIR=0
	else
		exec 9>&- 2>/dev/null || true
	fi

	POA_CONTROL_LOCK_OWNER=""
	return 0
}

# Execute external daemons/probes with Tier-1 lock FD and inheritance token stripped.
poa_run_nolock() {
	POA_CONTROL_LOCK_OWNER="" "$@" 9>&-
}

# Acquire Tier-2 micro-lock (FD 7) strictly for atomic POA_STATE_FILE read-modify-write.
poa_state_lock_exec() {
	local _fn="$1"
	shift
	local _use_dir=0
	local _tries=0
	local _max_tries=25
	local _has_usleep=0
	local _old_pid=""
	local _rc=0

	command -v usleep >/dev/null 2>&1 && _has_usleep=1
	[ "$_has_usleep" = "1" ] || _max_tries=5
	mkdir -p "$(dirname "$POA_STATE_LOCK")" "$POA_RUN_DIR" 2>/dev/null || true

	if command -v flock >/dev/null 2>&1; then
		exec 7>"$POA_STATE_LOCK"
		while ! flock -n 7; do
			if [ "$_tries" -ge "$_max_tries" ]; then
				exec 7>&- 2>/dev/null || true
				return 1
			fi
			_tries=$((_tries + 1))
			if [ "$_has_usleep" = "1" ]; then
				usleep 200000 2>/dev/null || sleep 1
			else
				sleep 1
			fi
		done
	else
		_use_dir=1
		while ! mkdir "$POA_STATE_LOCKDIR" 2>/dev/null; do
			_old_pid="$(cat "$POA_STATE_LOCKDIR/pid" 2>/dev/null || echo "")"
			if [ -n "$_old_pid" ] && ! _poa_pid_alive "$_old_pid"; then
				rm -rf "$POA_STATE_LOCKDIR"
				continue
			fi
			if [ "$_tries" -ge "$_max_tries" ]; then
				return 1
			fi
			_tries=$((_tries + 1))
			if [ "$_has_usleep" = "1" ]; then
				usleep 200000 2>/dev/null || sleep 1
			else
				sleep 1
			fi
		done
		printf '%s\n' "$$" > "$POA_STATE_LOCKDIR/pid"
	fi

	"$_fn" "$@"
	_rc=$?

	if [ "$_use_dir" = "1" ]; then
		rm -rf "$POA_STATE_LOCKDIR"
	else
		exec 7>&- 2>/dev/null || true
	fi
	return "$_rc"
}

_poa_json_escape() {
	printf '%s' "$1" | awk '
		BEGIN { ORS = "" }
		{
			if (NR > 1) printf "\\n"
			gsub(/\\/, "\\\\")
			gsub(/"/, "\\\"")
			gsub(/\r/, "\\r")
			gsub(/\t/, "\\t")
			printf "%s", $0
		}
	'
}

_poa_read_field_bool() {
	local _raw="$1"
	local _key="$2"
	local _val=""
	if command -v jsonfilter >/dev/null 2>&1; then
		_val="$(printf '%s' "$_raw" | jsonfilter -e "@.${_key}" 2>/dev/null || echo "")"
	else
		_val="$(printf '%s' "$_raw" | sed -n "s/.*\"${_key}\"[[:space:]]*:[[:space:]]*\(true\|false\|1\|0\).*/\1/p" | head -n 1)"
	fi
	case "$_val" in
		true|1) printf '1' ;;
		*) printf '0' ;;
	esac
}

_poa_read_file_str() {
	local _file="$1"
	local _key="$2"
	local _def="$3"
	local _val=""
	[ -s "$_file" ] || { printf '%s' "$_def"; return 0; }
	if command -v jsonfilter >/dev/null 2>&1; then
		_val="$(jsonfilter -i "$_file" -e "@.${_key}" 2>/dev/null || echo "")"
	else
		_val="$(sed -n "s/.*\"${_key}\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" "$_file" 2>/dev/null | head -n 1)"
	fi
	if [ -n "$_val" ]; then
		printf '%s' "$_val"
	else
		printf '%s' "$_def"
	fi
}

_poa_read_file_bool() {
	local _file="$1"
	local _key="$2"
	local _def="$3"
	[ -s "$_file" ] || { printf '%s' "$_def"; return 0; }
	_poa_read_field_bool "$(cat "$_file" 2>/dev/null || echo "")" "$_key"
}

_poa_read_file_int() {
	local _file="$1"
	local _key="$2"
	local _def="$3"
	local _val=""
	[ -s "$_file" ] || { printf '%s' "$_def"; return 0; }
	if command -v jsonfilter >/dev/null 2>&1; then
		_val="$(jsonfilter -i "$_file" -e "@.${_key}" 2>/dev/null || echo "")"
	else
		_val="$(sed -n "s/.*\"${_key}\"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p" "$_file" 2>/dev/null | head -n 1)"
	fi
	case "$_val" in
		''|*[!0-9]*) printf '%s' "$_def" ;;
		*) printf '%s' "$_val" ;;
	esac
}

poa_state_get_manual_override() {
	local _out=""
	if command -v ubus >/dev/null 2>&1; then
		_out="$(poa_run_nolock ubus -t 2 call poa.guard status 2>/dev/null || echo "")"
		if [ -n "$_out" ]; then
			_poa_read_field_bool "$_out" "manual_override"
			return 0
		fi
	fi
	_poa_read_file_bool "$POA_STATE_FILE" "manual_override" "0"
}

_poa_fallback_write_transition() {
	local _phase="$1"
	local _mode="$2"
	local _source="$3"
	local _manual_ovr="$4"
	local _last_krones="$5"
	local _err_msg="$6"
	local _now
	_now="$(date +%s 2>/dev/null || echo 0)"

	if command -v ucode >/dev/null 2>&1; then
		POA_FB_FILE="$POA_STATE_FILE" \
		POA_FB_PHASE="$_phase" \
		POA_FB_MODE="$_mode" \
		POA_FB_SOURCE="$_source" \
		POA_FB_OVR="$_manual_ovr" \
		POA_FB_LASTK="$_last_krones" \
		POA_FB_ERR="$_err_msg" \
		POA_FB_NOW="$_now" \
		ucode -e '
			import { readfile, writefile, rename } from "fs";
			const path = getenv("POA_FB_FILE");
			let obj = {};
			try {
				const parsed = json(readfile(path) || "{}");
				if (type(parsed) == "object") obj = parsed;
			} catch (e) {}
			const phase = getenv("POA_FB_PHASE");
			const mode = getenv("POA_FB_MODE");
			const src = getenv("POA_FB_SOURCE");
			const ovr = getenv("POA_FB_OVR");
			const lastk = getenv("POA_FB_LASTK");
			const err = getenv("POA_FB_ERR");
			const now = int(getenv("POA_FB_NOW") || "0");
			obj.schema_version = 1;
			obj.updated_at = now;
			if (type(obj.epoch) != "int") obj.epoch = 0;
			if (phase == "begin") {
				obj.transition_in_progress = true;
				obj.transition_target = mode;
				obj.led_pattern = "switching";
			} else if (phase == "commit") {
				obj.transition_in_progress = false;
				obj.transition_target = "";
				if (mode) obj.mode = mode;
				if (lastk) obj.last_krones_mode = lastk;
				if (src) obj.source = src;
				if (ovr == "1" || ovr == "0") obj.manual_override = (ovr == "1");
				obj.last_error = "";
				obj.epoch = obj.epoch + 1;
				obj.led_pattern = (obj.mode == "krones_l2") ? "ot_l2" : ((obj.mode == "krones_machine" || obj.mode == "krones_line") ? "ot_l3" : "no_inet");
			} else if (phase == "abort") {
				obj.transition_in_progress = false;
				obj.transition_target = "";
				if (mode) obj.mode = mode;
				if (err) {
					obj.last_error = err;
					obj.led_pattern = "conflict";
				}
			}
			const tmp = path + ".tmp." + sprintf("%d", time());
			writefile(tmp, sprintf("%J\n", obj));
			rename(tmp, path);
		' 7>&- 9>&- && return 0
	fi

	# Pure POSIX fallback (no ucode required)
	local _cur_mode _cur_lastk _cur_src _cur_ovr _cur_sw _cur_epoch _tip _target _err_out _led
	_cur_mode="$(_poa_read_file_str "$POA_STATE_FILE" "mode" "travel")"
	_cur_lastk="$(_poa_read_file_str "$POA_STATE_FILE" "last_krones_mode" "krones_machine")"
	_cur_src="$(_poa_read_file_str "$POA_STATE_FILE" "source" "init")"
	_cur_ovr="$(_poa_read_file_bool "$POA_STATE_FILE" "manual_override" "0")"
	_cur_sw="$(_poa_read_file_str "$POA_STATE_FILE" "switch_pos" "unknown")"
	_cur_epoch="$(_poa_read_file_int "$POA_STATE_FILE" "epoch" "0")"
	_tip="false"
	_target=""
	_err_out=""
	_led="no_inet"

	case "$_phase" in
		begin)
			_tip="true"
			_target="$_mode"
			_led="switching"
			;;
		commit)
			[ -n "$_mode" ] && _cur_mode="$_mode"
			[ -n "$_last_krones" ] && _cur_lastk="$_last_krones"
			[ -n "$_source" ] && _cur_src="$_source"
			if [ "$_manual_ovr" = "1" ] || [ "$_manual_ovr" = "0" ]; then
				_cur_ovr="$_manual_ovr"
			fi
			_cur_epoch=$((_cur_epoch + 1))
			case "$_cur_mode" in
				krones_l2) _led="ot_l2" ;;
				krones_machine|krones_line) _led="ot_l3" ;;
				*) _led="no_inet" ;;
			esac
			;;
		abort)
			[ -n "$_mode" ] && _cur_mode="$_mode"
			_err_out="$_err_msg"
			[ -n "$_err_out" ] && _led="conflict"
			;;
	esac

	local _ovr_json="false"
	[ "$_cur_ovr" = "1" ] && _ovr_json="true"
	local _tmp="${POA_STATE_FILE}.tmp.$$"
	printf '{"schema_version":1,"epoch":%s,"updated_at":%s,"mode":"%s","last_krones_mode":"%s","source":"%s","manual_override":%s,"switch_pos":"%s","transition_in_progress":%s,"transition_target":"%s","last_error":"%s","led_pattern":"%s"}\n' \
		"$_cur_epoch" \
		"$_now" \
		"$(_poa_json_escape "$_cur_mode")" \
		"$(_poa_json_escape "$_cur_lastk")" \
		"$(_poa_json_escape "$_cur_src")" \
		"$_ovr_json" \
		"$(_poa_json_escape "$_cur_sw")" \
		"$_tip" \
		"$(_poa_json_escape "$_target")" \
		"$(_poa_json_escape "$_err_out")" \
		"$(_poa_json_escape "$_led")" > "$_tmp" && chmod 0644 "$_tmp" && mv "$_tmp" "$POA_STATE_FILE"
}

poa_guard_notify_transition() {
	local _phase="$1"
	local _mode="${2:-}"
	local _source="${3:-cli}"
	local _manual_ovr="${4:--1}"
	local _last_krones="${5:-}"
	local _err_msg="${6:-}"
	local _payload=""

	if command -v ubus >/dev/null 2>&1; then
		_payload="$(printf '{"phase":"%s","mode":"%s","source":"%s","manual_override":%s,"last_krones_mode":"%s","error":"%s"}' \
			"$(_poa_json_escape "$_phase")" \
			"$(_poa_json_escape "$_mode")" \
			"$(_poa_json_escape "$_source")" \
			"$_manual_ovr" \
			"$(_poa_json_escape "$_last_krones")" \
			"$(_poa_json_escape "$_err_msg")")"
		if poa_run_nolock ubus -t 2 call poa.guard notify_transition "$_payload" >/dev/null 2>&1; then
			return 0
		fi
	fi

	poa_state_lock_exec _poa_fallback_write_transition "$_phase" "$_mode" "$_source" "$_manual_ovr" "$_last_krones" "$_err_msg"
}

_poa_fallback_write_smart() {
	if command -v ucode >/dev/null 2>&1; then
		POA_FB_FILE="$POA_STATE_FILE" ucode -e '
			import { readfile, writefile, rename } from "fs";
			const path = getenv("POA_FB_FILE");
			let obj = {};
			try {
				const parsed = json(readfile(path) || "{}");
				if (type(parsed) == "object") obj = parsed;
			} catch (e) {}
			let hist = (type(obj.smart) == "object" && type(obj.smart.history) == "array") ? obj.smart.history : [];
			const ev = {
				ts: int(getenv("SM_TS") || "0"),
				type: getenv("SM_TYPE") || "",
				recommended: getenv("SM_REC") || "",
				action: getenv("SM_ACT") || "",
				evidence: getenv("SM_EVID") || ""
			};
			if (!length(hist) || hist[0].type != ev.type || hist[0].action != ev.action || (ev.ts - hist[0].ts) > 60) {
				hist = [ev, ...hist];
				if (length(hist) > 8) hist = slice(hist, 0, 8);
			}
			obj.schema_version = 1;
			obj.updated_at = ev.ts;
			obj.eth1_carrier = int(getenv("SM_CARRIER") || "0");
			if (!obj.mode) obj.mode = getenv("SM_CURMODE") || "travel";
			obj.smart = {
				timestamp: ev.ts,
				eth1_carrier: int(getenv("SM_CARRIER") || "0"),
				current_mode: getenv("SM_CURMODE") || "travel",
				detected_type: ev.type,
				recommended_mode: ev.recommended,
				matched_profile: getenv("SM_PROF") || "",
				confidence: getenv("SM_CONF") || "none",
				evidence: ev.evidence,
				action_taken: ev.action,
				suggested_ip: getenv("SM_IP") || "",
				suggested_mask: getenv("SM_MASK") || "",
				suggested_gw: getenv("SM_GW") || "",
				suggested_routes: getenv("SM_ROUTES") || "",
				history: hist
			};
			const tmp = path + ".tmp." + sprintf("%d", time());
			writefile(tmp, sprintf("%J\n", obj));
			rename(tmp, path);
		' 7>&- 9>&- && return 0
	fi

	# Pure POSIX fallback preserving top-level guard/override fields
	local _cur_mode _cur_lastk _cur_src _cur_ovr _cur_sw _cur_epoch _cur_led _ovr_json _tmp
	_cur_mode="$(_poa_read_file_str "$POA_STATE_FILE" "mode" "${SM_CURMODE:-travel}")"
	_cur_lastk="$(_poa_read_file_str "$POA_STATE_FILE" "last_krones_mode" "krones_machine")"
	_cur_src="$(_poa_read_file_str "$POA_STATE_FILE" "source" "smart")"
	_cur_ovr="$(_poa_read_file_bool "$POA_STATE_FILE" "manual_override" "0")"
	_cur_sw="$(_poa_read_file_str "$POA_STATE_FILE" "switch_pos" "unknown")"
	_cur_epoch="$(_poa_read_file_int "$POA_STATE_FILE" "epoch" "0")"
	_cur_led="$(_poa_read_file_str "$POA_STATE_FILE" "led_pattern" "no_inet")"
	_ovr_json="false"
	[ "$_cur_ovr" = "1" ] && _ovr_json="true"
	_tmp="${POA_STATE_FILE}.tmp.$$"

	printf '{"schema_version":1,"epoch":%s,"updated_at":%s,"mode":"%s","last_krones_mode":"%s","source":"%s","manual_override":%s,"switch_pos":"%s","transition_in_progress":false,"eth1_carrier":%s,"led_pattern":"%s","smart":{"timestamp":%s,"eth1_carrier":%s,"current_mode":"%s","detected_type":"%s","recommended_mode":"%s","matched_profile":"%s","confidence":"%s","evidence":"%s","action_taken":"%s","suggested_ip":"%s","suggested_mask":"%s","suggested_gw":"%s","suggested_routes":"%s","history":[{"ts":%s,"type":"%s","recommended":"%s","action":"%s","evidence":"%s"}]}}\n' \
		"$_cur_epoch" \
		"${SM_TS:-0}" \
		"$(_poa_json_escape "$_cur_mode")" \
		"$(_poa_json_escape "$_cur_lastk")" \
		"$(_poa_json_escape "$_cur_src")" \
		"$_ovr_json" \
		"$(_poa_json_escape "$_cur_sw")" \
		"${SM_CARRIER:-0}" \
		"$(_poa_json_escape "$_cur_led")" \
		"${SM_TS:-0}" \
		"${SM_CARRIER:-0}" \
		"$(_poa_json_escape "${SM_CURMODE:-travel}")" \
		"$(_poa_json_escape "${SM_TYPE:-}")" \
		"$(_poa_json_escape "${SM_REC:-}")" \
		"$(_poa_json_escape "${SM_PROF:-}")" \
		"$(_poa_json_escape "${SM_CONF:-none}")" \
		"$(_poa_json_escape "${SM_EVID:-}")" \
		"$(_poa_json_escape "${SM_ACT:-}")" \
		"$(_poa_json_escape "${SM_IP:-}")" \
		"$(_poa_json_escape "${SM_MASK:-}")" \
		"$(_poa_json_escape "${SM_GW:-}")" \
		"$(_poa_json_escape "${SM_ROUTES:-}")" \
		"${SM_TS:-0}" \
		"$(_poa_json_escape "${SM_TYPE:-}")" \
		"$(_poa_json_escape "${SM_REC:-}")" \
		"$(_poa_json_escape "${SM_ACT:-}")" \
		"$(_poa_json_escape "${SM_EVID:-}")" > "$_tmp" && chmod 0644 "$_tmp" && mv "$_tmp" "$POA_STATE_FILE"
}

poa_guard_report_smart() {
	local _payload=""
	if command -v ubus >/dev/null 2>&1; then
		_payload="$(printf '{"timestamp":%s,"eth1_carrier":%s,"current_mode":"%s","detected_type":"%s","recommended_mode":"%s","matched_profile":"%s","confidence":"%s","evidence":"%s","action_taken":"%s","suggested_ip":"%s","suggested_mask":"%s","suggested_gw":"%s","suggested_routes":"%s"}' \
			"${SM_TS:-0}" \
			"${SM_CARRIER:-0}" \
			"$(_poa_json_escape "${SM_CURMODE:-travel}")" \
			"$(_poa_json_escape "${SM_TYPE:-}")" \
			"$(_poa_json_escape "${SM_REC:-}")" \
			"$(_poa_json_escape "${SM_PROF:-}")" \
			"$(_poa_json_escape "${SM_CONF:-none}")" \
			"$(_poa_json_escape "${SM_EVID:-}")" \
			"$(_poa_json_escape "${SM_ACT:-}")" \
			"$(_poa_json_escape "${SM_IP:-}")" \
			"$(_poa_json_escape "${SM_MASK:-}")" \
			"$(_poa_json_escape "${SM_GW:-}")" \
			"$(_poa_json_escape "${SM_ROUTES:-}")")"
		if poa_run_nolock ubus -t 2 call poa.guard report_smart "$_payload" >/dev/null 2>&1; then
			return 0
		fi
	fi

	poa_state_lock_exec _poa_fallback_write_smart
}

_poa_btn_write_desired() {
	local _target="$1"
	local _cur_seq=0
	local _tmp=""
	if [ -f "$POA_BTN_DESIRED_FILE" ]; then
		read -r _cur_seq _ < "$POA_BTN_DESIRED_FILE" 2>/dev/null || _cur_seq=0
		case "$_cur_seq" in
			''|*[!0-9]*) _cur_seq=0 ;;
		esac
	fi
	_cur_seq=$((_cur_seq + 1))
	_tmp="${POA_BTN_DESIRED_FILE}.tmp.$$"
	printf '%s %s\n' "$_cur_seq" "$_target" > "$_tmp" && chmod 0644 "$_tmp" && mv "$_tmp" "$POA_BTN_DESIRED_FILE"
}

_poa_btn_sleep_debounce() {
	local _ds=""
	if command -v usleep >/dev/null 2>&1; then
		usleep "$POA_BTN_DEBOUNCE_US" 2>/dev/null || sleep 1
	else
		_ds="$(awk -v u="$POA_BTN_DEBOUNCE_US" 'BEGIN { printf "%.3f", u / 1000000 }')"
		sleep "$_ds" 2>/dev/null || sleep 1
	fi
}

# Debounced, convergence-safe slide-switch fallback when ar300m-guard/ubus is unavailable.
poa_button_fallback() {
	local _btn="$1"
	local _target="travel"
	[ "$_btn" = "BTN_0" ] && _target="krones"

	mkdir -p "$POA_RUN_DIR" "$(dirname "$POA_BTN_WORKER_LOCK")" 2>/dev/null || true
	poa_state_lock_exec _poa_btn_write_desired "$_target"

	(
		if ! command -v flock >/dev/null 2>&1; then
			_poa_btn_sleep_debounce
			_seq=""; _tgt=""
			[ -f "$POA_BTN_DESIRED_FILE" ] && read -r _seq _tgt < "$POA_BTN_DESIRED_FILE" 2>/dev/null || true
			if [ "$_tgt" = "krones" ]; then
				POA_SOURCE=button POA_MANUAL_OVERRIDE=1 "$POA_FIELDMODE_BIN" switch_krones 7>&- 9>&- >/dev/null 2>&1 || true
			elif [ "$_tgt" = "travel" ]; then
				POA_SOURCE=button POA_MANUAL_OVERRIDE=0 "$POA_FIELDMODE_BIN" switch_travel 7>&- 9>&- >/dev/null 2>&1 || true
			fi
			exit 0
		fi

		_last_seq=0
		while :; do
			exec 6>"$POA_BTN_WORKER_LOCK"
			flock -n 6 || exit 0
			_poa_btn_sleep_debounce
			while :; do
				_seq=""; _tgt=""
				[ -f "$POA_BTN_DESIRED_FILE" ] && read -r _seq _tgt < "$POA_BTN_DESIRED_FILE" 2>/dev/null || true
				case "$_seq" in
					''|*[!0-9]*) _seq=0 ;;
				esac
				if [ "$_seq" = "$_last_seq" ] || [ -z "$_tgt" ]; then
					break
				fi
				_last_seq="$_seq"
				if [ "$_tgt" = "krones" ]; then
					POA_SOURCE=button POA_MANUAL_OVERRIDE=1 "$POA_FIELDMODE_BIN" switch_krones 6>&- 7>&- 9>&- >/dev/null 2>&1 || true
				else
					POA_SOURCE=button POA_MANUAL_OVERRIDE=0 "$POA_FIELDMODE_BIN" switch_travel 6>&- 7>&- 9>&- >/dev/null 2>&1 || true
				fi
			done
			exec 6>&-
			# Double-check after releasing FD 6 so a concurrent press cannot be lost
			_after_seq=0
			[ -f "$POA_BTN_DESIRED_FILE" ] && read -r _after_seq _ < "$POA_BTN_DESIRED_FILE" 2>/dev/null || true
			case "$_after_seq" in
				''|*[!0-9]*) _after_seq=0 ;;
			esac
			if [ "$_after_seq" = "$_last_seq" ]; then
				exit 0
			fi
		done
	) </dev/null >/dev/null 2>&1 &
}
