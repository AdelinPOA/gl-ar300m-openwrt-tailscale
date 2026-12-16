/*
 * ar300m-guard: Ultra-lightweight native C daemon for GL-AR300M (QCA9533 MIPS 24Kc)
 * - Hardware LED status (green:status) via kernel timer trigger (zero CPU blink)
 * - Non-blocking TCP internet probe (zero fork/exec)
 * - Tailscale interface & CGNAT (100.64.0.0/10) tunnel detection + watchdog
 * - Low-RAM (<12 MiB) safe pagecache reclamation guard
 */
#define _GNU_SOURCE
#include <arpa/inet.h>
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
#include <time.h>
#include <unistd.h>

#define LED_BASE "/sys/class/leds/green:status"
#define CHECK_INTERVAL_SEC 5
#define LOW_MEM_KB 12288

static volatile sig_atomic_t g_running = 1;

static void handle_sig(int sig) {
    (void)sig;
    g_running = 0;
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
        /* Fast heartbeat: Internet UP, Tailscale not yet authenticated */
        write_sysfs(LED_BASE "/trigger", "timer");
        write_sysfs(LED_BASE "/delay_on", "150");
        write_sysfs(LED_BASE "/delay_off", "850");
    } else {
        /* Slow blink: No Internet */
        write_sysfs(LED_BASE "/trigger", "timer");
        write_sysfs(LED_BASE "/delay_on", "1000");
        write_sysfs(LED_BASE "/delay_off", "1000");
    }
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
    time_t last_ts_restart = 0;
    time_t last_cache_drop = 0;

    while (g_running) {
        int inet_ok = check_internet();
        int ts_state = check_tailscale_iface();
        time_t now = time(NULL);

        if (!inet_ok) {
            set_led_state(0);
            ts_missing_streak = 0;
        } else if (ts_state == 2) {
            set_led_state(2);
            ts_missing_streak = 0;
        } else {
            set_led_state(1);
            if (ts_state == 0) {
                ts_missing_streak++;
                if (ts_missing_streak >= 3 && (now - last_ts_restart) >= 60) {
                    last_ts_restart = now;
                    ts_missing_streak = 0;
                    int r = system("/etc/init.d/tailscale restart >/dev/null 2>&1");
                    (void)r;
                }
            } else {
                ts_missing_streak = 0;
            }
        }

        long avail_kb = get_mem_available_kb();
        if (avail_kb > 0 && avail_kb < LOW_MEM_KB && (now - last_cache_drop) >= 60) {
            last_cache_drop = now;
            write_sysfs("/proc/sys/vm/drop_caches", "1\n");
        }

        for (int i = 0; i < CHECK_INTERVAL_SEC && g_running; i++) {
            sleep(1);
        }
    }

    set_led_state(2);
    return 0;
}
