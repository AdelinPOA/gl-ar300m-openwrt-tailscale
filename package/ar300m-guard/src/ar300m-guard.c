/*
 * ar300m-guard v2.0.0: Native C control-plane authority for GL-AR300M (QCA9533 MIPS 24Kc)
 * - Exposes native `poa.guard` ubus object via libubus + uloop (when AR300M_USE_UBUS=1)
 * - Single atomic runtime state JSON (/tmp/run/poa-state.json) protected by flock + rename
 * - Sole owner of deterministic green:status LED patterns (kernel timer trigger = 0% CPU)
 * - Debounced slide-switch button reconciliation (BTN_0 / BTN_1) with rapid-reversal safety
 * - Non-blocking async TCP internet + HTTP captive-portal probes (skipped on Krones OT modes)
 * - Tailscale CGNAT watchdog (respects user_stopped, captive portals, transitions, and OT modes)
 * - CLOCK_MONOTONIC timers (immune to NTP jumps on RTC-less hardware)
 * - Low-RAM warning only (no drop_caches thrashing of 1 MiB SquashFS blocks)
 */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <ifaddrs.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#ifndef AR300M_USE_UBUS
#  if defined(__has_include)
#    if __has_include(<libubus.h>) && __has_include(<libubox/uloop.h>) && __has_include(<libubox/blobmsg.h>)
#      define AR300M_USE_UBUS 1
#    else
#      define AR300M_USE_UBUS 0
#    endif
#  else
#    define AR300M_USE_UBUS 0
#  endif
#endif

#if AR300M_USE_UBUS
#  include <libubox/blobmsg.h>
#  include <libubox/uloop.h>
#  include <libubox/utils.h>
#  include <libubus.h>
#endif

#define DEFAULT_LED_BASE       "/sys/class/leds/green:status"
#define DEFAULT_FIELDMODE_CFG  "/etc/config/fieldmode"
#define DEFAULT_POAUI_CFG      "/etc/config/poaui"
#define DEFAULT_TS_STOP_FLAG   "/etc/tailscale/user_stopped"
#define DEFAULT_STATE_FILE     "/tmp/run/poa-state.json"
#define DEFAULT_STATE_LOCK     "/var/lock/poa-state.lock"
#define DEFAULT_CONTROL_LOCK   "/var/lock/poa-control.lock"
#define DEFAULT_FIELDMODE_BIN  "/usr/sbin/field-mode.sh"
#define DEFAULT_SMARTMODE_BIN  "/usr/sbin/smart-mode.sh"
#define DEFAULT_CARRIER_FILE   "/sys/class/net/eth1/carrier"
#define DEFAULT_ROUTE_FILE     "/proc/net/route"
#define DEFAULT_SPLIT_DNS_FILE  "/tmp/poa-dns/split.servers"
#define DEFAULT_DNSMASQ_PID_DIR "/var/run/dnsmasq"
#define DEFAULT_DNSMASQ_INIT    "/etc/init.d/dnsmasq"

#define CHECK_INTERVAL_SEC      5
#define LOW_MEM_KB              12288
#define TRANSITION_TIMEOUT_SEC  30
#define CONFLICT_HOLD_SEC       8
#define L2_UNPLUG_SEC           30
#define BTN_DEBOUNCE_MS         400
#define PROBE_TIMEOUT_MS        1500
#define CAPTIVE_RECHECK_SEC     60
#define SMART_HIST_MAX          8
#define DNS_SITE_MAX            6
#define SPLIT_DNS_BUF           1536 /* 7 lines of server=/domain/ip */

enum led_pattern {
    LED_PAT_OFF = 0,
    LED_PAT_SWITCHING,
    LED_PAT_CONFLICT,
    LED_PAT_OT_L2,
    LED_PAT_OT_L3,
    LED_PAT_CAPTIVE,
    LED_PAT_NO_INET,
    LED_PAT_TS_UP,
    LED_PAT_INET_UP,
    LED_PAT_COUNT
};

struct led_pattern_spec {
    const char *name;
    const char *trigger;
    int brightness;
    int delay_on;
    int delay_off;
};

static const struct led_pattern_spec g_led_specs[LED_PAT_COUNT] = {
    [LED_PAT_OFF]       = { "off",            "none",  0,    0,    0 },
    [LED_PAT_SWITCHING] = { "switching",      "timer", 0,   80,   80 },
    [LED_PAT_CONFLICT]  = { "conflict",       "timer", 0,  100,  100 },
    [LED_PAT_OT_L2]     = { "ot_l2",          "timer", 0,  800,  200 },
    [LED_PAT_OT_L3]     = { "ot_l3",          "timer", 0,  150,  850 },
    [LED_PAT_CAPTIVE]   = { "captive_portal", "timer", 0,  250,  250 },
    [LED_PAT_NO_INET]   = { "no_inet",        "timer", 0, 1000, 1000 },
    [LED_PAT_TS_UP]     = { "ts_up",          "none",  1,    0,    0 },
    [LED_PAT_INET_UP]   = { "inet_up",        "timer", 0,  500, 1500 },
};

enum btn_desired {
    BTN_DESIRED_NONE = 0,
    BTN_DESIRED_TRAVEL = 1,
    BTN_DESIRED_KRONES = 2,
};

struct smart_history_entry {
    int64_t ts;
    char type[32];
    char recommended[32];
    char action[128];
    char evidence[256];
};

struct smart_state {
    int64_t timestamp;
    int eth1_carrier;
    char current_mode[32];
    char detected_type[32];
    char recommended_mode[32];
    char matched_profile[64];
    char confidence[16];
    char evidence[256];
    char action_taken[128];
    char suggested_ip[32];
    char suggested_mask[32];
    char suggested_gw[32];
    char suggested_routes[160];
    int history_count;
    struct smart_history_entry history[SMART_HIST_MAX];
};

struct poa_state {
    uint32_t epoch;
    int64_t updated_at;
    int64_t uptime_monotonic;
    char mode[32];
    char last_krones_mode[32];
    char source[16];
    int manual_override;
    char switch_pos[16];
    int transition_in_progress;
    char transition_target[32];
    int64_t transition_started_mono;
    int64_t error_until_mono;
    char last_error[160];
    int eth1_carrier;
    int wan_up;
    int internet_ok;
    int captive_portal;
    int ts_state;
    int ts_user_stopped;
    int split_dns_enabled;
    int split_dns_active;
    int split_dns_rules;
    char split_dns_reason[32];
    long mem_avail_kb;
    enum led_pattern led_pat;
    struct smart_state smart;
};

struct dns_site {
    char domain[128];
    char server[32];
};

struct split_dns_cfg {
    int enabled;
    int site_count;
    struct dns_site site[DNS_SITE_MAX];
    char ts_domain[128];
    char ts_dns[32];
};

static struct poa_state g_state;
static enum led_pattern g_last_applied_led = LED_PAT_COUNT;
static char g_last_split_dns_buf[SPLIT_DNS_BUF];
static bool g_split_dns_inited = false;
static volatile sig_atomic_t g_running = 1;

static void spawn_dnsmasq_init(bool need_restart);
static void ensure_parent_dir(const char *path);

static const char *cfg_path(const char *env_name, const char *def_val) {
    const char *v = getenv(env_name);
    return (v && v[0] != '\0') ? v : def_val;
}

static void copy_str(char *dst, size_t dst_sz, const char *src) {
    if (dst_sz == 0) return;
    if (!src) {
        dst[0] = '\0';
        return;
    }
    size_t len = strlen(src);
    if (len >= dst_sz) len = dst_sz - 1;
    memcpy(dst, src, len);
    dst[len] = '\0';
}

static int64_t monotonic_sec(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (int64_t)ts.tv_sec;
}

static bool is_valid_mode(const char *m) {
    if (!m) return false;
    return strcmp(m, "travel") == 0 ||
           strcmp(m, "krones_machine") == 0 ||
           strcmp(m, "krones_line") == 0 ||
           strcmp(m, "krones_l2") == 0;
}

static bool is_ot_mode_str(const char *m) {
    if (!m) return false;
    return strcmp(m, "krones_machine") == 0 ||
           strcmp(m, "krones_line") == 0 ||
           strcmp(m, "krones_l2") == 0;
}

static enum led_pattern compute_led_pattern(const struct poa_state *st, int64_t now_mono) {
    if (st->transition_in_progress) return LED_PAT_SWITCHING;
    if (st->error_until_mono > 0 && now_mono < st->error_until_mono) return LED_PAT_CONFLICT;
    if (strcmp(st->mode, "krones_l2") == 0) return LED_PAT_OT_L2;
    if (is_ot_mode_str(st->mode)) return LED_PAT_OT_L3;
    if (st->captive_portal) return LED_PAT_CAPTIVE;
    if (!st->internet_ok) return LED_PAT_NO_INET;
    if (st->ts_state == 2) return LED_PAT_TS_UP;
    return LED_PAT_INET_UP;
}

static int write_sysfs(const char *path, const char *val) {
    int fd = open(path, O_WRONLY | O_CLOEXEC);
    if (fd < 0) return -1;
    size_t len = strlen(val);
    ssize_t n = write(fd, val, len);
    close(fd);
    return (n == (ssize_t)len) ? 0 : -1;
}

static void apply_led_pattern(enum led_pattern pat) {
    if (pat < 0 || pat >= LED_PAT_COUNT) pat = LED_PAT_OFF;
    if (pat == g_last_applied_led) return;
    g_last_applied_led = pat;

    const char *base = cfg_path("POA_LED_BASE", DEFAULT_LED_BASE);
    const struct led_pattern_spec *sp = &g_led_specs[pat];
    char path[256];
    char num[32];

    if ((size_t)snprintf(path, sizeof(path), "%s/trigger", base) < sizeof(path)) {
        write_sysfs(path, sp->trigger);
    }

    if (strcmp(sp->trigger, "timer") == 0) {
        if ((size_t)snprintf(path, sizeof(path), "%s/delay_on", base) < sizeof(path)) {
            snprintf(num, sizeof(num), "%d", sp->delay_on);
            write_sysfs(path, num);
        }
        if ((size_t)snprintf(path, sizeof(path), "%s/delay_off", base) < sizeof(path)) {
            snprintf(num, sizeof(num), "%d", sp->delay_off);
            write_sysfs(path, num);
        }
    } else {
        if ((size_t)snprintf(path, sizeof(path), "%s/brightness", base) < sizeof(path)) {
            snprintf(num, sizeof(num), "%d", sp->brightness);
            write_sysfs(path, num);
        }
    }
}

static void sync_led(int64_t now_mono) {
    g_state.led_pat = compute_led_pattern(&g_state, now_mono);
    apply_led_pattern(g_state.led_pat);
}

static void strip_uci_value(char *dst, size_t dst_sz, const char *raw) {
    while (*raw && isspace((unsigned char)*raw)) raw++;
    char quote = '\0';
    if (*raw == '\'' || *raw == '"') {
        quote = *raw++;
    }
    size_t i = 0;
    while (*raw && i + 1 < dst_sz) {
        if (quote) {
            if (*raw == quote) break;
        } else if (isspace((unsigned char)*raw) || *raw == '#') {
            break;
        }
        dst[i++] = *raw++;
    }
    dst[i] = '\0';
}

static void read_fieldmode_cfg(char *mode_out, size_t mode_sz, char *lastk_out, size_t lastk_sz) {
    FILE *f = fopen(cfg_path("POA_FIELDMODE_CFG", DEFAULT_FIELDMODE_CFG), "r");
    if (!f) return;

    char line[256];
    int in_global = 0;
    while (fgets(line, sizeof(line), f)) {
        char *p = line;
        while (*p && isspace((unsigned char)*p)) p++;
        if (*p == '\0' || *p == '#') continue;

        if (strncmp(p, "config ", 7) == 0) {
            const char *t = p + 7;
            while (*t && isspace((unsigned char)*t)) t++;
            in_global = (strncmp(t, "global", 6) == 0 && (t[6] == '\0' || isspace((unsigned char)t[6])));
            continue;
        }
        if (!in_global || strncmp(p, "option ", 7) != 0) continue;

        const char *k = p + 7;
        while (*k && isspace((unsigned char)*k)) k++;
        if (strncmp(k, "mode", 4) == 0 && isspace((unsigned char)k[4])) {
            char val[64];
            strip_uci_value(val, sizeof(val), k + 4);
            if (is_valid_mode(val)) copy_str(mode_out, mode_sz, val);
        } else if (strncmp(k, "last_krones_mode", 16) == 0 && isspace((unsigned char)k[16])) {
            char val[64];
            strip_uci_value(val, sizeof(val), k + 16);
            if (is_ot_mode_str(val)) copy_str(lastk_out, lastk_sz, val);
        }
    }
    fclose(f);
}

static int read_saved_override(void) {
    FILE *f = fopen(cfg_path("POA_FIELDMODE_CFG", DEFAULT_FIELDMODE_CFG), "r");
    if (!f) return 0;
    char line[256], key[64], val[64];
    int in_global = 0, ovr = 0;
    while (fgets(line, sizeof(line), f)) {
        if (sscanf(line, " config %63s", key) == 1) {
            in_global = (strcmp(key, "global") == 0);
        } else if (in_global && sscanf(line, " option %63s %63s", key, val) == 2 &&
                   strcmp(key, "manual_override") == 0) {
            ovr = (strcmp(val, "'1'") == 0 || strcmp(val, "1") == 0);
        }
    }
    fclose(f);
    return ovr;
}

static bool read_smart_policy_off(void) {
    FILE *f = fopen(cfg_path("POA_POAUI_CFG", DEFAULT_POAUI_CFG), "r");
    if (!f) return false;

    char line[256];
    int in_smart = 0;
    bool is_off = false;
    while (fgets(line, sizeof(line), f)) {
        char *p = line;
        while (*p && isspace((unsigned char)*p)) p++;
        if (*p == '\0' || *p == '#') continue;

        if (strncmp(p, "config ", 7) == 0) {
            const char *t = p + 7;
            while (*t && isspace((unsigned char)*t)) t++;
            in_smart = (strncmp(t, "smart", 5) == 0 && (t[5] == '\0' || isspace((unsigned char)t[5])));
            continue;
        }
        if (!in_smart || strncmp(p, "option ", 7) != 0) continue;

        const char *k = p + 7;
        while (*k && isspace((unsigned char)*k)) k++;
        if (strncmp(k, "policy", 6) == 0 && isspace((unsigned char)k[6])) {
            char val[32];
            strip_uci_value(val, sizeof(val), k + 6);
            is_off = (strcmp(val, "off") == 0);
            break;
        }
    }
    fclose(f);
    return is_off;
}

static int is_ts_user_stopped(void) {
    return access(cfg_path("POA_TS_STOP_FLAG", DEFAULT_TS_STOP_FLAG), F_OK) == 0 ? 1 : 0;
}

static bool is_valid_dns_domain(const char *s) {
    if (!s) return false;
    size_t len = strlen(s);
    if (len < 1 || len > 120) return false;
    if (s[0] == '.' || s[0] == '-' || s[len - 1] == '.' || s[len - 1] == '-') return false;
    bool has_dot = false;
    bool prev_dot = false;
    for (size_t i = 0; i < len; i++) {
        unsigned char c = (unsigned char)s[i];
        if (c == '.') {
            if (prev_dot) return false;
            has_dot = true;
            prev_dot = true;
        } else if (isalnum(c) || c == '-') {
            prev_dot = false;
        } else {
            return false;
        }
    }
    return has_dot;
}

static bool is_valid_ipv4_str(const char *s) {
    if (!s || s[0] == '\0') return false;
    struct in_addr a;
    if (inet_pton(AF_INET, s, &a) != 1) return false;
    uint32_t h = ntohl(a.s_addr);
    return (h != 0U && h != 0xFFFFFFFFU);
}

static void read_split_dns_cfg(struct split_dns_cfg *cfg) {
    memset(cfg, 0, sizeof(*cfg));
    cfg->enabled = 1;
    copy_str(cfg->ts_dns, sizeof(cfg->ts_dns), "100.100.100.100");

    FILE *f = fopen(cfg_path("POA_POAUI_CFG", DEFAULT_POAUI_CFG), "r");
    if (!f) return;

    char line[256];
    int in_sec = 0;
    struct dns_site *site = NULL;
    while (fgets(line, sizeof(line), f)) {
        char *p = line;
        while (*p && isspace((unsigned char)*p)) p++;
        if (*p == '\0' || *p == '#') continue;

        if (strncmp(p, "config ", 7) == 0) {
            const char *t = p + 7;
            while (*t && isspace((unsigned char)*t)) t++;
            in_sec = (strncmp(t, "split_dns", 9) == 0 && (t[9] == '\0' || isspace((unsigned char)t[9])));
            site = NULL;
            if (strncmp(t, "dns_site", 8) == 0 && (t[8] == '\0' || isspace((unsigned char)t[8])) &&
                cfg->site_count < DNS_SITE_MAX) {
                site = &cfg->site[cfg->site_count++];
            }
            continue;
        }
        if ((!in_sec && !site) || strncmp(p, "option ", 7) != 0) continue;

        const char *k = p + 7;
        while (*k && isspace((unsigned char)*k)) k++;
        if (site) {
            if (strncmp(k, "domain", 6) == 0 && isspace((unsigned char)k[6])) {
                strip_uci_value(site->domain, sizeof(site->domain), k + 6);
            } else if (strncmp(k, "server", 6) == 0 && isspace((unsigned char)k[6])) {
                strip_uci_value(site->server, sizeof(site->server), k + 6);
            }
            continue;
        }
        if (strncmp(k, "enabled", 7) == 0 && isspace((unsigned char)k[7])) {
            char val[16];
            strip_uci_value(val, sizeof(val), k + 7);
            if (strcmp(val, "0") == 0 || strcasecmp(val, "false") == 0) cfg->enabled = 0;
            else if (strcmp(val, "1") == 0 || strcasecmp(val, "true") == 0) cfg->enabled = 1;
        } else if (strncmp(k, "ts_domain", 9) == 0 && isspace((unsigned char)k[9])) {
            strip_uci_value(cfg->ts_domain, sizeof(cfg->ts_domain), k + 9);
        } else if (strncmp(k, "ts_dns", 6) == 0 && isspace((unsigned char)k[6])) {
            strip_uci_value(cfg->ts_dns, sizeof(cfg->ts_dns), k + 6);
        }
    }
    fclose(f);
}

static bool compute_split_dns_desired(const struct poa_state *st, const struct split_dns_cfg *cfg,
                                      const char **reason_out) {
    if (!cfg->enabled) {
        if (reason_out) *reason_out = "disabled";
        return false;
    }
    if (st->transition_in_progress) {
        if (reason_out) *reason_out = "transition";
        return false;
    }
    if (is_ot_mode_str(st->mode)) {
        if (reason_out) *reason_out = "ot_mode";
        return false;
    }
    if (st->captive_portal) {
        if (reason_out) *reason_out = "captive_portal";
        return false;
    }
    if (st->ts_user_stopped || st->ts_state != 2) {
        if (reason_out) *reason_out = "ts_stopped";
        return false;
    }
    if (reason_out) *reason_out = "active";
    return true;
}

static void build_split_dns_content(bool active, const struct split_dns_cfg *cfg,
                                    char *buf, size_t buf_sz, int *rule_count_out) {
    int count = 0;
    size_t off = 0;
    if (buf_sz > 0) buf[0] = '\0';

    if (active) {
        for (int i = 0; i <= cfg->site_count; i++) {
            bool ts = (i == cfg->site_count);
            const char *dom = ts ? cfg->ts_domain : cfg->site[i].domain;
            const char *ip = ts ? cfg->ts_dns : cfg->site[i].server;
            if (is_valid_dns_domain(dom) && is_valid_ipv4_str(ip)) {
                int n = snprintf(buf + off, buf_sz - off, "server=/%s/%s\n", dom, ip);
                if (n > 0 && (size_t)n < buf_sz - off) {
                    off += (size_t)n;
                    count++;
                }
            }
        }
    }

    if (count == 0) {
        copy_str(buf, buf_sz, "# poa-split-dns inactive\n");
    }
    if (rule_count_out) *rule_count_out = count;
}

static void signal_dnsmasq_reload(bool need_restart) {
    const char *nosig = getenv("POA_TEST_NO_SIGNAL");
    if (nosig && strcmp(nosig, "1") == 0) return;

    if (!need_restart) {
        const char *pdir = cfg_path("POA_DNSMASQ_PID_DIR", DEFAULT_DNSMASQ_PID_DIR);
        DIR *d = opendir(pdir);
        int signaled = 0;
        if (d) {
            struct dirent *ent;
            while ((ent = readdir(d)) != NULL) {
                size_t nl = strlen(ent->d_name);
                if (strncmp(ent->d_name, "dnsmasq", 7) != 0 || nl < 11 ||
                    strcmp(ent->d_name + nl - 4, ".pid") != 0) {
                    continue;
                }
                char ppath[320];
                if ((size_t)snprintf(ppath, sizeof(ppath), "%s/%s", pdir, ent->d_name) >= sizeof(ppath)) {
                    continue;
                }
                FILE *pf = fopen(ppath, "r");
                if (!pf) continue;
                long pid_l = 0;
                int ok = (fscanf(pf, "%ld", &pid_l) == 1);
                fclose(pf);
                if (!ok || pid_l <= 1) continue;

                char cpath[64], comm[64];
                snprintf(cpath, sizeof(cpath), "/proc/%ld/comm", pid_l);
                FILE *cf = fopen(cpath, "r");
                if (!cf) continue;
                bool is_dnsmasq = (fgets(comm, sizeof(comm), cf) != NULL &&
                                   strncmp(comm, "dnsmasq", 7) == 0);
                fclose(cf);
                if (is_dnsmasq && kill((pid_t)pid_l, SIGHUP) == 0) {
                    signaled++;
                }
            }
            closedir(d);
        }
        if (signaled > 0) return;
    }

    const char *init_bin = cfg_path("POA_DNSMASQ_INIT", DEFAULT_DNSMASQ_INIT);
    if (access(init_bin, X_OK) == 0) {
        spawn_dnsmasq_init(need_restart);
    }
}

static bool write_file_inplace(const char *path, const char *buf, size_t len) {
    int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (fd < 0) return false;
    size_t written = 0;
    while (written < len) {
        ssize_t n = write(fd, buf + written, len - written);
        if (n < 0) {
            if (errno == EINTR) continue;
            close(fd);
            return false;
        }
        written += (size_t)n;
    }
    (void)fchmod(fd, 0644);
    return close(fd) == 0;
}

static bool sync_split_dns(bool force_inactive) {
    struct split_dns_cfg cfg;
    read_split_dns_cfg(&cfg);

    const char *reason = "inactive";
    bool desired = false;
    if (force_inactive) {
        reason = "shutdown";
    } else {
        desired = compute_split_dns_desired(&g_state, &cfg, &reason);
    }

    char buf[SPLIT_DNS_BUF];
    int rules = 0;
    build_split_dns_content(desired, &cfg, buf, sizeof(buf), &rules);
    bool active = (desired && rules > 0);
    if (desired && rules == 0) reason = "no_rules";

    bool state_changed = (g_state.split_dns_enabled != cfg.enabled ||
                          g_state.split_dns_active != (active ? 1 : 0) ||
                          g_state.split_dns_rules != rules ||
                          strcmp(g_state.split_dns_reason, reason) != 0);

    g_state.split_dns_enabled = cfg.enabled;
    g_state.split_dns_active = active ? 1 : 0;
    g_state.split_dns_rules = rules;
    copy_str(g_state.split_dns_reason, sizeof(g_state.split_dns_reason), reason);

    const char *path = cfg_path("POA_SPLIT_DNS_FILE", DEFAULT_SPLIT_DNS_FILE);
    struct stat st;
    bool existed = (stat(path, &st) == 0);

    if (!g_split_dns_inited) {
        g_last_split_dns_buf[0] = '\0';
        if (existed) {
            int rfd = open(path, O_RDONLY | O_CLOEXEC);
            if (rfd >= 0) {
                ssize_t n = read(rfd, g_last_split_dns_buf, sizeof(g_last_split_dns_buf) - 1);
                if (n > 0) g_last_split_dns_buf[n] = '\0';
                close(rfd);
            }
        }
        g_split_dns_inited = true;
    }

    if (!existed || strcmp(g_last_split_dns_buf, buf) != 0) {
        ensure_parent_dir(path);
        if (write_file_inplace(path, buf, strlen(buf))) {
            copy_str(g_last_split_dns_buf, sizeof(g_last_split_dns_buf), buf);
            signal_dnsmasq_reload(!existed);
            return true;
        }
    }
    return state_changed;
}

static int read_eth1_carrier(void) {
    FILE *f = fopen(cfg_path("POA_CARRIER_FILE", DEFAULT_CARRIER_FILE), "r");
    if (!f) return 0;
    char buf[16];
    int c = 0;
    if (fgets(buf, sizeof(buf), f) && buf[0] == '1') c = 1;
    fclose(f);
    return c;
}

static int check_wan_default_route(void) {
    FILE *f = fopen(cfg_path("POA_ROUTE_FILE", DEFAULT_ROUTE_FILE), "r");
    if (!f) return 0;
    char line[256];
    int first = 1;
    int found = 0;
    while (fgets(line, sizeof(line), f)) {
        if (first) {
            first = 0;
            continue;
        }
        char iface[64];
        unsigned long dest = 1, gw = 0, flags = 0, mask = 1;
        if (sscanf(line, "%63s %lx %lx %lx %*s %*s %*s %lx", iface, &dest, &gw, &flags, &mask) == 5) {
            (void)gw;
            if (strcmp(iface, "lo") == 0 || strcmp(iface, "br-lan") == 0) continue;
            if (dest == 0 && mask == 0 && (flags & 0x1UL)) {
                found = 1;
                break;
            }
        }
    }
    fclose(f);
    return found;
}

/* Returns: 0 = tailscale0 missing, 1 = tailscale0 up (no CGNAT IP), 2 = tailscale0 up with 100.64.0.0/10 IP */
static int check_tailscale_iface(void) {
    struct ifaddrs *ifaddr = NULL;
    if (getifaddrs(&ifaddr) != 0) return 0;

    int status = 0;
    for (struct ifaddrs *ifa = ifaddr; ifa != NULL; ifa = ifa->ifa_next) {
        if (!ifa->ifa_name || strcmp(ifa->ifa_name, "tailscale0") != 0) continue;
        if (status < 1) status = 1;
        if (ifa->ifa_addr && ifa->ifa_addr->sa_family == AF_INET) {
            struct sockaddr_in *sin = (struct sockaddr_in *)ifa->ifa_addr;
            uint32_t ip = ntohl(sin->sin_addr.s_addr);
            if ((ip & 0xFFC00000U) == 0x64400000U) {
                status = 2;
                break;
            }
        }
    }
    freeifaddrs(ifaddr);
    return status;
}

static long get_mem_available_kb(void) {
    FILE *f = fopen("/proc/meminfo", "r");
    if (!f) return -1;
    char line[128];
    long val = -1;
    while (fgets(line, sizeof(line), f)) {
        if (strncmp(line, "MemAvailable:", 13) == 0) {
            if (sscanf(line + 13, "%ld", &val) == 1) break;
        }
    }
    fclose(f);
    return val;
}

/* Some hotels use 1.1.1.1 for themselves and answer there with their sign-in page for ever, also after
 * the sign-in. So a sign-in page seen there only counts if the second address of the same service does
 * not give its real answer either. */
#define PORTAL_IP       "1.1.1.1"
#define PORTAL_IP_AGAIN "1.0.0.1"

/* The real 1.1.1.1 redirects to its own start page. Any other address there, also on the same host,
 * is somebody's sign-in page. */
static bool is_probe_home(const char *url) {
    static const char *const homes[] = { "https://1.1.1.1", "https://1.0.0.1", "https://one.one.one.one" };
    for (size_t i = 0; i < sizeof(homes) / sizeof(homes[0]); i++) {
        size_t n = strlen(homes[i]);
        if (strncasecmp(url, homes[i], n) != 0) continue;
        const char *end = url + n;
        if (*end == '/') end++;
        if (*end == '\0' || isspace((unsigned char)*end)) return true;
    }
    return false;
}

static int http_code(const char *resp) {
    if (!resp || strncmp(resp, "HTTP/", 5) != 0) return 0;
    const char *sp = strchr(resp, ' ');
    return sp ? atoi(sp) : 0;
}

/* The answer only the real service gives: a redirect to its own start page */
static bool is_home_redirect(const char *resp) {
    if (http_code(resp) != 301) return false;
    const char *p = strchr(resp, '\n');
    while (p && *p) {
        p++;
        if (*p == '\r' || *p == '\n') break;
        if (strncasecmp(p, "location:", 9) == 0) {
            const char *loc = p + 9;
            while (*loc == ' ' || *loc == '\t') loc++;
            return is_probe_home(loc);
        }
        p = strchr(p, '\n');
    }
    return false;
}

/*
 * Classify an HTTP response to GET http://1.1.1.1/ for captive-portal detection.
 * Returns 1 if captive portal detected, 0 otherwise (204 or normal Cloudflare HTTPS redirect).
 */
static int is_captive_http_response(const char *resp) {
    int code = http_code(resp);
    if (code == 301) return is_home_redirect(resp) ? 0 : 1;
    return code == 200 || code == 302 || code == 303 || code == 307 || code == 308;
}

static void smart_record_history(struct smart_state *sm, int64_t ts, const char *type,
                                 const char *recommended, const char *action, const char *evidence) {
    if (sm->history_count > 0) {
        const struct smart_history_entry *top = &sm->history[0];
        if (strcmp(top->type, type) == 0 &&
            strcmp(top->action, action) == 0 &&
            (ts - top->ts) <= 60) {
            return;
        }
    }
    int move = (sm->history_count < SMART_HIST_MAX) ? sm->history_count : (SMART_HIST_MAX - 1);
    for (int i = move; i > 0; i--) {
        sm->history[i] = sm->history[i - 1];
    }
    sm->history[0].ts = ts;
    copy_str(sm->history[0].type, sizeof(sm->history[0].type), type);
    copy_str(sm->history[0].recommended, sizeof(sm->history[0].recommended), recommended);
    copy_str(sm->history[0].action, sizeof(sm->history[0].action), action);
    copy_str(sm->history[0].evidence, sizeof(sm->history[0].evidence), evidence);
    if (sm->history_count < SMART_HIST_MAX) sm->history_count++;
}

static void ensure_parent_dir(const char *path) {
    char dir[256];
    copy_str(dir, sizeof(dir), path);
    char *slash = strrchr(dir, '/');
    if (!slash || slash == dir) return;
    *slash = '\0';

    for (char *p = dir + 1; *p; p++) {
        if (*p == '/') {
            *p = '\0';
            (void)mkdir(dir, 0755);
            *p = '/';
        }
    }
    (void)mkdir(dir, 0755);
}

static void json_write_str(FILE *f, const char *s) {
    fputc('"', f);
    if (s) {
        for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
            switch (*p) {
                case '"':  fputs("\\\"", f); break;
                case '\\': fputs("\\\\", f); break;
                case '\b': fputs("\\b", f); break;
                case '\f': fputs("\\f", f); break;
                case '\n': fputs("\\n", f); break;
                case '\r': fputs("\\r", f); break;
                case '\t': fputs("\\t", f); break;
                default:
                    if (*p < 0x20) {
                        fprintf(f, "\\u%04x", *p);
                    } else {
                        fputc(*p, f);
                    }
                    break;
            }
        }
    }
    fputc('"', f);
}

static int write_state_json_atomic(const struct poa_state *st) {
    const char *state_path = cfg_path("POA_STATE_FILE", DEFAULT_STATE_FILE);
    const char *lock_path = cfg_path("POA_STATE_LOCK", DEFAULT_STATE_LOCK);

    ensure_parent_dir(state_path);
    ensure_parent_dir(lock_path);

    int lfd = open(lock_path, O_CREAT | O_RDWR | O_CLOEXEC, 0644);
    if (lfd >= 0) {
        while (flock(lfd, LOCK_EX) < 0 && errno == EINTR) {}
    }

    char tmp_path[320];
    if ((size_t)snprintf(tmp_path, sizeof(tmp_path), "%s.tmp.%ld", state_path, (long)getpid()) >= sizeof(tmp_path)) {
        if (lfd >= 0) { flock(lfd, LOCK_UN); close(lfd); }
        return -1;
    }

    FILE *f = fopen(tmp_path, "w");
    if (!f) {
        if (lfd >= 0) { flock(lfd, LOCK_UN); close(lfd); }
        return -1;
    }

    enum led_pattern pat = st->led_pat;
    if (pat < 0 || pat >= LED_PAT_COUNT) pat = LED_PAT_OFF;
    const struct led_pattern_spec *sp = &g_led_specs[pat];

    fputs("{\n", f);
    fprintf(f, "  \"schema_version\": 1,\n");
    fprintf(f, "  \"epoch\": %u,\n", st->epoch);
    fprintf(f, "  \"updated_at\": %lld,\n", (long long)st->updated_at);
    fprintf(f, "  \"uptime_monotonic\": %lld,\n", (long long)st->uptime_monotonic);
    fputs("  \"mode\": ", f); json_write_str(f, st->mode); fputs(",\n", f);
    fputs("  \"last_krones_mode\": ", f); json_write_str(f, st->last_krones_mode); fputs(",\n", f);
    fputs("  \"source\": ", f); json_write_str(f, st->source); fputs(",\n", f);
    fprintf(f, "  \"manual_override\": %s,\n", st->manual_override ? "true" : "false");
    fputs("  \"switch_pos\": ", f); json_write_str(f, st->switch_pos); fputs(",\n", f);
    fprintf(f, "  \"transition_in_progress\": %s,\n", st->transition_in_progress ? "true" : "false");
    fputs("  \"transition_target\": ", f); json_write_str(f, st->transition_target); fputs(",\n", f);
    fputs("  \"last_error\": ", f); json_write_str(f, st->last_error); fputs(",\n", f);
    fprintf(f, "  \"eth1_carrier\": %d,\n", st->eth1_carrier);
    fprintf(f, "  \"wan_up\": %s,\n", st->wan_up ? "true" : "false");
    fprintf(f, "  \"internet_ok\": %s,\n", st->internet_ok ? "true" : "false");
    fprintf(f, "  \"captive_portal\": %s,\n", st->captive_portal ? "true" : "false");
    fprintf(f, "  \"ts_state\": %d,\n", st->ts_state);
    fprintf(f, "  \"ts_user_stopped\": %s,\n", st->ts_user_stopped ? "true" : "false");
    fprintf(f, "  \"split_dns_enabled\": %s,\n", st->split_dns_enabled ? "true" : "false");
    fprintf(f, "  \"split_dns_active\": %s,\n", st->split_dns_active ? "true" : "false");
    fprintf(f, "  \"split_dns_rules\": %d,\n", st->split_dns_rules);
    fputs("  \"split_dns_reason\": ", f); json_write_str(f, st->split_dns_reason); fputs(",\n", f);
    fprintf(f, "  \"mem_avail_kb\": %ld,\n", st->mem_avail_kb);
    fputs("  \"led_pattern\": ", f); json_write_str(f, sp->name); fputs(",\n", f);
    fputs("  \"led_trigger\": ", f); json_write_str(f, sp->trigger); fputs(",\n", f);
    fprintf(f, "  \"led_brightness\": %d,\n", sp->brightness);
    fprintf(f, "  \"led_delay_on\": %d,\n", sp->delay_on);
    fprintf(f, "  \"led_delay_off\": %d,\n", sp->delay_off);

    const struct smart_state *sm = &st->smart;
    fputs("  \"smart\": {\n", f);
    fprintf(f, "    \"timestamp\": %lld,\n", (long long)sm->timestamp);
    fprintf(f, "    \"eth1_carrier\": %d,\n", sm->eth1_carrier);
    fputs("    \"current_mode\": ", f); json_write_str(f, sm->current_mode); fputs(",\n", f);
    fputs("    \"detected_type\": ", f); json_write_str(f, sm->detected_type); fputs(",\n", f);
    fputs("    \"recommended_mode\": ", f); json_write_str(f, sm->recommended_mode); fputs(",\n", f);
    fputs("    \"matched_profile\": ", f); json_write_str(f, sm->matched_profile); fputs(",\n", f);
    fputs("    \"confidence\": ", f); json_write_str(f, sm->confidence); fputs(",\n", f);
    fputs("    \"evidence\": ", f); json_write_str(f, sm->evidence); fputs(",\n", f);
    fputs("    \"action_taken\": ", f); json_write_str(f, sm->action_taken); fputs(",\n", f);
    fputs("    \"suggested_ip\": ", f); json_write_str(f, sm->suggested_ip); fputs(",\n", f);
    fputs("    \"suggested_mask\": ", f); json_write_str(f, sm->suggested_mask); fputs(",\n", f);
    fputs("    \"suggested_gw\": ", f); json_write_str(f, sm->suggested_gw); fputs(",\n", f);
    fputs("    \"suggested_routes\": ", f); json_write_str(f, sm->suggested_routes); fputs(",\n", f);
    fputs("    \"history\": [", f);
    for (int i = 0; i < sm->history_count; i++) {
        const struct smart_history_entry *e = &sm->history[i];
        fputs(i == 0 ? "\n      {" : ",\n      {", f);
        fprintf(f, "\"ts\": %lld, \"type\": ", (long long)e->ts);
        json_write_str(f, e->type);
        fputs(", \"recommended\": ", f);
        json_write_str(f, e->recommended);
        fputs(", \"action\": ", f);
        json_write_str(f, e->action);
        fputs(", \"evidence\": ", f);
        json_write_str(f, e->evidence);
        fputc('}', f);
    }
    if (sm->history_count > 0) fputs("\n    ", f);
    fputs("]\n  }\n}\n", f);

    int rc = 0;
    if (fflush(f) != 0 || fsync(fileno(f)) != 0) rc = -1;
    if (fclose(f) != 0) rc = -1;
    if (rc == 0) {
        (void)chmod(tmp_path, 0644);
        if (rename(tmp_path, state_path) != 0) rc = -1;
    }
    if (rc != 0) (void)unlink(tmp_path);

    if (lfd >= 0) {
        flock(lfd, LOCK_UN);
        close(lfd);
    }
    return rc;
}

static void init_state(void) {
    memset(&g_state, 0, sizeof(g_state));
    copy_str(g_state.mode, sizeof(g_state.mode), "travel");
    copy_str(g_state.last_krones_mode, sizeof(g_state.last_krones_mode), "krones_machine");
    copy_str(g_state.source, sizeof(g_state.source), "init");
    copy_str(g_state.switch_pos, sizeof(g_state.switch_pos), "unknown");
    copy_str(g_state.smart.current_mode, sizeof(g_state.smart.current_mode), "travel");
    copy_str(g_state.smart.detected_type, sizeof(g_state.smart.detected_type), "idle");
    copy_str(g_state.smart.confidence, sizeof(g_state.smart.confidence), "none");
    copy_str(g_state.smart.evidence, sizeof(g_state.smart.evidence),
             "Not yet scanned. Plug a cable into eth1 or click Detect Now.");
    copy_str(g_state.smart.action_taken, sizeof(g_state.smart.action_taken), "none");

    read_fieldmode_cfg(g_state.mode, sizeof(g_state.mode),
                       g_state.last_krones_mode, sizeof(g_state.last_krones_mode));
    g_state.manual_override = is_ot_mode_str(g_state.mode) ? read_saved_override() : 0;
    copy_str(g_state.smart.current_mode, sizeof(g_state.smart.current_mode), g_state.mode);
    g_state.eth1_carrier = read_eth1_carrier();
    g_state.smart.eth1_carrier = g_state.eth1_carrier;
    g_state.wan_up = check_wan_default_route();
    g_state.ts_state = check_tailscale_iface();
    g_state.ts_user_stopped = is_ts_user_stopped();
    g_state.split_dns_enabled = 1;
    copy_str(g_state.split_dns_reason, sizeof(g_state.split_dns_reason), "ts_stopped");
    g_state.mem_avail_kb = get_mem_available_kb();
    g_state.updated_at = (int64_t)time(NULL);
    g_state.uptime_monotonic = monotonic_sec();
    g_state.led_pat = compute_led_pattern(&g_state, g_state.uptime_monotonic);
}

/* L2 bridge without a cable: true once the link has been gone for L2_UNPLUG_SEC */
static bool l2_unplug_expired(const char *mode, int carrier, int64_t now, int64_t *since) {
    if (strcmp(mode, "krones_l2") != 0 || carrier == 1) {
        *since = -1;
        return false;
    }
    if (*since < 0) *since = now;
    if (now - *since < L2_UNPLUG_SEC) return false;
    *since = now; /* retry later if the switch to Travel fails */
    return true;
}

/* True when tailscale0 has been missing for three checks although there is a way out, at most once a
 * minute. Line modes send no internet probes, so there a default route has to be enough. */
static bool ts_restart_due(const struct poa_state *st, int64_t now, int *streak, int64_t *last) {
    bool way_out = is_ot_mode_str(st->mode) ? st->wan_up : (st->internet_ok && !st->captive_portal);
    if (!way_out || st->ts_state != 0 || st->ts_user_stopped || st->transition_in_progress) {
        *streak = 0;
        return false;
    }
    (*streak)++;
    if (*streak < 3 || (*last != 0 && now - *last < 60)) return false;
    *last = now;
    return true;
}

static void btn_apply_press(struct poa_state *st, enum btn_desired *desired, const char *button) {
    if (!button) return;
    if (strcmp(button, "BTN_0") == 0) {
        copy_str(st->switch_pos, sizeof(st->switch_pos), "right");
        st->manual_override = 1;
        *desired = BTN_DESIRED_KRONES;
        st->epoch++;
    } else if (strcmp(button, "BTN_1") == 0) {
        copy_str(st->switch_pos, sizeof(st->switch_pos), "left");
        st->manual_override = 0;
        *desired = BTN_DESIRED_TRAVEL;
        st->epoch++;
    }
}

static void close_inherited_fds(void) {
    long maxfd = sysconf(_SC_OPEN_MAX);
    if (maxfd < 64 || maxfd > 256) maxfd = 256;
    for (int fd = 3; fd < (int)maxfd; fd++) {
        close(fd);
    }
}

static void redirect_std_devnull(void) {
    int devnull = open("/dev/null", O_RDWR);
    if (devnull >= 0) {
        dup2(devnull, STDIN_FILENO);
        dup2(devnull, STDOUT_FILENO);
        dup2(devnull, STDERR_FILENO);
        if (devnull > STDERR_FILENO) close(devnull);
    }
}

static pid_t spawn_cmd(const char *path, char *const argv[], const char *extra_env1, const char *extra_env2) {
    pid_t pid = fork();
    if (pid < 0) return -1;
    if (pid == 0) {
        redirect_std_devnull();
        close_inherited_fds();
        if (extra_env1) {
            char buf[64];
            copy_str(buf, sizeof(buf), extra_env1);
            char *eq = strchr(buf, '=');
            if (eq) { *eq = '\0'; setenv(buf, eq + 1, 1); }
        }
        if (extra_env2) {
            char buf[64];
            copy_str(buf, sizeof(buf), extra_env2);
            char *eq = strchr(buf, '=');
            if (eq) { *eq = '\0'; setenv(buf, eq + 1, 1); }
        }
        unsetenv("POA_CONTROL_LOCK_OWNER");
        execv(path, argv);
        _exit(127);
    }
    return pid;
}

static pid_t spawn_tailscale_restart(void) {
    char *argv[] = { (char *)"tailscale", (char *)"restart", NULL };
    return spawn_cmd("/etc/init.d/tailscale", argv, NULL, NULL);
}

static int run_self_test(void) {
    struct poa_state st;
    int64_t now = 1000;
    int fails = 0;

#define CHECK(cond, msg) do { \
    if (!(cond)) { fprintf(stderr, "SELF-TEST FAIL: %s\n", msg); fails++; } \
} while (0)

    memset(&st, 0, sizeof(st));
    copy_str(st.mode, sizeof(st.mode), "travel");
    st.internet_ok = 1;
    st.ts_state = 2;

    CHECK(compute_led_pattern(&st, now) == LED_PAT_TS_UP, "travel+inet+ts -> ts_up");
    st.ts_state = 1;
    CHECK(compute_led_pattern(&st, now) == LED_PAT_INET_UP, "travel+inet+no_ts -> inet_up");
    st.internet_ok = 0;
    CHECK(compute_led_pattern(&st, now) == LED_PAT_NO_INET, "travel+no_inet -> no_inet");
    st.captive_portal = 1;
    CHECK(compute_led_pattern(&st, now) == LED_PAT_CAPTIVE, "captive overrides no_inet");
    copy_str(st.mode, sizeof(st.mode), "krones_machine");
    CHECK(compute_led_pattern(&st, now) == LED_PAT_OT_L3, "ot_l3 overrides captive");
    copy_str(st.mode, sizeof(st.mode), "krones_line");
    CHECK(compute_led_pattern(&st, now) == LED_PAT_OT_L3, "krones_line -> ot_l3");
    copy_str(st.mode, sizeof(st.mode), "krones_l2");
    CHECK(compute_led_pattern(&st, now) == LED_PAT_OT_L2, "krones_l2 -> ot_l2");
    st.error_until_mono = now + 5;
    CHECK(compute_led_pattern(&st, now) == LED_PAT_CONFLICT, "conflict overrides ot_l2");
    CHECK(compute_led_pattern(&st, now + 5) == LED_PAT_OT_L2, "expired conflict falls back to ot_l2");
    st.transition_in_progress = 1;
    CHECK(compute_led_pattern(&st, now) == LED_PAT_SWITCHING, "switching has highest priority");

    /* L2 bridge returns to Travel only after 30 s without a cable */
    int64_t since = -1;
    CHECK(!l2_unplug_expired("krones_l2", 0, 100, &since), "l2 unplug: timer starts");
    CHECK(!l2_unplug_expired("krones_l2", 0, 129, &since), "l2 unplug: 29 s is too early");
    CHECK(!l2_unplug_expired("krones_l2", 1, 130, &since) && since == -1, "l2 unplug: replug resets");
    CHECK(!l2_unplug_expired("krones_l2", 0, 140, &since), "l2 unplug: timer restarts");
    CHECK(l2_unplug_expired("krones_l2", 0, 170, &since), "l2 unplug: expires after 30 s");
    CHECK(!l2_unplug_expired("krones_line", 0, 900, &since), "l2 unplug: other modes unaffected");

    /* Tailscale is restarted when its interface is gone and there is a way out */
    int streak = 0;
    int64_t last = 0;
    struct poa_state ts;
    memset(&ts, 0, sizeof(ts));
    copy_str(ts.mode, sizeof(ts.mode), "krones_line");
    ts.wan_up = 1;
    CHECK(!ts_restart_due(&ts, 100, &streak, &last), "ts restart: 1st miss waits");
    CHECK(!ts_restart_due(&ts, 105, &streak, &last), "ts restart: 2nd miss waits");
    CHECK(ts_restart_due(&ts, 110, &streak, &last), "ts restart: 3rd miss restarts in line mode");
    CHECK(!ts_restart_due(&ts, 125, &streak, &last), "ts restart: not twice within 60 s");
    CHECK(ts_restart_due(&ts, 170, &streak, &last), "ts restart: again after 60 s");
    struct { const char *mode, *msg; int wan, inet, portal, stopped, moving, iface, due; } tsc[] = {
        { "krones_line", "ts restart: no uplink", 0, 0, 0, 0, 0, 0, 0 },
        { "krones_line", "ts restart: stopped by the user", 1, 0, 0, 1, 0, 0, 0 },
        { "krones_line", "ts restart: during a mode switch", 1, 0, 0, 0, 1, 0, 0 },
        { "krones_line", "ts restart: interface present", 1, 0, 0, 0, 0, 1, 0 },
        { "krones_l2", "ts restart: L2 counts as a line mode", 1, 0, 0, 0, 0, 0, 1 },
        { "travel", "ts restart: Travel without internet", 1, 0, 0, 0, 0, 0, 0 },
        { "travel", "ts restart: Travel behind a sign-in page", 1, 1, 1, 0, 0, 0, 0 },
        { "travel", "ts restart: Travel with internet", 1, 1, 0, 0, 0, 0, 1 },
    };
    for (size_t i = 0; i < sizeof(tsc) / sizeof(tsc[0]); i++) {
        int due = 0;
        streak = 0;
        last = 0;
        copy_str(ts.mode, sizeof(ts.mode), tsc[i].mode);
        ts.wan_up = tsc[i].wan;
        ts.internet_ok = tsc[i].inet;
        ts.captive_portal = tsc[i].portal;
        ts.ts_user_stopped = tsc[i].stopped;
        ts.transition_in_progress = tsc[i].moving;
        ts.ts_state = tsc[i].iface;
        for (int t = 0; t < 4; t++) due |= ts_restart_due(&ts, 100 + 5 * t, &streak, &last);
        CHECK(due == tsc[i].due, tsc[i].msg);
    }

    /* Captive portal parser */
    CHECK(is_captive_http_response("HTTP/1.1 204 No Content\r\n\r\n") == 0, "204 not captive");
    CHECK(is_captive_http_response("HTTP/1.1 301 Moved Permanently\r\nLocation: https://1.1.1.1/\r\n\r\n") == 0, "301 to https://1.1.1.1 not captive");
    CHECK(is_captive_http_response("HTTP/1.1 301 Moved Permanently\r\nLocation: https://one.one.one.one/\r\n\r\n") == 0, "301 to one.one.one.one not captive");
    CHECK(is_captive_http_response("HTTP/1.1 301 Moved Permanently\r\nLocation: https://1.1.1.1\r\n\r\n") == 0, "301 to https://1.1.1.1 without a slash not captive");
    CHECK(is_captive_http_response("HTTP/1.1 301 Moved Permanently\r\nLocation: http://hotel.local/login\r\n\r\n") == 1, "301 to hotel portal is captive");
    CHECK(is_captive_http_response("HTTP/1.1 301 Moved Permanently\r\nLocation: https://1.1.1.1/login.html\r\n\r\n") == 1, "301 to a sign-in page on 1.1.1.1 is captive");
    CHECK(is_captive_http_response("HTTP/1.1 301 Moved Permanently\r\nLocation: https://1.1.1.1/?mac=1\r\n\r\n") == 1, "301 to 1.1.1.1 with a query is captive");
    CHECK(is_captive_http_response("HTTP/1.1 301 Moved Permanently\r\nLocation: https://1.1.1.10/\r\n\r\n") == 1, "301 to 1.1.1.10 is captive");
    CHECK(is_home_redirect("HTTP/1.1 301 Moved Permanently\r\nLocation: https://1.0.0.1/\r\n\r\n"), "1.0.0.1 gives its real answer");
    CHECK(!is_home_redirect("HTTP/1.1 200 OK\r\n\r\n<html>login</html>") && !is_home_redirect(""), "a page or silence is not the real answer");
    CHECK(is_captive_http_response("HTTP/1.1 301 Moved Permanently\r\nLocation: https://one.one.one.one.hotel.example/\r\n\r\n") == 1, "301 to a lookalike name is captive");
    CHECK(is_captive_http_response("HTTP/1.1 302 Found\r\nLocation: http://10.0.0.1/portal\r\n\r\n") == 1, "302 is captive");
    CHECK(is_captive_http_response("HTTP/1.0 200 OK\r\nContent-Type: text/html\r\n\r\n<html>login</html>") == 1, "200 HTML is captive");

    /* Button rapid reversal convergence */
    enum btn_desired desired = BTN_DESIRED_NONE;
    btn_apply_press(&st, &desired, "BTN_0");
    CHECK(desired == BTN_DESIRED_KRONES && st.manual_override == 1 && strcmp(st.switch_pos, "right") == 0, "BTN_0 sets krones+override");
    btn_apply_press(&st, &desired, "BTN_1");
    CHECK(desired == BTN_DESIRED_TRAVEL && st.manual_override == 0 && strcmp(st.switch_pos, "left") == 0, "BTN_1 reverses to travel+auto");

    /* Atomic JSON write + escaping + smart history dedup */
    char tmp_state[128], tmp_lock[128];
    snprintf(tmp_state, sizeof(tmp_state), "/tmp/poa-selftest-%ld.json", (long)getpid());
    snprintf(tmp_lock, sizeof(tmp_lock), "/tmp/poa-selftest-%ld.lock", (long)getpid());
    setenv("POA_STATE_FILE", tmp_state, 1);
    setenv("POA_STATE_LOCK", tmp_lock, 1);

    copy_str(st.last_error, sizeof(st.last_error), "bad \"quote\" \\ slash\nline2");
    st.transition_in_progress = 0;
    st.error_until_mono = 0;
    st.led_pat = compute_led_pattern(&st, now);
    smart_record_history(&st.smart, 100, "wan_dhcp", "travel", "kept", "ev1");
    smart_record_history(&st.smart, 110, "wan_dhcp", "travel", "kept", "ev1-dup");
    CHECK(st.smart.history_count == 1, "smart history deduplicates within 60s");
    smart_record_history(&st.smart, 200, "krones_machine", "krones_machine", "switched", "PLC .2");
    CHECK(st.smart.history_count == 2 && strcmp(st.smart.history[0].type, "krones_machine") == 0, "smart history prepends new entry");
    CHECK(write_state_json_atomic(&st) == 0, "atomic JSON write succeeds");

    /* Smart policy UCI parser */
    char tmp_poaui[128];
    snprintf(tmp_poaui, sizeof(tmp_poaui), "/tmp/poa-selftest-poaui-%ld", (long)getpid());
    setenv("POA_POAUI_CFG", tmp_poaui, 1);
    FILE *pf = fopen(tmp_poaui, "w");
    CHECK(pf != NULL, "poaui temp config writable");
    if (pf) {
        fputs("config smart 'smart'\n\toption policy 'off'\n", pf);
        fclose(pf);
    }
    CHECK(read_smart_policy_off() == true, "policy 'off' detected");
    pf = fopen(tmp_poaui, "w");
    if (pf) {
        fputs("config smart 'smart'\n\toption policy 'auto'\n", pf);
        fclose(pf);
    }
    CHECK(read_smart_policy_off() == false, "policy 'auto' not off");
    (void)unlink(tmp_poaui);

    /* Manual override survives a reboot */
    setenv("POA_FIELDMODE_CFG", tmp_poaui, 1);
    pf = fopen(tmp_poaui, "w");
    if (pf) {
        fputs("\nconfig global 'global'\n\toption mode 'krones_l2'\n\toption manual_override '1'\n"
              "\nconfig profile 'x'\n\toption manual_override '0'\n", pf);
        fclose(pf);
    }
    init_state();
    CHECK(g_state.manual_override == 1, "saved manual override restored in OT mode");
    pf = fopen(tmp_poaui, "w");
    if (pf) {
        fputs("config global 'global'\n\toption mode 'travel'\n\toption manual_override '1'\n", pf);
        fclose(pf);
    }
    init_state();
    CHECK(g_state.manual_override == 0, "no manual override in travel mode");
    (void)unlink(tmp_poaui);
    unsetenv("POA_FIELDMODE_CFG");

    /* Split-DNS validators, decision matrix, content builder, and in-place inode write */
    CHECK(is_valid_dns_domain("one.example.net") == true, "valid site domain");
    CHECK(is_valid_dns_domain("example-tailnet.ts.net") == true, "valid ts domain");
    CHECK(is_valid_dns_domain("bad/domain") == false, "reject slash in domain");
    CHECK(is_valid_dns_domain("a..b.eu") == false, "reject double dot domain");
    CHECK(is_valid_dns_domain("-bad.com") == false, "reject leading dash domain");
    CHECK(is_valid_dns_domain("nodot") == false, "reject domain without dot");
    CHECK(is_valid_dns_domain("a b.com") == false, "reject whitespace in domain");

    CHECK(is_valid_ipv4_str("10.0.50.11") == true, "valid site dns ip");
    CHECK(is_valid_ipv4_str("100.100.100.100") == true, "valid magicdns ip");
    CHECK(is_valid_ipv4_str("0.0.0.0") == false, "reject 0.0.0.0");
    CHECK(is_valid_ipv4_str("255.255.255.255") == false, "reject 255.255.255.255");
    CHECK(is_valid_ipv4_str("999.1.1.1") == false, "reject 999.1.1.1");
    CHECK(is_valid_ipv4_str("10.0.50.11\n") == false, "reject trailing newline ip");

    struct split_dns_cfg scfg;
    memset(&scfg, 0, sizeof(scfg));
    scfg.enabled = 1;
    copy_str(scfg.site[0].domain, sizeof(scfg.site[0].domain), "one.example.net");
    copy_str(scfg.site[0].server, sizeof(scfg.site[0].server), "10.0.50.11");
    copy_str(scfg.site[1].domain, sizeof(scfg.site[1].domain), "two.example.net");
    scfg.site[1].server[0] = '\0';
    scfg.site_count = 2;
    copy_str(scfg.ts_domain, sizeof(scfg.ts_domain), "example-tailnet.ts.net");
    copy_str(scfg.ts_dns, sizeof(scfg.ts_dns), "100.100.100.100");

    struct poa_state sst;
    memset(&sst, 0, sizeof(sst));
    copy_str(sst.mode, sizeof(sst.mode), "travel");
    sst.ts_state = 2;
    const char *sreason = "";
    CHECK(compute_split_dns_desired(&sst, &scfg, &sreason) == true && strcmp(sreason, "active") == 0, "split-dns active when travel+ts up");
    sst.ts_state = 1;
    CHECK(compute_split_dns_desired(&sst, &scfg, &sreason) == false, "split-dns off when ts_state=1");
    sst.ts_state = 0;
    CHECK(compute_split_dns_desired(&sst, &scfg, &sreason) == false, "split-dns off when ts_state=0");
    sst.ts_state = 2;
    sst.ts_user_stopped = 1;
    CHECK(compute_split_dns_desired(&sst, &scfg, &sreason) == false, "split-dns off when ts_user_stopped");
    sst.ts_user_stopped = 0;
    sst.captive_portal = 1;
    CHECK(compute_split_dns_desired(&sst, &scfg, &sreason) == false, "split-dns off when captive portal");
    sst.captive_portal = 0;
    sst.transition_in_progress = 1;
    CHECK(compute_split_dns_desired(&sst, &scfg, &sreason) == false, "split-dns off during transition");
    sst.transition_in_progress = 0;
    copy_str(sst.mode, sizeof(sst.mode), "krones_machine");
    CHECK(compute_split_dns_desired(&sst, &scfg, &sreason) == false, "split-dns off on krones_machine");
    copy_str(sst.mode, sizeof(sst.mode), "krones_line");
    CHECK(compute_split_dns_desired(&sst, &scfg, &sreason) == false, "split-dns off on krones_line");
    copy_str(sst.mode, sizeof(sst.mode), "krones_l2");
    CHECK(compute_split_dns_desired(&sst, &scfg, &sreason) == false, "split-dns off on krones_l2");
    copy_str(sst.mode, sizeof(sst.mode), "travel");
    scfg.enabled = 0;
    CHECK(compute_split_dns_desired(&sst, &scfg, &sreason) == false, "split-dns off when disabled");
    scfg.enabled = 1;

    char sbuf[SPLIT_DNS_BUF];
    int srules = 0;
    build_split_dns_content(true, &scfg, sbuf, sizeof(sbuf), &srules);
    CHECK(srules == 2 && strstr(sbuf, "server=/one.example.net/10.0.50.11\n") != NULL &&
          strstr(sbuf, "server=/example-tailnet.ts.net/100.100.100.100\n") != NULL, "split-dns builds 2 rules when a site has no server");
    copy_str(scfg.site[1].server, sizeof(scfg.site[1].server), "10.12.50.11");
    build_split_dns_content(true, &scfg, sbuf, sizeof(sbuf), &srules);
    CHECK(srules == 3 && strstr(sbuf, "server=/two.example.net/10.12.50.11\n") != NULL, "split-dns builds 3 rules with both sites");
    build_split_dns_content(false, &scfg, sbuf, sizeof(sbuf), &srules);
    CHECK(srules == 0 && strcmp(sbuf, "# poa-split-dns inactive\n") == 0, "split-dns inactive header");

    char tmp_sdns[128], tmp_sdns_cfg[128];
    snprintf(tmp_sdns, sizeof(tmp_sdns), "/tmp/poa-selftest-split-%ld.servers", (long)getpid());
    snprintf(tmp_sdns_cfg, sizeof(tmp_sdns_cfg), "/tmp/poa-selftest-poaui-dns-%ld", (long)getpid());
    setenv("POA_TEST_NO_SIGNAL", "1", 1);
    setenv("POA_SPLIT_DNS_FILE", tmp_sdns, 1);
    setenv("POA_POAUI_CFG", tmp_sdns_cfg, 1);
    pf = fopen(tmp_sdns_cfg, "w");
    if (pf) {
        fputs("config split_dns 'split_dns'\n"
              "\toption enabled '1'\n"
              "\toption ts_domain 'example-tailnet.ts.net'\n"
              "\toption ts_dns '100.100.100.100'\n"
              "\nconfig dns_site 'site1'\n"
              "\toption domain 'one.example.net'\n"
              "\toption server '10.0.50.11'\n"
              "\nconfig dns_site 'site2'\n"
              "\toption domain 'two.example.net'\n"
              "\toption server '10.12.50.11'\n", pf);
        fclose(pf);
    }
    g_split_dns_inited = false;
    g_state = sst;
    CHECK(sync_split_dns(false) == true && g_state.split_dns_active == 1 && g_state.split_dns_rules == 3, "sync_split_dns activates 3 rules");
    struct stat st1, st2;
    CHECK(stat(tmp_sdns, &st1) == 0, "split-dns file created");
    copy_str(g_state.mode, sizeof(g_state.mode), "krones_machine");
    CHECK(sync_split_dns(false) == true && g_state.split_dns_active == 0 && strcmp(g_state.split_dns_reason, "ot_mode") == 0, "sync_split_dns clears on ot_mode");
    CHECK(stat(tmp_sdns, &st2) == 0 && st1.st_ino == st2.st_ino, "split-dns writes in-place preserving inode");
    (void)unlink(tmp_sdns);
    (void)unlink(tmp_sdns_cfg);

    FILE *f = fopen(tmp_state, "r");
    CHECK(f != NULL, "state JSON readable");
    if (f) {
        char buf[4096];
        size_t n = fread(buf, 1, sizeof(buf) - 1, f);
        buf[n] = '\0';
        fclose(f);
        CHECK(strstr(buf, "\"bad \\\"quote\\\" \\\\ slash\\nline2\"") != NULL, "JSON escapes quotes/backslashes/newlines");
        CHECK(strstr(buf, "\"led_pattern\": \"ot_l2\"") != NULL, "JSON records led_pattern");
        CHECK(strstr(buf, "\"manual_override\": false") != NULL, "JSON records manual_override");
    }
    (void)unlink(tmp_state);
    (void)unlink(tmp_lock);

#undef CHECK
    if (fails > 0) return 1;
    puts("ar300m-guard self-test: PASS");
    return 0;
}

#if AR300M_USE_UBUS

enum probe_stage {
    PROBE_IDLE = 0,
    PROBE_PRIMARY_443,
    PROBE_FALLBACK_53,
    PROBE_CAPTIVE_CONN_80,
    PROBE_CAPTIVE_SEND_80,
    PROBE_CAPTIVE_RECV_80,
};

static struct ubus_auto_conn g_ubus;
static struct ubus_event_handler g_net_ev;
static struct blob_buf g_bb;
static bool g_ubus_ready = false;

static struct uloop_timeout g_tick_timer;
static struct uloop_timeout g_probe_timer;
static struct uloop_timeout g_btn_debounce_timer;
static struct uloop_timeout g_err_timer;
static struct uloop_fd g_probe_ufd;
static struct uloop_process g_btn_proc;
static struct uloop_process g_unplug_proc;
static struct uloop_process g_detect_proc;
static struct uloop_process g_ts_proc;
static struct uloop_process g_dns_proc;

static enum probe_stage g_probe_stage = PROBE_IDLE;
static char g_probe_buf[1024];
static size_t g_probe_buf_len = 0;
static bool g_probe_tcp_ok = false;
static bool g_probe_again = false; /* asking PORTAL_IP_AGAIN */
static bool g_probe_missed = false;
static int64_t g_last_captive_check = 0;

static enum btn_desired g_btn_desired = BTN_DESIRED_NONE;
static enum btn_desired g_btn_last_dispatched = BTN_DESIRED_NONE;
static bool g_btn_proc_running = false;
static bool g_unplug_proc_running = false;
static int64_t g_l2_nolink_since = -1;
static bool g_btn_pending = false;

static bool g_detect_proc_running = false;
/* Queued detection request; the numerically largest one wins */
enum detect_req { DETECT_NONE = 0, DETECT_SUGGEST, DETECT_POLICY, DETECT_APPLY };
static enum detect_req g_detect_pending = DETECT_NONE;
static bool g_ts_proc_running = false;
static bool g_dns_proc_running = false;

static int g_ts_missing_streak = 0;
static int64_t g_last_ts_restart = 0;
static int64_t g_last_mem_warn = 0;

static void start_probe(void);
static void dispatch_btn_if_ready(void);
static void dispatch_detect(enum detect_req want, bool wait);
static void dispatch_pending_detect(void);
static void suggest_pending_detect(void);
static void run_watchdog_and_led(void);

static int64_t blob_get_i64_def(struct blob_attr *attr, int64_t def) {
    if (!attr) return def;
    int t = blobmsg_type(attr);
    if (t == BLOBMSG_TYPE_INT64 || t == BLOBMSG_TYPE_INT32 ||
        t == BLOBMSG_TYPE_INT16 || t == BLOBMSG_TYPE_INT8) {
        return blobmsg_cast_s64(attr);
    }
    return def;
}

static void emit_state_changed(const char *reason) {
    if (!g_ubus_ready) return;
    blob_buf_init(&g_bb, 0);
    blobmsg_add_u32(&g_bb, "epoch", g_state.epoch);
    blobmsg_add_string(&g_bb, "mode", g_state.mode);
    blobmsg_add_u8(&g_bb, "manual_override", (uint8_t)(g_state.manual_override ? 1 : 0));
    blobmsg_add_string(&g_bb, "switch_pos", g_state.switch_pos);
    blobmsg_add_string(&g_bb, "led_pattern", g_led_specs[g_state.led_pat].name);
    blobmsg_add_string(&g_bb, "reason", reason ? reason : "update");
    ubus_send_event(&g_ubus.ctx, "poa.state_changed", g_bb.head);
}

static void persist_state(void) {
    g_state.updated_at = (int64_t)time(NULL);
    g_state.uptime_monotonic = monotonic_sec();
    (void)write_state_json_atomic(&g_state);
}

static void probe_cancel(void) {
    uloop_timeout_cancel(&g_probe_timer);
    if (g_probe_stage != PROBE_IDLE && g_probe_ufd.fd >= 0) {
        uloop_fd_delete(&g_probe_ufd);
        close(g_probe_ufd.fd);
        g_probe_ufd.fd = -1;
    }
    g_probe_stage = PROBE_IDLE;
    g_probe_buf_len = 0;
}

static void ts_watchdog(int64_t now) {
    if (g_ts_proc_running || !ts_restart_due(&g_state, now, &g_ts_missing_streak, &g_last_ts_restart)) return;
    pid_t pid = spawn_tailscale_restart();
    if (pid > 0) {
        g_ts_proc.pid = pid;
        g_ts_proc_running = true;
        uloop_process_add(&g_ts_proc);
    }
}

static void probe_finish(int inet_ok, int captive) {
    int prev_inet = g_state.internet_ok;
    int prev_captive = g_state.captive_portal;
    int prev_ts = g_state.ts_state;
    int prev_stopped = g_state.ts_user_stopped;
    enum led_pattern prev_led = g_state.led_pat;

    probe_cancel();

    g_state.internet_ok = inet_ok;
    g_state.captive_portal = captive;
    g_state.ts_state = check_tailscale_iface();
    g_state.ts_user_stopped = is_ts_user_stopped();

    int64_t now = monotonic_sec();
    sync_led(now);
    bool dns_changed = sync_split_dns(false);

    if (prev_inet != g_state.internet_ok || prev_captive != g_state.captive_portal ||
        prev_ts != g_state.ts_state || prev_stopped != g_state.ts_user_stopped ||
        prev_led != g_state.led_pat || dns_changed) {
        persist_state();
    }

    if (!is_ot_mode_str(g_state.mode)) ts_watchdog(now);
}

static int start_tcp_connect(const char *ip, uint16_t port) {
    int fd = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) return -1;

    struct sockaddr_in sa;
    memset(&sa, 0, sizeof(sa));
    sa.sin_family = AF_INET;
    sa.sin_port = htons(port);
    if (inet_pton(AF_INET, ip, &sa.sin_addr) != 1) {
        close(fd);
        return -1;
    }

    int rc = connect(fd, (struct sockaddr *)&sa, sizeof(sa));
    if (rc < 0 && errno != EINPROGRESS) {
        close(fd);
        return -1;
    }
    return fd;
}

static void captive_finish(int captive) {
    probe_finish((g_probe_tcp_ok && !captive) ? 1 : 0, captive);
}

static bool start_captive_check(bool tcp_ok, bool again) {
    int fd = start_tcp_connect(again ? PORTAL_IP_AGAIN : PORTAL_IP, 80);
    if (fd < 0) return false;
    g_probe_tcp_ok = tcp_ok;
    g_probe_again = again;
    g_last_captive_check = monotonic_sec();
    g_probe_stage = PROBE_CAPTIVE_CONN_80;
    g_probe_buf_len = 0;
    g_probe_buf[0] = '\0';
    g_probe_ufd.fd = fd;
    uloop_fd_add(&g_probe_ufd, ULOOP_WRITE);
    uloop_timeout_set(&g_probe_timer, PROBE_TIMEOUT_MS);
    return true;
}

/* The answer is in g_probe_buf; empty if there was none */
static void captive_judge(void) {
    bool answered = g_probe_buf[0] != '\0';
    if (!g_probe_again) {
        if (!is_captive_http_response(g_probe_buf)) {
            g_probe_missed = false;
            captive_finish(0);
            return;
        }
        probe_cancel();
        if (start_captive_check(g_probe_tcp_ok, true)) return;
        answered = false; /* what is in the buffer came from the first address */
    }
    if (answered && is_home_redirect(g_probe_buf)) {
        g_probe_missed = false;
        probe_finish(1, 0);
    } else if (!answered && g_state.internet_ok && !g_probe_missed) {
        /* One lost answer on a slow network is no reason to ask for a sign-in: look again next time */
        g_probe_missed = true;
        g_last_captive_check = 0;
        probe_finish(1, 0);
    } else {
        captive_finish(1);
    }
}

static void probe_advance_after_fail(void) {
    enum probe_stage failed = g_probe_stage;
    if (g_probe_ufd.fd >= 0) {
        uloop_fd_delete(&g_probe_ufd);
        close(g_probe_ufd.fd);
        g_probe_ufd.fd = -1;
    }
    uloop_timeout_cancel(&g_probe_timer);

    if (failed == PROBE_PRIMARY_443) {
        int fd = start_tcp_connect("8.8.8.8", 53);
        if (fd >= 0) {
            g_probe_stage = PROBE_FALLBACK_53;
            g_probe_ufd.fd = fd;
            uloop_fd_add(&g_probe_ufd, ULOOP_WRITE);
            uloop_timeout_set(&g_probe_timer, PROBE_TIMEOUT_MS);
            return;
        }
        failed = PROBE_FALLBACK_53;
    }

    if (failed == PROBE_FALLBACK_53 && !is_ot_mode_str(g_state.mode) && g_state.wan_up) {
        if (start_captive_check(false, false)) return;
    }

    probe_finish(0, 0);
}

static void on_probe_fd(struct uloop_fd *u, unsigned int events) {
    (void)events;
    if (g_probe_stage == PROBE_IDLE) return;

    if (g_probe_stage == PROBE_PRIMARY_443 || g_probe_stage == PROBE_FALLBACK_53) {
        int err = 0;
        socklen_t len = sizeof(err);
        if (getsockopt(u->fd, SOL_SOCKET, SO_ERROR, &err, &len) == 0 && err == 0) {
            /* Some portals accept every TCP connection, so confirm over HTTP now and then */
            bool due = !g_state.internet_ok || g_last_captive_check == 0 ||
                       (monotonic_sec() - g_last_captive_check) >= CAPTIVE_RECHECK_SEC;
            if (due) {
                probe_cancel();
                if (start_captive_check(true, false)) return;
            }
            probe_finish(1, 0);
        } else {
            probe_advance_after_fail();
        }
        return;
    }

    if (g_probe_stage == PROBE_CAPTIVE_CONN_80) {
        int err = 0;
        socklen_t len = sizeof(err);
        if (getsockopt(u->fd, SOL_SOCKET, SO_ERROR, &err, &len) != 0 || err != 0) {
            captive_judge();
            return;
        }
        g_probe_stage = PROBE_CAPTIVE_SEND_80;
        /* fall through to send request immediately */
    }

    if (g_probe_stage == PROBE_CAPTIVE_SEND_80) {
        char req[80];
        int len = snprintf(req, sizeof(req), "GET / HTTP/1.0\r\nHost: %s\r\nConnection: close\r\n\r\n",
                           g_probe_again ? PORTAL_IP_AGAIN : PORTAL_IP);
        ssize_t n = send(u->fd, req, (size_t)len, MSG_NOSIGNAL);
        if (n <= 0) {
            captive_judge();
            return;
        }
        g_probe_stage = PROBE_CAPTIVE_RECV_80;
        g_probe_buf_len = 0;
        uloop_fd_delete(u);
        uloop_fd_add(u, ULOOP_READ);
        uloop_timeout_set(&g_probe_timer, PROBE_TIMEOUT_MS);
        return;
    }

    if (g_probe_stage == PROBE_CAPTIVE_RECV_80) {
        size_t avail = sizeof(g_probe_buf) - 1 - g_probe_buf_len;
        if (avail > 0) {
            ssize_t n = recv(u->fd, g_probe_buf + g_probe_buf_len, avail, 0);
            if (n > 0) {
                g_probe_buf_len += (size_t)n;
                g_probe_buf[g_probe_buf_len] = '\0';
                if (strstr(g_probe_buf, "\r\n\r\n") == NULL && g_probe_buf_len < sizeof(g_probe_buf) - 1) {
                    return;
                }
            } else if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
                return;
            }
        }
        g_probe_buf[g_probe_buf_len] = '\0';
        captive_judge();
    }
}

static void on_probe_timeout(struct uloop_timeout *t) {
    (void)t;
    if (g_probe_stage == PROBE_CAPTIVE_CONN_80 ||
        g_probe_stage == PROBE_CAPTIVE_SEND_80 ||
        g_probe_stage == PROBE_CAPTIVE_RECV_80) {
        captive_judge();
        return;
    }
    probe_advance_after_fail();
}

static void start_probe(void) {
    if (g_probe_stage != PROBE_IDLE) return;
    if (g_state.transition_in_progress || is_ot_mode_str(g_state.mode)) {
        probe_finish(0, 0);
        return;
    }
    g_state.wan_up = check_wan_default_route();
    if (!g_state.wan_up) {
        probe_finish(0, 0);
        return;
    }
    int fd = start_tcp_connect("1.1.1.1", 443);
    if (fd < 0) {
        g_probe_stage = PROBE_PRIMARY_443;
        probe_advance_after_fail();
        return;
    }
    g_probe_stage = PROBE_PRIMARY_443;
    g_probe_ufd.fd = fd;
    uloop_fd_add(&g_probe_ufd, ULOOP_WRITE);
    uloop_timeout_set(&g_probe_timer, PROBE_TIMEOUT_MS);
}

static void on_ts_proc_exit(struct uloop_process *p, int ret) {
    (void)p;
    (void)ret;
    g_ts_proc_running = false;
}

static void on_dns_proc_exit(struct uloop_process *p, int ret) {
    (void)p;
    (void)ret;
    g_dns_proc_running = false;
}

static void spawn_dnsmasq_init(bool need_restart) {
    if (g_dns_proc_running) return;
    const char *init_bin = cfg_path("POA_DNSMASQ_INIT", DEFAULT_DNSMASQ_INIT);
    const char *verb = need_restart ? "restart" : "reload";
    char *argv[] = { (char *)init_bin, (char *)verb, NULL };
    pid_t pid = spawn_cmd(init_bin, argv, NULL, NULL);
    if (pid > 0) {
        g_dns_proc.pid = pid;
        g_dns_proc_running = true;
        uloop_process_add(&g_dns_proc);
    }
}

static void on_detect_proc_exit(struct uloop_process *p, int ret) {
    (void)p;
    (void)ret;
    g_detect_proc_running = false;
    if (g_detect_pending && !g_state.transition_in_progress && !g_btn_proc_running) {
        dispatch_pending_detect();
    }
}

static void dispatch_pending_detect(void) {
    enum detect_req want = g_detect_pending;
    g_detect_pending = DETECT_NONE;
    /* field-mode.sh reports the end of a switch while it still holds the lock */
    if (want != DETECT_NONE) dispatch_detect(want, true);
}

/* After a switch that failed: look again, but leave the next switch to a person */
static void suggest_pending_detect(void) {
    if (g_detect_pending == DETECT_NONE) return;
    g_detect_pending = DETECT_SUGGEST;
    if (!g_btn_proc_running) dispatch_pending_detect();
}

static void dispatch_detect(enum detect_req want, bool wait) {
    if (read_smart_policy_off()) return;
    if (g_state.transition_in_progress || g_btn_proc_running || g_detect_proc_running) {
        if (want > g_detect_pending) g_detect_pending = want;
        return;
    }
    const char *flag_arg = (want == DETECT_APPLY) ? "--apply" : (want == DETECT_SUGGEST) ? "--suggest" : NULL;
    const char *bin = cfg_path("POA_SMARTMODE_BIN", DEFAULT_SMARTMODE_BIN);
    char *argv[5];
    int n = 0;
    argv[n++] = (char *)bin;
    argv[n++] = (char *)"detect";
    if (flag_arg) argv[n++] = (char *)flag_arg;
    if (wait) argv[n++] = (char *)"--wait";
    argv[n] = NULL;
    pid_t pid = spawn_cmd(bin, argv, NULL, NULL);
    if (pid > 0) {
        g_detect_proc.pid = pid;
        g_detect_proc_running = true;
        uloop_process_add(&g_detect_proc);
    }
}

static void on_btn_proc_exit(struct uloop_process *p, int ret) {
    (void)p;
    (void)ret;
    g_btn_proc_running = false;
    if (g_btn_pending && g_btn_desired != BTN_DESIRED_NONE && g_btn_desired != g_btn_last_dispatched) {
        g_btn_pending = false;
        dispatch_btn_if_ready();
        return;
    }
    g_btn_pending = false;
    if (g_detect_pending && !g_state.transition_in_progress) {
        dispatch_pending_detect();
    }
}

static void dispatch_btn_if_ready(void) {
    if (g_btn_desired == BTN_DESIRED_NONE) return;
    if (g_btn_proc_running) {
        g_btn_pending = true;
        return;
    }
    const char *bin = cfg_path("POA_FIELDMODE_BIN", DEFAULT_FIELDMODE_BIN);
    const char *action = (g_btn_desired == BTN_DESIRED_KRONES) ? "switch_krones" : "switch_travel";
    const char *ovr_env = (g_btn_desired == BTN_DESIRED_KRONES) ? "POA_MANUAL_OVERRIDE=1" : "POA_MANUAL_OVERRIDE=0";
    char *argv[] = { (char *)bin, (char *)action, NULL };
    pid_t pid = spawn_cmd(bin, argv, "POA_SOURCE=button", ovr_env);
    if (pid > 0) {
        g_btn_last_dispatched = g_btn_desired;
        g_btn_proc.pid = pid;
        g_btn_proc_running = true;
        uloop_process_add(&g_btn_proc);
    }
}

static void on_unplug_proc_exit(struct uloop_process *p, int ret) {
    (void)p;
    (void)ret;
    g_unplug_proc_running = false;
}

static void dispatch_l2_unplug(int64_t now) {
    if (!l2_unplug_expired(g_state.mode, g_state.eth1_carrier, now, &g_l2_nolink_since)) return;
    if (g_unplug_proc_running || g_state.transition_in_progress) return;
    const char *bin = cfg_path("POA_FIELDMODE_BIN", DEFAULT_FIELDMODE_BIN);
    char *argv[] = { (char *)bin, (char *)"switch_travel", NULL };
    pid_t pid = spawn_cmd(bin, argv, "POA_SOURCE=unplug", "POA_MANUAL_OVERRIDE=0");
    if (pid > 0) {
        fprintf(stderr, "ar300m-guard: L2 bridge without a cable for %ds, returning to Travel\n", L2_UNPLUG_SEC);
        g_unplug_proc.pid = pid;
        g_unplug_proc_running = true;
        uloop_process_add(&g_unplug_proc);
    }
}

static void on_btn_debounce(struct uloop_timeout *t) {
    (void)t;
    dispatch_btn_if_ready();
}

static void on_err_timer(struct uloop_timeout *t) {
    (void)t;
    sync_led(monotonic_sec());
    persist_state();
}

static void on_net_event(struct ubus_context *ctx, struct ubus_event_handler *ev,
                         const char *type, struct blob_attr *msg) {
    (void)ctx;
    (void)ev;
    (void)type;
    (void)msg;
    if (!g_state.transition_in_progress) {
        uloop_timeout_set(&g_tick_timer, 500);
    }
}

static void run_watchdog_and_led(void) {
    int64_t now = monotonic_sec();

    /* Safety watchdog: clear stuck transition_in_progress only if Tier-1 lock is NOT held */
    if (g_state.transition_in_progress && (now - g_state.transition_started_mono) >= TRANSITION_TIMEOUT_SEC) {
        const char *ctrl_lock = cfg_path("POA_CONTROL_LOCK", DEFAULT_CONTROL_LOCK);
        int cfd = open(ctrl_lock, O_CREAT | O_RDWR | O_CLOEXEC, 0644);
        if (cfd >= 0) {
            if (flock(cfd, LOCK_EX | LOCK_NB) == 0) {
                flock(cfd, LOCK_UN);
                g_state.transition_in_progress = 0;
                g_state.transition_target[0] = '\0';
                copy_str(g_state.last_error, sizeof(g_state.last_error), "Cleared stale transition lock timeout");
                read_fieldmode_cfg(g_state.mode, sizeof(g_state.mode),
                                   g_state.last_krones_mode, sizeof(g_state.last_krones_mode));
                g_state.epoch++;
                sync_led(now);
                persist_state();
                emit_state_changed("watchdog_recover");
                suggest_pending_detect();
            }
            close(cfd);
        }
    }

    int prev_carrier = g_state.eth1_carrier;
    int prev_wan = g_state.wan_up;
    int prev_ts = g_state.ts_state;
    int prev_stopped = g_state.ts_user_stopped;
    enum led_pattern prev_led = g_state.led_pat;

    g_state.eth1_carrier = read_eth1_carrier();
    g_state.wan_up = check_wan_default_route();
    g_state.ts_state = check_tailscale_iface();
    g_state.ts_user_stopped = is_ts_user_stopped();
    g_state.mem_avail_kb = get_mem_available_kb();

    if (g_state.mem_avail_kb > 0 && g_state.mem_avail_kb < LOW_MEM_KB &&
        (g_last_mem_warn == 0 || (now - g_last_mem_warn) >= 300)) {
        g_last_mem_warn = now;
        fprintf(stderr, "ar300m-guard: low MemAvailable=%ld kB (skipping drop_caches to avoid SquashFS thrashing)\n",
                g_state.mem_avail_kb);
        fflush(stderr);
    }

    sync_led(now);
    bool dns_changed = sync_split_dns(false);
    dispatch_l2_unplug(now);

    if (prev_carrier != g_state.eth1_carrier || prev_wan != g_state.wan_up ||
        prev_ts != g_state.ts_state || prev_stopped != g_state.ts_user_stopped ||
        prev_led != g_state.led_pat || dns_changed) {
        persist_state();
    }

    /* Travel: after the internet probe, in probe_finish() */
    if (is_ot_mode_str(g_state.mode)) ts_watchdog(now);
    else if (!g_state.transition_in_progress) start_probe();
}

static void on_tick_timer(struct uloop_timeout *t) {
    run_watchdog_and_led();
    uloop_timeout_set(t, CHECK_INTERVAL_SEC * 1000);
}

/* ---- ubus object `poa.guard` methods ---- */

static int handle_status(struct ubus_context *ctx, struct ubus_object *obj,
                         struct ubus_request_data *req, const char *method,
                         struct blob_attr *msg) {
    (void)obj;
    (void)method;
    (void)msg;

    g_state.uptime_monotonic = monotonic_sec();
    const struct led_pattern_spec *sp = &g_led_specs[g_state.led_pat];

    blob_buf_init(&g_bb, 0);
    blobmsg_add_u32(&g_bb, "schema_version", 1);
    blobmsg_add_u32(&g_bb, "epoch", g_state.epoch);
    blobmsg_add_u64(&g_bb, "updated_at", (uint64_t)(g_state.updated_at > 0 ? g_state.updated_at : 0));
    blobmsg_add_u64(&g_bb, "uptime_monotonic", (uint64_t)(g_state.uptime_monotonic > 0 ? g_state.uptime_monotonic : 0));
    blobmsg_add_string(&g_bb, "mode", g_state.mode);
    blobmsg_add_string(&g_bb, "last_krones_mode", g_state.last_krones_mode);
    blobmsg_add_string(&g_bb, "source", g_state.source);
    blobmsg_add_u8(&g_bb, "manual_override", (uint8_t)(g_state.manual_override ? 1 : 0));
    blobmsg_add_string(&g_bb, "switch_pos", g_state.switch_pos);
    blobmsg_add_u8(&g_bb, "transition_in_progress", (uint8_t)(g_state.transition_in_progress ? 1 : 0));
    blobmsg_add_string(&g_bb, "transition_target", g_state.transition_target);
    blobmsg_add_string(&g_bb, "last_error", g_state.last_error);
    blobmsg_add_u32(&g_bb, "eth1_carrier", (uint32_t)g_state.eth1_carrier);
    blobmsg_add_u8(&g_bb, "wan_up", (uint8_t)(g_state.wan_up ? 1 : 0));
    blobmsg_add_u8(&g_bb, "internet_ok", (uint8_t)(g_state.internet_ok ? 1 : 0));
    blobmsg_add_u8(&g_bb, "captive_portal", (uint8_t)(g_state.captive_portal ? 1 : 0));
    blobmsg_add_u32(&g_bb, "ts_state", (uint32_t)g_state.ts_state);
    blobmsg_add_u8(&g_bb, "ts_user_stopped", (uint8_t)(g_state.ts_user_stopped ? 1 : 0));
    blobmsg_add_u8(&g_bb, "split_dns_enabled", (uint8_t)(g_state.split_dns_enabled ? 1 : 0));
    blobmsg_add_u8(&g_bb, "split_dns_active", (uint8_t)(g_state.split_dns_active ? 1 : 0));
    blobmsg_add_u32(&g_bb, "split_dns_rules", (uint32_t)g_state.split_dns_rules);
    blobmsg_add_string(&g_bb, "split_dns_reason", g_state.split_dns_reason);
    blobmsg_add_u64(&g_bb, "mem_avail_kb", (uint64_t)(g_state.mem_avail_kb > 0 ? g_state.mem_avail_kb : 0));
    blobmsg_add_string(&g_bb, "led_pattern", sp->name);
    blobmsg_add_string(&g_bb, "led_trigger", sp->trigger);
    blobmsg_add_u32(&g_bb, "led_brightness", (uint32_t)sp->brightness);
    blobmsg_add_u32(&g_bb, "led_delay_on", (uint32_t)sp->delay_on);
    blobmsg_add_u32(&g_bb, "led_delay_off", (uint32_t)sp->delay_off);

    void *sm_tbl = blobmsg_open_table(&g_bb, "smart");
    const struct smart_state *sm = &g_state.smart;
    blobmsg_add_u64(&g_bb, "timestamp", (uint64_t)(sm->timestamp > 0 ? sm->timestamp : 0));
    blobmsg_add_u32(&g_bb, "eth1_carrier", (uint32_t)sm->eth1_carrier);
    blobmsg_add_string(&g_bb, "current_mode", sm->current_mode);
    blobmsg_add_string(&g_bb, "detected_type", sm->detected_type);
    blobmsg_add_string(&g_bb, "recommended_mode", sm->recommended_mode);
    blobmsg_add_string(&g_bb, "matched_profile", sm->matched_profile);
    blobmsg_add_string(&g_bb, "confidence", sm->confidence);
    blobmsg_add_string(&g_bb, "evidence", sm->evidence);
    blobmsg_add_string(&g_bb, "action_taken", sm->action_taken);
    blobmsg_add_string(&g_bb, "suggested_ip", sm->suggested_ip);
    blobmsg_add_string(&g_bb, "suggested_mask", sm->suggested_mask);
    blobmsg_add_string(&g_bb, "suggested_gw", sm->suggested_gw);
    blobmsg_add_string(&g_bb, "suggested_routes", sm->suggested_routes);
    void *hist_arr = blobmsg_open_array(&g_bb, "history");
    for (int i = 0; i < sm->history_count; i++) {
        void *entry = blobmsg_open_table(&g_bb, NULL);
        blobmsg_add_u64(&g_bb, "ts", (uint64_t)(sm->history[i].ts > 0 ? sm->history[i].ts : 0));
        blobmsg_add_string(&g_bb, "type", sm->history[i].type);
        blobmsg_add_string(&g_bb, "recommended", sm->history[i].recommended);
        blobmsg_add_string(&g_bb, "action", sm->history[i].action);
        blobmsg_add_string(&g_bb, "evidence", sm->history[i].evidence);
        blobmsg_close_table(&g_bb, entry);
    }
    blobmsg_close_array(&g_bb, hist_arr);
    blobmsg_close_table(&g_bb, sm_tbl);

    ubus_send_reply(ctx, req, g_bb.head);
    return UBUS_STATUS_OK;
}

enum {
    NT_PHASE,
    NT_MODE,
    NT_SOURCE,
    NT_MANUAL_OVR,
    NT_LAST_KRONES,
    NT_ERROR,
    __NT_MAX
};

static const struct blobmsg_policy g_notify_policy[__NT_MAX] = {
    [NT_PHASE]       = { .name = "phase",            .type = BLOBMSG_TYPE_STRING },
    [NT_MODE]        = { .name = "mode",             .type = BLOBMSG_TYPE_STRING },
    [NT_SOURCE]      = { .name = "source",           .type = BLOBMSG_TYPE_STRING },
    [NT_MANUAL_OVR]  = { .name = "manual_override",  .type = BLOBMSG_TYPE_UNSPEC },
    [NT_LAST_KRONES] = { .name = "last_krones_mode", .type = BLOBMSG_TYPE_STRING },
    [NT_ERROR]       = { .name = "error",            .type = BLOBMSG_TYPE_STRING },
};

static int handle_notify_transition(struct ubus_context *ctx, struct ubus_object *obj,
                                    struct ubus_request_data *req, const char *method,
                                    struct blob_attr *msg) {
    (void)obj;
    (void)method;
    struct blob_attr *tb[__NT_MAX];
    blobmsg_parse(g_notify_policy, __NT_MAX, tb, blob_data(msg), blob_len(msg));

    const char *phase = tb[NT_PHASE] ? blobmsg_get_string(tb[NT_PHASE]) : "";
    const char *mode = tb[NT_MODE] ? blobmsg_get_string(tb[NT_MODE]) : "";
    const char *source = tb[NT_SOURCE] ? blobmsg_get_string(tb[NT_SOURCE]) : "";
    const char *lastk = tb[NT_LAST_KRONES] ? blobmsg_get_string(tb[NT_LAST_KRONES]) : "";
    const char *err = tb[NT_ERROR] ? blobmsg_get_string(tb[NT_ERROR]) : "";
    int64_t ovr = blob_get_i64_def(tb[NT_MANUAL_OVR], -1);
    int64_t now = monotonic_sec();

    if (strcmp(phase, "begin") == 0) {
        probe_cancel();
        g_state.transition_in_progress = 1;
        g_state.transition_started_mono = now;
        copy_str(g_state.transition_target, sizeof(g_state.transition_target), mode);
        sync_led(now);
        (void)sync_split_dns(false);
        persist_state();
    } else if (strcmp(phase, "commit") == 0) {
        g_state.transition_in_progress = 0;
        g_state.transition_target[0] = '\0';
        g_state.error_until_mono = 0;
        g_state.last_error[0] = '\0';
        if (is_valid_mode(mode)) {
            copy_str(g_state.mode, sizeof(g_state.mode), mode);
            copy_str(g_state.smart.current_mode, sizeof(g_state.smart.current_mode), mode);
        }
        if (is_ot_mode_str(lastk) && strcmp(lastk, "krones_l2") != 0) copy_str(g_state.last_krones_mode, sizeof(g_state.last_krones_mode), lastk);
        if (source[0] != '\0') copy_str(g_state.source, sizeof(g_state.source), source);
        if (ovr == 0 || ovr == 1) g_state.manual_override = (int)ovr;
        if (is_ot_mode_str(g_state.mode)) {
            probe_cancel();
            g_state.internet_ok = 0;
            g_state.captive_portal = 0;
        }
        g_state.epoch++;
        sync_led(now);
        (void)sync_split_dns(false);
        persist_state();
        emit_state_changed("transition_commit");
        if (!is_ot_mode_str(g_state.mode)) start_probe();
        if (g_detect_pending && !g_btn_proc_running) {
            dispatch_pending_detect();
        }
    } else if (strcmp(phase, "ot_error") == 0) {
        /* From the otstatic protocol handler: the mode is unchanged, the IP was not claimed */
        copy_str(g_state.last_error, sizeof(g_state.last_error), err);
        g_state.error_until_mono = now + CONFLICT_HOLD_SEC;
        uloop_timeout_set(&g_err_timer, (CONFLICT_HOLD_SEC + 1) * 1000);
        g_state.epoch++;
        sync_led(now);
        persist_state();
        emit_state_changed("ot_error");
    } else if (strcmp(phase, "ot_ok") == 0) {
        if (g_state.last_error[0] != '\0') {
            g_state.last_error[0] = '\0';
            g_state.error_until_mono = 0;
            g_state.epoch++;
            sync_led(now);
            persist_state();
            emit_state_changed("ot_ok");
        }
    } else if (strcmp(phase, "abort") == 0) {
        g_state.transition_in_progress = 0;
        g_state.transition_target[0] = '\0';
        if (is_valid_mode(mode)) {
            copy_str(g_state.mode, sizeof(g_state.mode), mode);
        } else {
            read_fieldmode_cfg(g_state.mode, sizeof(g_state.mode),
                               g_state.last_krones_mode, sizeof(g_state.last_krones_mode));
        }
        if (err[0] != '\0') {
            copy_str(g_state.last_error, sizeof(g_state.last_error), err);
            g_state.error_until_mono = now + CONFLICT_HOLD_SEC;
            uloop_timeout_set(&g_err_timer, (CONFLICT_HOLD_SEC + 1) * 1000);
        }
        g_state.epoch++;
        sync_led(now);
        (void)sync_split_dns(false);
        persist_state();
        emit_state_changed("transition_abort");
        suggest_pending_detect();
    } else {
        blob_buf_init(&g_bb, 0);
        blobmsg_add_u32(&g_bb, "rc", 1);
        blobmsg_add_string(&g_bb, "error", "Invalid phase");
        ubus_send_reply(ctx, req, g_bb.head);
        return UBUS_STATUS_OK;
    }

    blob_buf_init(&g_bb, 0);
    blobmsg_add_u32(&g_bb, "rc", 0);
    blobmsg_add_u32(&g_bb, "epoch", g_state.epoch);
    blobmsg_add_string(&g_bb, "led_pattern", g_led_specs[g_state.led_pat].name);
    ubus_send_reply(ctx, req, g_bb.head);
    return UBUS_STATUS_OK;
}

enum {
    BTN_NAME,
    BTN_ACTION,
    __BTN_MAX
};

static const struct blobmsg_policy g_button_policy[__BTN_MAX] = {
    [BTN_NAME]   = { .name = "button", .type = BLOBMSG_TYPE_STRING },
    [BTN_ACTION] = { .name = "action", .type = BLOBMSG_TYPE_STRING },
};

static int handle_button_event(struct ubus_context *ctx, struct ubus_object *obj,
                               struct ubus_request_data *req, const char *method,
                               struct blob_attr *msg) {
    (void)obj;
    (void)method;
    struct blob_attr *tb[__BTN_MAX];
    blobmsg_parse(g_button_policy, __BTN_MAX, tb, blob_data(msg), blob_len(msg));

    const char *button = tb[BTN_NAME] ? blobmsg_get_string(tb[BTN_NAME]) : "";
    const char *action = tb[BTN_ACTION] ? blobmsg_get_string(tb[BTN_ACTION]) : "";

    if (strcmp(action, "pressed") != 0 ||
        (strcmp(button, "BTN_0") != 0 && strcmp(button, "BTN_1") != 0)) {
        blob_buf_init(&g_bb, 0);
        blobmsg_add_u32(&g_bb, "rc", 0);
        blobmsg_add_u8(&g_bb, "accepted", 0);
        ubus_send_reply(ctx, req, g_bb.head);
        return UBUS_STATUS_OK;
    }

    btn_apply_press(&g_state, &g_btn_desired, button);
    uloop_timeout_set(&g_btn_debounce_timer, BTN_DEBOUNCE_MS);
    persist_state();
    emit_state_changed("button_event");

    blob_buf_init(&g_bb, 0);
    blobmsg_add_u32(&g_bb, "rc", 0);
    blobmsg_add_u8(&g_bb, "accepted", 1);
    blobmsg_add_string(&g_bb, "switch_pos", g_state.switch_pos);
    blobmsg_add_u8(&g_bb, "manual_override", (uint8_t)(g_state.manual_override ? 1 : 0));
    blobmsg_add_u8(&g_bb, "queued", 1);
    ubus_send_reply(ctx, req, g_bb.head);
    return UBUS_STATUS_OK;
}

enum {
    RS_TS,
    RS_CARRIER,
    RS_CURMODE,
    RS_TYPE,
    RS_REC,
    RS_PROF,
    RS_CONF,
    RS_EVID,
    RS_ACT,
    RS_IP,
    RS_MASK,
    RS_GW,
    RS_ROUTES,
    __RS_MAX
};

static const struct blobmsg_policy g_report_smart_policy[__RS_MAX] = {
    [RS_TS]      = { .name = "timestamp",        .type = BLOBMSG_TYPE_UNSPEC },
    [RS_CARRIER] = { .name = "eth1_carrier",     .type = BLOBMSG_TYPE_UNSPEC },
    [RS_CURMODE] = { .name = "current_mode",     .type = BLOBMSG_TYPE_STRING },
    [RS_TYPE]    = { .name = "detected_type",    .type = BLOBMSG_TYPE_STRING },
    [RS_REC]     = { .name = "recommended_mode", .type = BLOBMSG_TYPE_STRING },
    [RS_PROF]    = { .name = "matched_profile",  .type = BLOBMSG_TYPE_STRING },
    [RS_CONF]    = { .name = "confidence",       .type = BLOBMSG_TYPE_STRING },
    [RS_EVID]    = { .name = "evidence",         .type = BLOBMSG_TYPE_STRING },
    [RS_ACT]     = { .name = "action_taken",     .type = BLOBMSG_TYPE_STRING },
    [RS_IP]      = { .name = "suggested_ip",     .type = BLOBMSG_TYPE_STRING },
    [RS_MASK]    = { .name = "suggested_mask",   .type = BLOBMSG_TYPE_STRING },
    [RS_GW]      = { .name = "suggested_gw",     .type = BLOBMSG_TYPE_STRING },
    [RS_ROUTES]  = { .name = "suggested_routes", .type = BLOBMSG_TYPE_STRING },
};

static int handle_report_smart(struct ubus_context *ctx, struct ubus_object *obj,
                               struct ubus_request_data *req, const char *method,
                               struct blob_attr *msg) {
    (void)obj;
    (void)method;
    struct blob_attr *tb[__RS_MAX];
    blobmsg_parse(g_report_smart_policy, __RS_MAX, tb, blob_data(msg), blob_len(msg));

    struct smart_state *sm = &g_state.smart;
    int64_t ts = blob_get_i64_def(tb[RS_TS], (int64_t)time(NULL));
    sm->timestamp = ts;
    sm->eth1_carrier = (int)blob_get_i64_def(tb[RS_CARRIER], g_state.eth1_carrier);
    g_state.eth1_carrier = sm->eth1_carrier;

    copy_str(sm->current_mode, sizeof(sm->current_mode), tb[RS_CURMODE] ? blobmsg_get_string(tb[RS_CURMODE]) : g_state.mode);
    copy_str(sm->detected_type, sizeof(sm->detected_type), tb[RS_TYPE] ? blobmsg_get_string(tb[RS_TYPE]) : "");
    copy_str(sm->recommended_mode, sizeof(sm->recommended_mode), tb[RS_REC] ? blobmsg_get_string(tb[RS_REC]) : "");
    copy_str(sm->matched_profile, sizeof(sm->matched_profile), tb[RS_PROF] ? blobmsg_get_string(tb[RS_PROF]) : "");
    copy_str(sm->confidence, sizeof(sm->confidence), tb[RS_CONF] ? blobmsg_get_string(tb[RS_CONF]) : "none");
    copy_str(sm->evidence, sizeof(sm->evidence), tb[RS_EVID] ? blobmsg_get_string(tb[RS_EVID]) : "");
    copy_str(sm->action_taken, sizeof(sm->action_taken), tb[RS_ACT] ? blobmsg_get_string(tb[RS_ACT]) : "");
    copy_str(sm->suggested_ip, sizeof(sm->suggested_ip), tb[RS_IP] ? blobmsg_get_string(tb[RS_IP]) : "");
    copy_str(sm->suggested_mask, sizeof(sm->suggested_mask), tb[RS_MASK] ? blobmsg_get_string(tb[RS_MASK]) : "");
    copy_str(sm->suggested_gw, sizeof(sm->suggested_gw), tb[RS_GW] ? blobmsg_get_string(tb[RS_GW]) : "");
    copy_str(sm->suggested_routes, sizeof(sm->suggested_routes), tb[RS_ROUTES] ? blobmsg_get_string(tb[RS_ROUTES]) : "");

    smart_record_history(sm, ts, sm->detected_type, sm->recommended_mode, sm->action_taken, sm->evidence);
    persist_state();

    blob_buf_init(&g_bb, 0);
    blobmsg_add_u32(&g_bb, "rc", 0);
    ubus_send_reply(ctx, req, g_bb.head);
    return UBUS_STATUS_OK;
}

enum {
    RD_MODE,
    RD_REASON,
    RD_CARRIER,
    __RD_MAX
};

static const struct blobmsg_policy g_detect_policy[__RD_MAX] = {
    [RD_MODE]    = { .name = "mode",    .type = BLOBMSG_TYPE_STRING },
    [RD_REASON]  = { .name = "reason",  .type = BLOBMSG_TYPE_STRING },
    [RD_CARRIER] = { .name = "carrier", .type = BLOBMSG_TYPE_UNSPEC },
};

static int handle_request_detect(struct ubus_context *ctx, struct ubus_object *obj,
                                 struct ubus_request_data *req, const char *method,
                                 struct blob_attr *msg) {
    (void)obj;
    (void)method;
    struct blob_attr *tb[__RD_MAX];
    blobmsg_parse(g_detect_policy, __RD_MAX, tb, blob_data(msg), blob_len(msg));

    if (tb[RD_CARRIER]) {
        g_state.eth1_carrier = (int)blob_get_i64_def(tb[RD_CARRIER], g_state.eth1_carrier) ? 1 : 0;
    }
    const char *mode = tb[RD_MODE] ? blobmsg_get_string(tb[RD_MODE]) : "policy";
    enum detect_req want = DETECT_POLICY;
    if (strcmp(mode, "apply") == 0) want = DETECT_APPLY;
    else if (strcmp(mode, "suggest") == 0) want = DETECT_SUGGEST;

    if (read_smart_policy_off() && want == DETECT_POLICY) {
        blob_buf_init(&g_bb, 0);
        blobmsg_add_u32(&g_bb, "rc", 0);
        blobmsg_add_u8(&g_bb, "queued", 0);
        blobmsg_add_string(&g_bb, "skipped", "policy_off");
        ubus_send_reply(ctx, req, g_bb.head);
        return UBUS_STATUS_OK;
    }

    bool busy = (g_state.transition_in_progress || g_btn_proc_running || g_detect_proc_running);
    dispatch_detect(want, false);

    blob_buf_init(&g_bb, 0);
    blobmsg_add_u32(&g_bb, "rc", 0);
    blobmsg_add_u8(&g_bb, "queued", (uint8_t)(busy ? 1 : 0));
    blobmsg_add_u8(&g_bb, "started", (uint8_t)(!busy ? 1 : 0));
    ubus_send_reply(ctx, req, g_bb.head);
    return UBUS_STATUS_OK;
}

static int handle_probe_now(struct ubus_context *ctx, struct ubus_object *obj,
                            struct ubus_request_data *req, const char *method,
                            struct blob_attr *msg) {
    (void)obj;
    (void)method;
    (void)msg;
    bool triggered = false;
    if (!g_state.transition_in_progress && !is_ot_mode_str(g_state.mode)) {
        start_probe();
        triggered = true;
    }
    blob_buf_init(&g_bb, 0);
    blobmsg_add_u32(&g_bb, "rc", 0);
    blobmsg_add_u8(&g_bb, "triggered", (uint8_t)(triggered ? 1 : 0));
    ubus_send_reply(ctx, req, g_bb.head);
    return UBUS_STATUS_OK;
}

enum {
    SO_OVR,
    __SO_MAX
};

static const struct blobmsg_policy g_override_policy[__SO_MAX] = {
    [SO_OVR] = { .name = "manual_override", .type = BLOBMSG_TYPE_BOOL },
};

static int handle_set_override(struct ubus_context *ctx, struct ubus_object *obj,
                               struct ubus_request_data *req, const char *method,
                               struct blob_attr *msg) {
    (void)obj;
    (void)method;
    struct blob_attr *tb[__SO_MAX];
    blobmsg_parse(g_override_policy, __SO_MAX, tb, blob_data(msg), blob_len(msg));

    if (!tb[SO_OVR]) {
        blob_buf_init(&g_bb, 0);
        blobmsg_add_u32(&g_bb, "rc", 1);
        blobmsg_add_string(&g_bb, "error", "manual_override boolean required");
        ubus_send_reply(ctx, req, g_bb.head);
        return UBUS_STATUS_OK;
    }
    g_state.manual_override = blobmsg_get_bool(tb[SO_OVR]) ? 1 : 0;
    char *save_argv[] = { (char *)"sh", (char *)"-c",
        g_state.manual_override
            ? (char *)"uci -q set fieldmode.global.manual_override=1 && uci commit fieldmode"
            : (char *)"uci -q set fieldmode.global.manual_override=0 && uci commit fieldmode", NULL };
    (void)spawn_cmd("/bin/sh", save_argv, NULL, NULL);
    g_state.epoch++;
    persist_state();
    emit_state_changed("set_override");

    blob_buf_init(&g_bb, 0);
    blobmsg_add_u32(&g_bb, "rc", 0);
    blobmsg_add_u8(&g_bb, "manual_override", (uint8_t)(g_state.manual_override ? 1 : 0));
    blobmsg_add_u32(&g_bb, "epoch", g_state.epoch);
    ubus_send_reply(ctx, req, g_bb.head);
    return UBUS_STATUS_OK;
}

static int handle_sync_dns(struct ubus_context *ctx, struct ubus_object *obj,
                           struct ubus_request_data *req, const char *method,
                           struct blob_attr *msg) {
    (void)obj;
    (void)method;
    (void)msg;
    g_state.ts_state = check_tailscale_iface();
    g_state.ts_user_stopped = is_ts_user_stopped();
    (void)sync_split_dns(false);
    persist_state();

    blob_buf_init(&g_bb, 0);
    blobmsg_add_u32(&g_bb, "rc", 0);
    blobmsg_add_u8(&g_bb, "split_dns_enabled", (uint8_t)(g_state.split_dns_enabled ? 1 : 0));
    blobmsg_add_u8(&g_bb, "split_dns_active", (uint8_t)(g_state.split_dns_active ? 1 : 0));
    blobmsg_add_u32(&g_bb, "split_dns_rules", (uint32_t)g_state.split_dns_rules);
    blobmsg_add_string(&g_bb, "split_dns_reason", g_state.split_dns_reason);
    ubus_send_reply(ctx, req, g_bb.head);
    return UBUS_STATUS_OK;
}

static const struct ubus_method g_guard_methods[] = {
    UBUS_METHOD_NOARG("status",            handle_status),
    UBUS_METHOD("notify_transition",       handle_notify_transition, g_notify_policy),
    UBUS_METHOD("button_event",            handle_button_event,      g_button_policy),
    UBUS_METHOD("report_smart",            handle_report_smart,      g_report_smart_policy),
    UBUS_METHOD("request_detect",          handle_request_detect,    g_detect_policy),
    UBUS_METHOD_NOARG("probe_now",         handle_probe_now),
    UBUS_METHOD("set_override",            handle_set_override,      g_override_policy),
    UBUS_METHOD_NOARG("sync_dns",          handle_sync_dns),
};

static struct ubus_object_type g_guard_obj_type =
    UBUS_OBJECT_TYPE("poa.guard", g_guard_methods);

static struct ubus_object g_guard_obj = {
    .name = "poa.guard",
    .type = &g_guard_obj_type,
    .methods = g_guard_methods,
    .n_methods = ARRAY_SIZE(g_guard_methods),
};

static void on_ubus_connect(struct ubus_context *ctx) {
    int rc = ubus_add_object(ctx, &g_guard_obj);
    if (rc != 0) {
        fprintf(stderr, "ar300m-guard: ubus_add_object(poa.guard) failed: %s\n", ubus_strerror(rc));
        return;
    }
    g_net_ev.cb = on_net_event;
    (void)ubus_register_event_handler(ctx, &g_net_ev, "network.interface");
    g_ubus_ready = true;
    if (!g_state.transition_in_progress) {
        read_fieldmode_cfg(g_state.mode, sizeof(g_state.mode),
                           g_state.last_krones_mode, sizeof(g_state.last_krones_mode));
        copy_str(g_state.smart.current_mode, sizeof(g_state.smart.current_mode), g_state.mode);
        sync_led(monotonic_sec());
        (void)sync_split_dns(false);
        persist_state();
    }
}

static void handle_sig(int sig) {
    (void)sig;
    g_running = 0;
    uloop_end();
}

static int run_daemon(void) {
    signal(SIGTERM, handle_sig);
    signal(SIGINT, handle_sig);
    signal(SIGPIPE, SIG_IGN);

    init_state();
    sync_led(g_state.uptime_monotonic);
    (void)sync_split_dns(false);
    persist_state();

    uloop_init();

    g_probe_ufd.fd = -1;
    g_probe_ufd.cb = on_probe_fd;
    g_probe_timer.cb = on_probe_timeout;
    g_tick_timer.cb = on_tick_timer;
    g_btn_debounce_timer.cb = on_btn_debounce;
    g_err_timer.cb = on_err_timer;
    g_btn_proc.cb = on_btn_proc_exit;
    g_unplug_proc.cb = on_unplug_proc_exit;
    g_detect_proc.cb = on_detect_proc_exit;
    g_ts_proc.cb = on_ts_proc_exit;
    g_dns_proc.cb = on_dns_proc_exit;

    g_ubus.path = NULL;
    g_ubus.cb = on_ubus_connect;
    ubus_auto_connect(&g_ubus);

    uloop_timeout_set(&g_tick_timer, 500);
    uloop_run();

    probe_cancel();
    uloop_timeout_cancel(&g_tick_timer);
    uloop_timeout_cancel(&g_btn_debounce_timer);
    uloop_timeout_cancel(&g_err_timer);
    if (g_ubus_ready) {
        (void)ubus_unregister_event_handler(&g_ubus.ctx, &g_net_ev);
        (void)ubus_remove_object(&g_ubus.ctx, &g_guard_obj);
        g_ubus_ready = false;
    }
    ubus_auto_shutdown(&g_ubus);
    blob_buf_free(&g_bb);
    uloop_done();

    g_state.led_pat = LED_PAT_OFF;
    apply_led_pattern(LED_PAT_OFF);
    (void)sync_split_dns(true);
    persist_state();
    return 0;
}

#else /* !AR300M_USE_UBUS */

static void spawn_dnsmasq_init(bool need_restart) {
    const char *init_bin = cfg_path("POA_DNSMASQ_INIT", DEFAULT_DNSMASQ_INIT);
    const char *verb = need_restart ? "restart" : "reload";
    char *argv[] = { (char *)init_bin, (char *)verb, NULL };
    pid_t pid = spawn_cmd(init_bin, argv, NULL, NULL);
    if (pid > 0) {
        int st = 0;
        while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {}
    }
}

static int probe_tcp_blocking(const char *ip, uint16_t port, int timeout_ms) {
    int fd = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) return 0;

    struct sockaddr_in sa;
    memset(&sa, 0, sizeof(sa));
    sa.sin_family = AF_INET;
    sa.sin_port = htons(port);
    if (inet_pton(AF_INET, ip, &sa.sin_addr) != 1) {
        close(fd);
        return 0;
    }

    int rc = connect(fd, (struct sockaddr *)&sa, sizeof(sa));
    if (rc == 0) {
        close(fd);
        return 1;
    }
    if (errno != EINPROGRESS) {
        close(fd);
        return 0;
    }

    struct pollfd pfd = { .fd = fd, .events = POLLOUT };
    rc = poll(&pfd, 1, timeout_ms);
    int ok = 0;
    if (rc > 0 && (pfd.revents & POLLOUT)) {
        int err = 0;
        socklen_t len = sizeof(err);
        if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &len) == 0 && err == 0) ok = 1;
    }
    close(fd);
    return ok;
}

/* Fills buf with the start of the answer; empty if there was none */
static void http_get_blocking(const char *ip, char *buf, size_t size, int timeout_ms) {
    buf[0] = '\0';
    int fd = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) return;

    struct sockaddr_in sa;
    memset(&sa, 0, sizeof(sa));
    sa.sin_family = AF_INET;
    sa.sin_port = htons(80);
    if (inet_pton(AF_INET, ip, &sa.sin_addr) != 1) {
        close(fd);
        return;
    }
    int rc = connect(fd, (struct sockaddr *)&sa, sizeof(sa));
    if (rc < 0 && errno != EINPROGRESS) {
        close(fd);
        return;
    }
    struct pollfd pfd = { .fd = fd, .events = POLLOUT };
    if (poll(&pfd, 1, timeout_ms) <= 0) {
        close(fd);
        return;
    }
    int err = 0;
    socklen_t len = sizeof(err);
    if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &len) != 0 || err != 0) {
        close(fd);
        return;
    }
    char req[80];
    int rlen = snprintf(req, sizeof(req), "GET / HTTP/1.0\r\nHost: %s\r\nConnection: close\r\n\r\n", ip);
    if (send(fd, req, (size_t)rlen, MSG_NOSIGNAL) <= 0) {
        close(fd);
        return;
    }
    size_t got = 0;
    pfd.events = POLLIN;
    while (got < size - 1 && poll(&pfd, 1, timeout_ms) > 0) {
        ssize_t n = recv(fd, buf + got, size - 1 - got, 0);
        if (n <= 0) break;
        got += (size_t)n;
        buf[got] = '\0';
        if (strstr(buf, "\r\n\r\n") != NULL) break;
    }
    close(fd);
}

static int probe_captive_blocking(int timeout_ms) {
    char buf[1024];
    http_get_blocking(PORTAL_IP, buf, sizeof(buf), timeout_ms);
    if (!is_captive_http_response(buf)) return 0;
    http_get_blocking(PORTAL_IP_AGAIN, buf, sizeof(buf), timeout_ms);
    return is_home_redirect(buf) ? 0 : 1;
}

static void handle_sig(int sig) {
    (void)sig;
    g_running = 0;
}

static int run_daemon(void) {
    signal(SIGTERM, handle_sig);
    signal(SIGINT, handle_sig);
    signal(SIGPIPE, SIG_IGN);

    init_state();
    (void)sync_split_dns(false);

    int ts_missing_streak = 0;
    int64_t last_ts_restart = 0;
    int64_t last_mem_warn = 0;
    int64_t last_captive_check = 0;

    while (g_running) {
        int64_t now = monotonic_sec();
        read_fieldmode_cfg(g_state.mode, sizeof(g_state.mode),
                           g_state.last_krones_mode, sizeof(g_state.last_krones_mode));
        g_state.eth1_carrier = read_eth1_carrier();
        g_state.wan_up = check_wan_default_route();
        g_state.ts_state = check_tailscale_iface();
        g_state.ts_user_stopped = is_ts_user_stopped();
        g_state.mem_avail_kb = get_mem_available_kb();

        if (is_ot_mode_str(g_state.mode)) {
            g_state.internet_ok = 0;
            g_state.captive_portal = 0;
        } else if (!g_state.wan_up) {
            g_state.internet_ok = 0;
            g_state.captive_portal = 0;
        } else if (probe_tcp_blocking("1.1.1.1", 443, PROBE_TIMEOUT_MS) ||
                   probe_tcp_blocking("8.8.8.8", 53, PROBE_TIMEOUT_MS)) {
            if (!g_state.internet_ok || (now - last_captive_check) >= CAPTIVE_RECHECK_SEC) {
                last_captive_check = now;
                g_state.captive_portal = probe_captive_blocking(PROBE_TIMEOUT_MS);
            }
            g_state.internet_ok = g_state.captive_portal ? 0 : 1;
        } else {
            g_state.internet_ok = 0;
            g_state.captive_portal = probe_captive_blocking(PROBE_TIMEOUT_MS);
        }
        if (ts_restart_due(&g_state, now, &ts_missing_streak, &last_ts_restart)) {
            pid_t pid = spawn_tailscale_restart();
            int st = 0;
            while (pid > 0 && waitpid(pid, &st, 0) < 0 && errno == EINTR) {}
        }

        if (g_state.mem_avail_kb > 0 && g_state.mem_avail_kb < LOW_MEM_KB &&
            (last_mem_warn == 0 || (now - last_mem_warn) >= 300)) {
            last_mem_warn = now;
            fprintf(stderr, "ar300m-guard: low MemAvailable=%ld kB (skipping drop_caches to avoid SquashFS thrashing)\n",
                    g_state.mem_avail_kb);
            fflush(stderr);
        }

        sync_led(now);
        (void)sync_split_dns(false);
        g_state.updated_at = (int64_t)time(NULL);
        g_state.uptime_monotonic = now;
        (void)write_state_json_atomic(&g_state);

        for (int i = 0; i < CHECK_INTERVAL_SEC && g_running; i++) {
            sleep(1);
        }
    }

    g_state.led_pat = LED_PAT_OFF;
    apply_led_pattern(LED_PAT_OFF);
    (void)sync_split_dns(true);
    g_state.updated_at = (int64_t)time(NULL);
    g_state.uptime_monotonic = monotonic_sec();
    (void)write_state_json_atomic(&g_state);
    return 0;
}

#endif /* AR300M_USE_UBUS */

int main(int argc, char **argv) {
    if (argc >= 2 && strcmp(argv[1], "--self-test") == 0) {
        return run_self_test();
    }
    if (argc >= 2 && strcmp(argv[1], "--once") == 0) {
        init_state();
        sync_led(g_state.uptime_monotonic);
        return write_state_json_atomic(&g_state) == 0 ? 0 : 1;
    }
    return run_daemon();
}
