/* Drives the detection queue of ar300m-guard through its real ubus handlers, and its internet check
 * against made-up networks. smart-mode.sh is a script that notes its arguments; connect(), libubus and
 * libubox are replaced by the few lines below.
 * Run by test-refactor.sh, which sets the POA_* paths to an empty folder. */
#include <sys/socket.h>
static int fake_connect(int fd, const struct sockaddr *sa, socklen_t len);
#define main guard_main /* the test has its own */
#define connect fake_connect
#include "../../package/ar300m-guard/src/ar300m-guard.c"
#undef connect
#undef main

struct arg { const char *name; const char *value; };
static struct arg g_args[4];
static struct uloop_process *g_procs[8];

int blob_buf_init(struct blob_buf *b, int id) { (void)b; (void)id; return 0; }
void blob_buf_free(struct blob_buf *b) { (void)b; }
int blobmsg_type(const struct blob_attr *a) { (void)a; return BLOBMSG_TYPE_STRING; }
int blobmsg_add_u8(struct blob_buf *b, const char *n, uint8_t v) { (void)b; (void)n; (void)v; return 0; }
int blobmsg_add_u32(struct blob_buf *b, const char *n, uint32_t v) { (void)b; (void)n; (void)v; return 0; }
int blobmsg_add_u64(struct blob_buf *b, const char *n, uint64_t v) { (void)b; (void)n; (void)v; return 0; }
int blobmsg_add_string(struct blob_buf *b, const char *n, const char *v) { (void)b; (void)n; (void)v; return 0; }
void *blobmsg_open_table(struct blob_buf *b, const char *n) { (void)b; (void)n; return NULL; }
void blobmsg_close_table(struct blob_buf *b, void *c) { (void)b; (void)c; }
void *blobmsg_open_array(struct blob_buf *b, const char *n) { (void)b; (void)n; return NULL; }
void blobmsg_close_array(struct blob_buf *b, void *c) { (void)b; (void)c; }
bool blobmsg_get_bool(struct blob_attr *a) { return a->data[0] == '1'; }
char *blobmsg_get_string(struct blob_attr *a) { return a->data; }
int64_t blobmsg_cast_s64(struct blob_attr *a) { return atoll(a->data); }

int blobmsg_parse(const struct blobmsg_policy *policy, int len, struct blob_attr **tb, void *data, unsigned int dlen) {
    (void)data;
    (void)dlen;
    for (int i = 0; i < len; i++) {
        tb[i] = NULL;
        for (size_t k = 0; k < ARRAY_SIZE(g_args); k++) {
            if (!g_args[k].name || strcmp(g_args[k].name, policy[i].name) != 0) continue;
            tb[i] = calloc(1, sizeof(struct blob_attr) + strlen(g_args[k].value) + 1);
            if (!tb[i]) exit(2);
            strcpy(tb[i]->data, g_args[k].value);
        }
    }
    return 0;
}

int uloop_init(void) { return 0; }
int uloop_run(void) { return 0; }
void uloop_done(void) {}
void uloop_end(void) {}
int uloop_fd_add(struct uloop_fd *s, unsigned int f) { (void)s; (void)f; return 0; }
int uloop_fd_delete(struct uloop_fd *s) { (void)s; return 0; }
int uloop_timeout_set(struct uloop_timeout *t, int ms) { (void)t; (void)ms; return 0; }
int uloop_timeout_cancel(struct uloop_timeout *t) { (void)t; return 0; }
int uloop_process_add(struct uloop_process *p) {
    for (size_t i = 0; i < ARRAY_SIZE(g_procs); i++) {
        if (g_procs[i]) continue;
        g_procs[i] = p;
        return 0;
    }
    return -1;
}

void ubus_auto_connect(struct ubus_auto_conn *c) { (void)c; }
void ubus_auto_shutdown(struct ubus_auto_conn *c) { (void)c; }
int ubus_add_object(struct ubus_context *c, struct ubus_object *o) { (void)c; (void)o; return 0; }
int ubus_remove_object(struct ubus_context *c, struct ubus_object *o) { (void)c; (void)o; return 0; }
int ubus_send_reply(struct ubus_context *c, struct ubus_request_data *r, struct blob_attr *m) { (void)c; (void)r; (void)m; return 0; }
int ubus_send_event(struct ubus_context *c, const char *id, struct blob_attr *d) { (void)c; (void)id; (void)d; return 0; }
int ubus_register_event_handler(struct ubus_context *c, struct ubus_event_handler *e, const char *p) { (void)c; (void)e; (void)p; return 0; }
int ubus_unregister_event_handler(struct ubus_context *c, struct ubus_event_handler *e) { (void)c; (void)e; return 0; }
const char *ubus_strerror(int e) { (void)e; return ""; }

/* Waits for everything the guard started, the way uloop would, until nothing is left */
static void let_run(void) {
    for (size_t i = 0; i < ARRAY_SIZE(g_procs); i++) {
        struct uloop_process *p = g_procs[i];
        if (!p) continue;
        int st = 0;
        waitpid(p->pid, &st, 0);
        g_procs[i] = NULL;
        p->cb(p, st);
        i = (size_t)-1;
    }
}

static struct blob_attr g_msg;

static void phase(const char *name, const char *mode) {
    g_args[0] = (struct arg){ "phase", name };
    g_args[1] = (struct arg){ "mode", mode };
    handle_notify_transition(NULL, NULL, NULL, "notify_transition", &g_msg);
}

static void detect(const char *how) {
    g_args[0] = (struct arg){ "mode", how };
    g_args[1] = (struct arg){ NULL, NULL };
    handle_request_detect(NULL, NULL, NULL, "request_detect", &g_msg);
}

static int g_bad;

/* What smart-mode.sh was called with since the last look, calls separated by ';' */
static void expect(const char *what, const char *want) {
    const char *log = getenv("POA_TEST_LOG");
    char got[256] = "";
    let_run();
    FILE *f = fopen(log, "r");
    if (f) {
        got[fread(got, 1, sizeof(got) - 1, f)] = '\0';
        fclose(f);
        unlink(log);
    }
    if (strcmp(got, want) == 0) return;
    fprintf(stderr, "%s: smart-mode.sh got '%s', expected '%s'\n", what, got, want);
    g_bad = 1;
}

/* What the network answers. NULL: nobody there; "": takes the connection, says nothing */
static const char *g_net_443, *g_net_53, *g_net_1111, *g_net_1001;

static int fake_connect(int fd, const struct sockaddr *sa, socklen_t len) {
    (void)len;
    const struct sockaddr_in *in = (const struct sockaddr_in *)(const void *)sa;
    char ip[INET_ADDRSTRLEN];
    inet_ntop(AF_INET, &in->sin_addr, ip, sizeof(ip));
    int port = ntohs(in->sin_port);
    const char *answer = NULL;
    if (port == 443) answer = g_net_443;
    else if (port == 53) answer = g_net_53;
    else if (strcmp(ip, "1.1.1.1") == 0) answer = g_net_1111;
    else if (strcmp(ip, "1.0.0.1") == 0) answer = g_net_1001;
    int sv[2];
    if (!answer || socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0) {
        errno = ECONNREFUSED;
        return -1;
    }
    if (write(sv[1], answer, strlen(answer)) < 0) exit(2);
    shutdown(sv[1], SHUT_WR); /* stays open, so that the guard can send its request */
    dup2(sv[0], fd);
    close(sv[0]);
    return 0;
}

static void internet(const char *what, int want_ok, int want_portal) {
    start_probe();
    for (int i = 0; i < 20 && g_probe_stage != PROBE_IDLE; i++) on_probe_fd(&g_probe_ufd, 0);
    if (g_probe_stage == PROBE_IDLE && g_state.internet_ok == want_ok && g_state.captive_portal == want_portal) return;
    fprintf(stderr, "%s: internet %d, sign-in page %d; expected %d and %d\n", what,
            g_state.internet_ok, g_state.captive_portal, want_ok, want_portal);
    g_bad = 1;
}

static void internet_cases(void) {
    static const char login[] = "HTTP/1.1 200 OK\r\n\r\n<script>document.location='http://192.0.2.1/login'</script>";
    static const char real_1111[] = "HTTP/1.1 301 Moved Permanently\r\nLocation: https://1.1.1.1/\r\n\r\n";
    static const char real_1001[] = "HTTP/1.1 301 Moved Permanently\r\nLocation: https://1.0.0.1/\r\n\r\n";
    char route[300];
    snprintf(route, sizeof(route), "%s.route", getenv("POA_TEST_LOG"));
    FILE *f = fopen(route, "w");
    if (!f) exit(2);
    fputs("Iface Destination Gateway Flags RefCnt Use Metric Mask\neth1 00000000 0A0A0A01 0003 0 0 10 00000000\n", f);
    fclose(f);
    setenv("POA_ROUTE_FILE", route, 1);
    setenv("POA_TS_STOP_FLAG", route, 1); /* leaves Tailscale alone */

    g_net_443 = g_net_53 = "";
    g_net_1111 = real_1111;
    g_net_1001 = real_1001;
    internet("no sign-in page", 1, 0);

    g_state.internet_ok = 0;
    g_net_1111 = g_net_1001 = login;
    internet("before the sign-in", 0, 1);

    /* Some hotels use 1.1.1.1 for themselves: their page stays there after the sign-in */
    g_net_1001 = real_1001;
    internet("signed in, the hotel keeps 1.1.1.1", 1, 0);
    g_last_captive_check = 0;
    internet("still signed in at the next check", 1, 0);

    /* The hotel answers on 1.1.1.1 only for the web page, and allows no foreign DNS */
    g_state.internet_ok = 0;
    g_net_443 = g_net_53 = NULL;
    internet("signed in, the other checks are blocked", 1, 0);
    g_net_443 = g_net_53 = "";

    /* One lost answer is no reason to ask for a sign-in, a second one is */
    g_net_1001 = NULL;
    g_last_captive_check = 0;
    internet("one lost answer", 1, 0);
    internet("two lost answers", 0, 1);
    g_net_1001 = "";
    internet("only the hotel answers", 0, 1);

    g_net_1111 = real_1111;
    internet("another network", 1, 0);
    g_net_1111 = g_net_1001 = login;
    g_last_captive_check = 0;
    internet("the hotel wants a new sign-in", 0, 1);
    unlink(route);
}

int main(void) {
    if (!getenv("POA_TEST_LOG") || !getenv("POA_SMARTMODE_BIN")) return 2;
    g_detect_proc.cb = on_detect_proc_exit;
    g_btn_proc.cb = on_btn_proc_exit;
    g_dns_proc.cb = on_dns_proc_exit;
    g_ts_proc.cb = on_ts_proc_exit;
    g_unplug_proc.cb = on_unplug_proc_exit;
    copy_str(g_state.mode, sizeof(g_state.mode), "travel");

    detect("policy");
    expect("nothing else is going on", "detect;");

    /* field-mode.sh reports the end of a switch while it still holds the lock */
    phase("begin", "krones_line");
    detect("policy");
    expect("during a switch", "");
    phase("commit", "travel");
    expect("after a switch", "detect --wait;");

    phase("begin", "krones_line");
    detect("suggest");
    detect("apply");
    phase("commit", "travel");
    expect("the strongest request wins", "detect --apply --wait;");

    /* A switch that failed must not be followed by an automatic one */
    phase("begin", "krones_line");
    detect("apply");
    phase("abort", "travel");
    expect("after a failed switch", "detect --suggest --wait;");

    phase("begin", "krones_line");
    phase("abort", "travel");
    expect("a failed switch alone starts nothing", "");

    /* The failed switch came from the button: its process has not ended yet */
    phase("begin", "krones_line");
    detect("apply");
    g_btn_proc_running = true;
    phase("abort", "travel");
    expect("the button's process is still running", "");
    on_btn_proc_exit(&g_btn_proc, 1);
    expect("after the button's process", "detect --suggest --wait;");

    /* field-mode.sh was killed: nobody reports the end of the switch */
    phase("begin", "krones_line");
    detect("apply");
    g_state.transition_started_mono = monotonic_sec() - TRANSITION_TIMEOUT_SEC;
    run_watchdog_and_led();
    expect("after a switch that never ended", "detect --suggest --wait;");

    internet_cases();
    return g_bad;
}
