/*
 * ar300m-guard: Ultra-lightweight native C daemon for GL-AR300M (QCA9533 MIPS 24Kc)
 * - Hardware LED status (green:status) via kernel timer trigger (zero CPU blink)
 * - Non-blocking TCP internet probe (skipped during Krones OT modes)
 * - Tailscale interface & CGNAT (100.64.0.0/10) tunnel detection + watchdog
 *   (respects manual /etc/tailscale/user_stopped flag and OT modes)
 * - Monotonic timers (immune to NTP clock jumps on RTC-less hardware)
 * - Low-RAM warning only (no drop_caches thrashing of 1 MiB SquashFS blocks)
 */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <ifaddrs.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define LED_BASE "/sys/class/leds/green:status"
#define FIELDMODE_CFG "/etc/config/fieldmode"
#define TS_STOP_FLAG "/etc/tailscale/user_stopped"
#define CHECK_INTERVAL_SEC 5
#define LOW_MEM_KB 12288

static volatile sig_atomic_t g_running = 1;

static void handle_sig(int sig) {
    (void)sig;
    g_running = 0;
}

static int64_t monotonic_sec(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (int64_t)ts.tv_sec;
}

static int write_sysfs(const char *path, const char *val) {
    int fd = open(path, O_WRONLY | O_CLOEXEC);
    if (fd < 0) return -1;
    ssize_t n = write(fd, val, strlen(val));
    close(fd);
    return (n < 0) ? -1 : 0;
}

static void set_led_state(int state) {
    static int last_state = -1;
    if (state == last_state) return;
    last_state = state;

    if (state == 2) {
        /* Solid ON: Internet + Tailscale tunnel UP */
        write_sysfs(LED_BASE "/trigger", "none");
        write_sysfs(LED_BASE "/brightness", "1");
    } else if (state == 1) {
        /* Fast heartbeat: Internet UP (or OT mode), Tailscale not active */
        write_sysfs(LED_BASE "/trigger", "timer");
        write_sysfs(LED_BASE "/delay_on", "150");
        write_sysfs(LED_BASE "/delay_off", "850");
    } else if (state == 0) {
        /* Slow blink: No Internet */
        write_sysfs(LED_BASE "/trigger", "timer");
        write_sysfs(LED_BASE "/delay_on", "1000");
        write_sysfs(LED_BASE "/delay_off", "1000");
    } else {
        /* OFF: Clean shutdown */
        write_sysfs(LED_BASE "/trigger", "none");
        write_sysfs(LED_BASE "/brightness", "0");
    }
}

static int is_ts_user_stopped(void) {
    return access(TS_STOP_FLAG, F_OK) == 0;
}

/* Parse /etc/config/fieldmode without forking; return 1 for any Krones OT mode. */
static int is_ot_mode(void) {
    FILE *f = fopen(FIELDMODE_CFG, "r");
    if (!f) return 0;

    char line[256];
    int in_global = 0;
    int ot = 0;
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
        if (!in_global) continue;
        if (strncmp(p, "option ", 7) != 0) continue;

        char *m = strstr(p, "mode");
        if (!m) continue;
        /* Ensure keyword is literally "option mode <value>" */
        if (m == p + 7 || (m > p + 7 && isspace((unsigned char)m[-1]) && isspace((unsigned char)m[4]))) {
            if (strstr(m + 4, "krones_machine") ||
                strstr(m + 4, "krones_line") ||
                strstr(m + 4, "krones_l2")) {
                ot = 1;
            }
            break;
        }
    }
    fclose(f);
    return ot;
}

static void restart_tailscale(void) {
    pid_t pid = fork();
    if (pid < 0) return;
    if (pid == 0) {
        int devnull = open("/dev/null", O_RDWR);
        if (devnull >= 0) {
            dup2(devnull, STDIN_FILENO);
            dup2(devnull, STDOUT_FILENO);
            dup2(devnull, STDERR_FILENO);
            if (devnull > STDERR_FILENO) close(devnull);
        }
        execl("/etc/init.d/tailscale", "tailscale", "restart", (char *)NULL);
        _exit(127);
    }
    int status = 0;
    while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
}

static int probe_tcp(const char *ip, uint16_t port, int timeout_ms) {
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
        if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &len) == 0 && err == 0) {
            ok = 1;
        }
    }
    close(fd);
    return ok;
}

static int check_internet(void) {
    if (probe_tcp("1.1.1.1", 443, 1500)) return 1;
    if (probe_tcp("8.8.8.8", 53, 1500)) return 1;
    return 0;
}

/* Returns: 0 = tailscale0 missing, 1 = tailscale0 up (no CGNAT IP), 2 = tailscale0 up with 100.64.0.0/10 IP */
static int check_tailscale_iface(void) {
    struct ifaddrs *ifaddr = NULL;
    if (getifaddrs(&ifaddr) != 0) return 0;

    int status = 0;
    for (struct ifaddrs *ifa = ifaddr; ifa != NULL; ifa = ifa->ifa_next) {
        if (!ifa->ifa_name || strcmp(ifa->ifa_name, "tailscale0") != 0)
            continue;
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

int main(void) {
    signal(SIGTERM, handle_sig);
    signal(SIGINT, handle_sig);

    int ts_missing_streak = 0;
    int64_t last_ts_restart = 0;
    int64_t last_mem_warn = 0;

    while (g_running) {
        int ot_mode = is_ot_mode();
        int ts_stopped = is_ts_user_stopped();
        int64_t now = monotonic_sec();

        if (ot_mode) {
            /* Never leak external TCP SYNs onto Krones OT networks */
            ts_missing_streak = 0;
            set_led_state(1);
        } else {
            int inet_ok = check_internet();
            int ts_state = check_tailscale_iface();

            if (!inet_ok) {
                set_led_state(0);
                ts_missing_streak = 0;
            } else if (ts_state == 2) {
                set_led_state(2);
                ts_missing_streak = 0;
            } else {
                set_led_state(1);
                if (ts_state == 0 && !ts_stopped) {
                    ts_missing_streak++;
                    if (ts_missing_streak >= 3 && (last_ts_restart == 0 || (now - last_ts_restart) >= 60)) {
                        last_ts_restart = now;
                        ts_missing_streak = 0;
                        restart_tailscale();
                    }
                } else {
                    ts_missing_streak = 0;
                }
            }
        }

        long avail_kb = get_mem_available_kb();
        if (avail_kb > 0 && avail_kb < LOW_MEM_KB && (last_mem_warn == 0 || (now - last_mem_warn) >= 300)) {
            last_mem_warn = now;
            fprintf(stderr, "ar300m-guard: low MemAvailable=%ld kB (skipping drop_caches to avoid SquashFS thrashing)\n", avail_kb);
            fflush(stderr);
        }

        for (int i = 0; i < CHECK_INTERVAL_SEC && g_running; i++) {
            sleep(1);
        }
    }

    set_led_state(-1);
    return 0;
}
