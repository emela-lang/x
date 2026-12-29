/* Host functions of SystemTcp (lib.emel) on native, over the sockets of POSIX.
 *
 * A registry holds the connections and listeners of one SystemTcp in slots. The program names one
 * by its slot and its serial number, never by an address in memory; the serial of a slot changes
 * when it is closed, so a handle of something closed is recognized after the slot was used again.
 *
 * `take` and `take_until` receive without waiting. What a read does not take stays in the buffer
 * of the connection, and they take nothing before they have everything they return, so an
 * interrupted wait loses nothing. The buffer only grows by what has arrived for a read that waits:
 * a program that does not read leaves the bytes to the system, which stops the peer.
 *
 * The writes of a connection form a line. An interrupted write that has not begun leaves the line.
 * One that has begun goes on in the background until all of it is sent: its task is completed only
 * then, which keeps its bytes valid.
 *
 * The numbers that say how a function ended are explained by `raise_listen`, `raise_connect` and
 * `raise_stream`. */
#if defined(__APPLE__)
#define _DARWIN_C_SOURCE
#else
#define _DEFAULT_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <net/if.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <unistd.h>

#include "emela.h"

enum {
  OK,
  WAIT,
  CLOSED,
  IN_USE,
  UNAVAILABLE,
  DENIED,
  NOT_FOUND,
  UNREACHABLE,
  INVALID,
  REFUSED,
  END,
  TOO_LONG,
  FAILED = 1000 /* and the errno */
};

/* How much one call of the system receives at most. */
#define SCRATCH 65536
/* Received bytes up to this size are copied out, so that the scratch buffer is kept. */
#define SMALL 4096
/* A delimiter up to this size is kept after its read, for the next one to go on searching. */
#define SOUGHT 64
/* How long one address of a name may take before the next one is tried. */
#define NEXT_ADDRESS_MS 250
/* How long `accept` waits when the system has no memory or descriptor to give. */
#define SHORT_OF_MEMORY_MS 100
#define HOST_SIZE (INET6_ADDRSTRLEN + 1 + IF_NAMESIZE)

typedef struct tcp_registry tcp_registry;
typedef struct tcp_end tcp_end;

/* A task waiting for something about a connection or a listener. */
typedef struct tcp_waiter tcp_waiter;
struct tcp_waiter {
  em_task *task;
  tcp_waiter *next;
  tcp_waiter **link;
};

/* A write in the line of its connection, or a `finish`. */
typedef struct tcp_write tcp_write;
struct tcp_write {
  em_task *task;
  tcp_end *end; /* NULL when the connection is gone */
  const uint8_t *data;
  size_t size;
  size_t sent;
  bool finish;
  tcp_write *next;
};

/* A name being resolved on a thread of its own, which says through a pipe that it is done. The
 * thread and the runtime's side hold it; the last to leave frees it. */
typedef struct tcp_lookup {
  char *host;
  int error;
  struct addrinfo *found;
  int reading;
  int writing;
  atomic_int users;
  atomic_bool ready;
} tcp_lookup;

typedef struct tcp_dial tcp_dial;

/* One address that is tried. Its place tells a callback of an earlier try apart. */
typedef struct tcp_try {
  tcp_dial *dial;
  int index;
  struct sockaddr_storage to;
  socklen_t size;
} tcp_try;

struct tcp_dial {
  tcp_end *end;
  em_task *task;
  tcp_lookup *lookup;
  int32_t port;
  tcp_try *tries;
  int count;
  int current;
  int error;
};

struct tcp_end {
  tcp_registry *registry;
  int fd;
  int32_t slot;
  int64_t serial;
  bool listening;
  bool claimed;
  int result;
  int32_t keep_alive;
  struct sockaddr_storage here;
  struct sockaddr_storage there;
  tcp_waiter *waiting;
  tcp_dial *dial;
  /* A listener: the system had nothing to give for a connection, so the next wait is by time. */
  bool pause;
  /* A connection: the bytes received and not taken are `in` from `start` to `stop`. */
  uint8_t *in;
  size_t start;
  size_t stop;
  size_t room;
  /* The search for a delimiter: how many of these bytes it has seen, and how many of the last
   * ones begin the delimiter. */
  size_t scanned;
  size_t matched;
  uint32_t *prefix;
  /* The delimiter it is for. The size is 0 for one longer than SOUGHT, which only the read that
   * runs knows. */
  uint8_t sought[SOUGHT];
  size_t sought_size;
  bool reading;
  bool ended;   /* the peer has finished */
  bool broken;  /* a write found that the peer reset the connection: no end is a clean one */
  int over;     /* how reads end from now on */
  int deaf;     /* how writes end from now on: the peer does not take them */
  tcp_write *first;
  tcp_write **last;
  bool finished;
};

struct tcp_registry {
  int64_t id;
  tcp_end **slots;
  int32_t *free;
  int32_t free_count;
  int32_t count;
  uint8_t *scratch;
  uint8_t *out;
  size_t out_size;
  int spare;
  int32_t listeners;
};

/* Unsigned counters may wrap without signed overflow. Owner zero belongs to TestTcp. */
static uint64_t tcp_registries = 0;
static uint64_t tcp_serials = 0;

static void *tcp_alloc(size_t size) {
  void *p = calloc(1, size);
  if (p == NULL) {
    fputs("tcp: out of memory\n", stderr);
    abort();
  }
  return p;
}

/* ---- Errors ---- */

char *emela_x_tcp_describe(int32_t code) {
  /* `connect` has no error of its own for these two. */
  if (code == IN_USE) return strdup("EADDRINUSE");
  if (code == UNAVAILABLE) return strdup("EADDRNOTAVAIL");
  const char *name = NULL;
  switch (code - FAILED) {
    case EINVAL: name = "EINVAL"; break;
    case EMFILE: name = "EMFILE"; break;
    case ENFILE: name = "ENFILE"; break;
    case ENOBUFS: name = "ENOBUFS"; break;
    case ENOMEM: name = "ENOMEM"; break;
    case EAFNOSUPPORT: name = "EAFNOSUPPORT"; break;
    case EPROTONOSUPPORT: name = "EPROTONOSUPPORT"; break;
    case EIO: name = "EIO"; break;
    case ECONNRESET: name = "ECONNRESET"; break;
    case EAGAIN: name = "EAI_AGAIN"; break; /* only from a lookup */
    default: break;
  }
  if (name != NULL) return strdup(name);
  char text[32];
  snprintf(text, sizeof text, "error %d", (int)(code - FAILED));
  return strdup(text);
}

static int tcp_open_code(int e) {
  switch (e) {
    case EADDRINUSE: return IN_USE;
    case EADDRNOTAVAIL:
    case ENODEV: return UNAVAILABLE;
    case EACCES:
    case EPERM: return DENIED;
    case ENETUNREACH:
    case EHOSTUNREACH:
    case ENETDOWN:
    case EHOSTDOWN:
    case ETIMEDOUT: return UNREACHABLE;
    case ECONNREFUSED: return REFUSED;
    default: return FAILED + e;
  }
}

/* Whether `e` is what macOS says when `at` has the number of an interface that is not there. */
static bool tcp_no_interface(const struct sockaddr_storage *at, int e) {
  char name[IF_NAMESIZE];
  if (e != EINVAL || at->ss_family != AF_INET6) return false;
  uint32_t index = ((const struct sockaddr_in6 *)at)->sin6_scope_id;
  return index != 0 && if_indextoname(index, name) == NULL;
}

static int tcp_stream_code(int e) {
  switch (e) {
    case ECONNRESET:
    case EPIPE:
    case ECONNABORTED:
    case ENOTCONN:
    case ESHUTDOWN:
    case ETIMEDOUT: return CLOSED;
    default: return FAILED + e;
  }
}

/* ---- Addresses ---- */

/* Reads the numeric address `host`. False if it is none. */
static bool tcp_parse(const char *host, int32_t port, struct sockaddr_storage *to,
                      socklen_t *size) {
  memset(to, 0, sizeof *to);
  struct sockaddr_in *four = (struct sockaddr_in *)to;
  if (inet_pton(AF_INET, host, &four->sin_addr) == 1) {
    four->sin_family = AF_INET;
    four->sin_port = htons((uint16_t)port);
    *size = sizeof *four;
    return true;
  }
  char address[INET6_ADDRSTRLEN];
  const char *zone = strchr(host, '%');
  size_t length = zone == NULL ? strlen(host) : (size_t)(zone - host);
  if (length >= sizeof address) return false;
  memcpy(address, host, length);
  address[length] = '\0';
  struct sockaddr_in6 *six = (struct sockaddr_in6 *)to;
  if (inet_pton(AF_INET6, address, &six->sin6_addr) != 1) return false;
  if (zone != NULL) {
    six->sin6_scope_id = if_nametoindex(zone + 1);
    if (six->sin6_scope_id == 0) {
      char *end;
      unsigned long index = strtoul(zone + 1, &end, 10);
      if (zone[1] == '\0' || *end != '\0' || index == 0 || index > UINT32_MAX) return false;
      six->sin6_scope_id = (uint32_t)index;
    }
  }
  six->sin6_family = AF_INET6;
  six->sin6_port = htons((uint16_t)port);
  *size = sizeof *six;
  return true;
}

static void tcp_format(const struct sockaddr_storage *from, char *out) {
  out[0] = '\0';
  if (from->ss_family == AF_INET) {
    inet_ntop(AF_INET, &((const struct sockaddr_in *)from)->sin_addr, out, HOST_SIZE);
    return;
  }
  const struct sockaddr_in6 *six = (const struct sockaddr_in6 *)from;
  if (IN6_IS_ADDR_V4MAPPED(&six->sin6_addr)) {
    inet_ntop(AF_INET, &six->sin6_addr.s6_addr[12], out, HOST_SIZE);
    return;
  }
  inet_ntop(AF_INET6, &six->sin6_addr, out, HOST_SIZE);
  if (strchr(out, '.') != NULL) {
    /* The system writes `::1:2` as `::0.1.0.2`; the test network does not. */
    const uint8_t *b = &six->sin6_addr.s6_addr[12];
    unsigned high = b[0] * 256u + b[1];
    unsigned low = b[2] * 256u + b[3];
    snprintf(out, HOST_SIZE, high == 0 ? "::%.0x%x" : "::%x:%x", high, low);
  }
  if (six->sin6_scope_id != 0) {
    char name[IF_NAMESIZE];
    size_t used = strlen(out);
    if (if_indextoname(six->sin6_scope_id, name) != NULL) {
      snprintf(out + used, HOST_SIZE - used, "%%%s", name);
    } else {
      snprintf(out + used, HOST_SIZE - used, "%%%u", (unsigned)six->sin6_scope_id);
    }
  }
}

/* ---- Registries and handles ---- */

static bool tcp_prepare(int fd) {
  int flags = fcntl(fd, F_GETFL);
  return flags >= 0 && fcntl(fd, F_SETFD, FD_CLOEXEC) == 0 &&
         fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0;
}

/* What every connection has: no delay for small writes, and probes when it is silent. */
static void tcp_tune(int fd, int32_t keep_alive) {
  int on = 1;
  setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &on, sizeof on);
  if (keep_alive == 0) return;
  int idle = keep_alive;
  int interval = 1;
  int probes = 10;
  setsockopt(fd, SOL_SOCKET, SO_KEEPALIVE, &on, sizeof on);
#if defined(TCP_KEEPIDLE)
  setsockopt(fd, IPPROTO_TCP, TCP_KEEPIDLE, &idle, sizeof idle);
#elif defined(TCP_KEEPALIVE)
  setsockopt(fd, IPPROTO_TCP, TCP_KEEPALIVE, &idle, sizeof idle);
#endif
#if defined(TCP_KEEPINTVL) && defined(TCP_KEEPCNT)
  setsockopt(fd, IPPROTO_TCP, TCP_KEEPINTVL, &interval, sizeof interval);
  setsockopt(fd, IPPROTO_TCP, TCP_KEEPCNT, &probes, sizeof probes);
#else
  (void)interval;
  (void)probes;
#endif
}

void *emela_x_tcp_open_registry(void) {
  tcp_registry *r = tcp_alloc(sizeof *r);
  if (++tcp_registries == 0) ++tcp_registries;
  r->id = (int64_t)tcp_registries;
  r->spare = -1;
  return r;
}

int64_t emela_x_tcp_registry_id(void *registry) { return ((tcp_registry *)registry)->id; }

static tcp_end *tcp_find(tcp_registry *r, int32_t slot, int64_t serial) {
  if (slot < 0 || slot >= r->count || r->slots[slot] == NULL) return NULL;
  return r->slots[slot]->serial == serial ? r->slots[slot] : NULL;
}

static tcp_end *tcp_new_end(tcp_registry *r) {
  if (r->free_count == 0) {
    int32_t count = r->count == 0 ? 16 : r->count * 2;
    r->slots = realloc(r->slots, (size_t)count * sizeof *r->slots);
    r->free = realloc(r->free, (size_t)count * sizeof *r->free);
    if (r->slots == NULL || r->free == NULL) abort();
    for (int32_t slot = count - 1; slot >= r->count; slot--) {
      r->slots[slot] = NULL;
      r->free[r->free_count++] = slot;
    }
    r->count = count;
  }
  tcp_end *e = tcp_alloc(sizeof *e);
  e->registry = r;
  e->fd = -1;
  e->serial = (int64_t)++tcp_serials;
  e->slot = r->free[--r->free_count];
  e->last = &e->first;
  r->slots[e->slot] = e;
  return e;
}

static void tcp_unlink(tcp_waiter *w) {
  *w->link = w->next;
  if (w->next != NULL) w->next->link = w->link;
  free(w);
}

static void tcp_lookup_leave(tcp_lookup *l) {
  if (atomic_fetch_sub(&l->users, 1) == 1) {
    if (l->found != NULL) freeaddrinfo(l->found);
    free(l->host);
    free(l);
  }
}

static void tcp_free_dial(tcp_dial *d) {
  if (d == NULL) return;
  if (d->lookup != NULL) {
    close(d->lookup->reading);
    tcp_lookup_leave(d->lookup);
  }
  free(d->tries);
  free(d);
}

/* The scratch buffer of the registry. */
static uint8_t *tcp_scratch(tcp_registry *r) {
  if (r->scratch == NULL) {
    r->scratch = malloc(SCRATCH);
    if (r->scratch == NULL) abort();
  }
  return r->scratch;
}

/* Closes `e` and ends every wait on it. */
static void tcp_shut(tcp_end *e) {
  tcp_registry *r = e->registry;
  r->slots[e->slot] = NULL;
  r->free[r->free_count++] = e->slot;
  if (e->listening && e->result == OK && --r->listeners == 0 && r->spare >= 0) {
    close(r->spare);
    r->spare = -1;
  }
  if (e->fd >= 0) {
    /* A system resets a connection that is closed with bytes it received and nobody read, and the
     * peer may then lose what was written last. Only what is here now is dropped: a peer that goes
     * on sending must not hold the program. */
    int left = 0;
    if (!e->listening && e->result == OK && !e->ended && e->over == 0 && ioctl(e->fd, FIONREAD, &left) == 0) {
      while (left > 0) {
        ssize_t n = recv(e->fd, tcp_scratch(r), SCRATCH, 0);
        if (n <= 0) break;
        left -= (int)n;
      }
    }
    close(e->fd);
  }
  em_task *dialing = e->dial == NULL ? NULL : e->dial->task;
  tcp_free_dial(e->dial);
  tcp_waiter *waiting = e->waiting;
  if (waiting != NULL) waiting->link = &waiting;
  tcp_write *writes = e->first;
  for (tcp_write *w = writes; w != NULL; w = w->next) w->end = NULL;
  free(e->prefix);
  free(e->in);
  free(e);
  /* Completing a task may run the program, which may interrupt another task of these lists: `e` is
   * gone before the first completion, and the lists stay whole through all of them. */
  if (dialing != NULL) em_complete_unit(dialing);
  while (waiting != NULL) {
    em_task *task = waiting->task;
    tcp_unlink(waiting);
    em_complete_unit(task);
  }
  while (writes != NULL) {
    tcp_write *w = writes;
    em_task *task = w->task;
    writes = w->next;
    free(w);
    em_complete_int(task, CLOSED);
  }
}

void emela_x_tcp_release_registry(void *registry) {
  tcp_registry *r = registry;
  for (int32_t slot = 0; slot < r->count; slot++) {
    if (r->slots[slot] != NULL) tcp_shut(r->slots[slot]);
  }
  if (r->spare >= 0) close(r->spare);
  free(r->slots);
  free(r->free);
  free(r->scratch);
  free(r->out);
  free(r);
}

void emela_x_tcp_close(void *registry, int32_t slot, int64_t serial) {
  tcp_end *e = tcp_find(registry, slot, serial);
  if (e != NULL) tcp_shut(e);
}

/* ---- Connecting ---- */

static void *tcp_lookup_run(void *context) {
  tcp_lookup *l = context;
  struct addrinfo hints;
  memset(&hints, 0, sizeof hints);
  hints.ai_family = AF_UNSPEC;
  hints.ai_socktype = SOCK_STREAM;
  l->error = getaddrinfo(l->host, NULL, &hints, &l->found);
  atomic_store(&l->ready, true);
  /* The other end is closed when the fiber was interrupted: SIGPIPE is ignored by the runtime. */
  ssize_t told = write(l->writing, "", 1);
  (void)told;
  close(l->writing);
  tcp_lookup_leave(l);
  return NULL;
}

/* Starts to resolve `host`. NULL if there is no pipe or thread for it. */
static tcp_lookup *tcp_lookup_start(const char *host) {
  int ends[2];
  if (pipe(ends) != 0) return NULL;
  fcntl(ends[0], F_SETFD, FD_CLOEXEC);
  fcntl(ends[1], F_SETFD, FD_CLOEXEC);
  tcp_lookup *l = tcp_alloc(sizeof *l);
  l->host = strdup(host);
  if (l->host == NULL) {
    close(ends[0]);
    close(ends[1]);
    free(l);
    errno = ENOMEM;
    return NULL;
  }
  l->reading = ends[0];
  l->writing = ends[1];
  atomic_init(&l->users, 2);
  atomic_init(&l->ready, false);
  pthread_attr_t detached;
  pthread_t thread;
  pthread_attr_init(&detached);
  pthread_attr_setdetachstate(&detached, PTHREAD_CREATE_DETACHED);
  int failed = pthread_create(&thread, &detached, tcp_lookup_run, l);
  pthread_attr_destroy(&detached);
  if (failed == 0) return l;
  close(l->reading);
  close(l->writing);
  tcp_lookup_leave(l);
  tcp_lookup_leave(l);
  errno = failed;
  return NULL;
}

static void tcp_dial_settle(tcp_dial *d, int result) {
  em_task *task = d->task;
  d->end->result = result;
  d->task = NULL;
  if (task != NULL) em_complete_unit(task);
}

/* Remembers why an address did not answer: what a person can act on goes first. */
static void tcp_dial_note(tcp_dial *d, int e) {
  int code = tcp_no_interface(&d->tries[d->current].to, e) ? UNREACHABLE : tcp_open_code(e);
  if (d->error == 0 || code == REFUSED || (code == UNREACHABLE && d->error != REFUSED)) {
    d->error = code;
  }
}

static void tcp_dial_next(tcp_dial *d);
static void tcp_dial_failed(tcp_dial *d, int e);

static void tcp_dial_done(tcp_dial *d) {
  tcp_end *e = d->end;
  socklen_t size = sizeof e->here;
  if (getsockname(e->fd, (struct sockaddr *)&e->here, &size) != 0) {
    tcp_dial_failed(d, errno);
    return;
  }
  e->there = d->tries[d->current].to;
  tcp_tune(e->fd, e->keep_alive);
  tcp_dial_settle(d, OK);
}

/* The address `try` did not answer: closes its socket and goes on with the next one. */
static void tcp_dial_failed(tcp_dial *d, int e) {
  close(d->end->fd);
  d->end->fd = -1;
  tcp_dial_note(d, e);
  tcp_dial_next(d);
}

static void tcp_dial_ready(em_task *task, void *context) {
  tcp_try *t = context;
  tcp_dial *d = t->dial;
  (void)task;
  if (t->index != d->current) return;
  int e = 0;
  socklen_t size = sizeof e;
  if (getsockopt(d->end->fd, SOL_SOCKET, SO_ERROR, &e, &size) != 0) e = errno;
  if (e == 0) {
    tcp_dial_done(d);
  } else {
    tcp_dial_failed(d, e);
  }
}

static void tcp_dial_late(em_task *task, void *context) {
  tcp_try *t = context;
  (void)task;
  if (t->index == t->dial->current) tcp_dial_failed(t->dial, ETIMEDOUT);
}

/* Connects to the next address, or ends with the error of the ones tried. */
static void tcp_dial_next(tcp_dial *d) {
  while (++d->current < d->count) {
    tcp_try *t = &d->tries[d->current];
    int fd = socket(t->to.ss_family, SOCK_STREAM, 0);
    if (fd < 0) {
      tcp_dial_note(d, errno);
      continue;
    }
    if (!tcp_prepare(fd)) {
      tcp_dial_note(d, errno);
      close(fd);
      continue;
    }
    d->end->fd = fd;
    if (connect(fd, (struct sockaddr *)&t->to, t->size) == 0) {
      tcp_dial_done(d);
      return;
    }
    if (errno == EINPROGRESS || errno == EINTR) {
      em_on_writable(fd, d->task, tcp_dial_ready, t);
      if (d->current + 1 < d->count) em_after(NEXT_ADDRESS_MS, d->task, tcp_dial_late, t);
      return;
    }
    int e = errno;
    close(fd);
    d->end->fd = -1;
    tcp_dial_note(d, e);
  }
  tcp_dial_settle(d, d->error == 0 ? NOT_FOUND : d->error);
}

static void tcp_dial_add(tcp_dial *d, const struct sockaddr *to, socklen_t size) {
  tcp_try *t = &d->tries[d->count];
  t->dial = d;
  t->index = d->count++;
  t->size = size;
  memcpy(&t->to, to, size);
  if (to->sa_family == AF_INET6) {
    ((struct sockaddr_in6 *)&t->to)->sin6_port = htons((uint16_t)d->port);
  } else {
    ((struct sockaddr_in *)&t->to)->sin_port = htons((uint16_t)d->port);
  }
}

static void tcp_dial_resolved(em_task *task, void *context) {
  tcp_dial *d = context;
  tcp_lookup *l = d->lookup;
  if (!atomic_load(&l->ready)) {
    em_on_readable(l->reading, task, tcp_dial_resolved, d);
    return;
  }
  d->lookup = NULL;
  close(l->reading);
  int e = l->error;
  if (e == 0) {
    int count = 0;
    for (struct addrinfo *a = l->found; a != NULL; a = a->ai_next) count++;
    d->tries = tcp_alloc((size_t)count * sizeof *d->tries);
    for (struct addrinfo *a = l->found; a != NULL; a = a->ai_next) {
      tcp_dial_add(d, a->ai_addr, a->ai_addrlen);
    }
  }
  tcp_lookup_leave(l);
  if (e == 0) {
    tcp_dial_next(d);
  } else if (e == EAI_NONAME
#ifdef EAI_NODATA
             || e == EAI_NODATA
#endif
  ) {
    tcp_dial_settle(d, NOT_FOUND);
  } else {
    tcp_dial_settle(d, FAILED + (e == EAI_AGAIN ? EAGAIN : EIO));
  }
}

static void tcp_dial_dropped(em_task *task, void *context) {
  ((tcp_dial *)context)->task = NULL;
  em_complete_unit(task);
}

int32_t emela_x_tcp_start_connect(void *registry, const char *host, int32_t port,
                                  int32_t keep_alive) {
  tcp_end *e = tcp_new_end(registry);
  tcp_dial *d = tcp_alloc(sizeof *d);
  struct sockaddr_storage to;
  socklen_t size;
  e->keep_alive = keep_alive;
  e->result = WAIT;
  e->dial = d;
  d->end = e;
  d->port = port;
  d->current = -1;
  if (strcmp(host, "localhost") == 0) {
    d->tries = tcp_alloc(2 * sizeof *d->tries);
    tcp_parse("127.0.0.1", port, &to, &size);
    tcp_dial_add(d, (struct sockaddr *)&to, size);
    tcp_parse("::1", port, &to, &size);
    tcp_dial_add(d, (struct sockaddr *)&to, size);
  } else if (tcp_parse(host, port, &to, &size)) {
    d->tries = tcp_alloc(sizeof *d->tries);
    tcp_dial_add(d, (struct sockaddr *)&to, size);
  } else if (strchr(host, ':') || strchr(host, '%')) {
    e->result = NOT_FOUND;
  } else {
    d->lookup = tcp_lookup_start(host);
    if (d->lookup == NULL) e->result = FAILED + errno;
  }
  return e->slot;
}

void emela_x_tcp_wait_open(void *registry, int32_t slot, em_task *task) {
  tcp_end *e = ((tcp_registry *)registry)->slots[slot];
  if (e->result != WAIT) {
    em_complete_unit(task);
    return;
  }
  tcp_dial *d = e->dial;
  d->task = task;
  em_on_cancel(task, tcp_dial_dropped, d);
  if (d->lookup != NULL) {
    em_on_readable(d->lookup->reading, task, tcp_dial_resolved, d);
  } else {
    tcp_dial_next(d);
  }
}

int32_t emela_x_tcp_opened(void *registry, int32_t slot) {
  tcp_end *e = ((tcp_registry *)registry)->slots[slot];
  tcp_free_dial(e->dial);
  e->dial = NULL;
  return e->result == WAIT ? CLOSED : e->result;
}

int64_t emela_x_tcp_claim(void *registry, int32_t slot) {
  tcp_end *e = ((tcp_registry *)registry)->slots[slot];
  e->claimed = true;
  return e->serial;
}

void emela_x_tcp_abandon(void *registry, int32_t slot) {
  tcp_end *e = ((tcp_registry *)registry)->slots[slot];
  if (e != NULL && !e->claimed) tcp_shut(e);
}

char *emela_x_tcp_host_of(void *registry, int32_t slot, bool far) {
  tcp_end *e = ((tcp_registry *)registry)->slots[slot];
  char host[HOST_SIZE];
  tcp_format(far ? &e->there : &e->here, host);
  return strdup(host);
}

int32_t emela_x_tcp_port_of(void *registry, int32_t slot, bool far) {
  tcp_end *e = ((tcp_registry *)registry)->slots[slot];
  const struct sockaddr_storage *a = far ? &e->there : &e->here;
  return ntohs(a->ss_family == AF_INET ? ((const struct sockaddr_in *)a)->sin_port
                                       : ((const struct sockaddr_in6 *)a)->sin6_port);
}

/* ---- Listening ---- */

static int tcp_listen(tcp_end *e, const char *host, int32_t port, int32_t backlog) {
  struct sockaddr_storage at;
  socklen_t size;
  int on = 1;
  int off = 0;
  if (!tcp_parse(host, port, &at, &size)) return INVALID;
  e->fd = socket(at.ss_family, SOCK_STREAM, 0);
  if (e->fd < 0) return tcp_open_code(errno);
  if (!tcp_prepare(e->fd)) return tcp_open_code(errno);
  /* Without it, a server that is started again cannot have its port for a minute or more. */
  if (setsockopt(e->fd, SOL_SOCKET, SO_REUSEADDR, &on, sizeof on) != 0) {
    return tcp_open_code(errno);
  }
  if (at.ss_family == AF_INET6 &&
      setsockopt(e->fd, IPPROTO_IPV6, IPV6_V6ONLY, &off, sizeof off) != 0) {
    return tcp_open_code(errno);
  }
  if (bind(e->fd, (struct sockaddr *)&at, size) != 0) {
    int failed = errno;
    return tcp_no_interface(&at, failed) ? UNAVAILABLE : tcp_open_code(failed);
  }
  if (listen(e->fd, backlog) != 0) return tcp_open_code(errno);
  size = sizeof e->here;
  if (getsockname(e->fd, (struct sockaddr *)&e->here, &size) != 0) return tcp_open_code(errno);
  tcp_registry *r = e->registry;
  if (r->spare < 0) r->spare = open("/dev/null", O_RDONLY | O_CLOEXEC);
  r->listeners++;
  return OK;
}

int32_t emela_x_tcp_start_listen(void *registry, const char *host, int32_t port, int32_t backlog,
                                 int32_t keep_alive) {
  tcp_end *e = tcp_new_end(registry);
  e->listening = true;
  e->keep_alive = keep_alive;
  e->result = tcp_listen(e, host, port, backlog);
  return e->slot;
}

/* Turns one waiting client away when the process has no descriptor left for it, by giving up the
 * spare one for a moment. Otherwise it would stay in the line, and the listener ready, for ever. */
static bool tcp_turn_away(tcp_end *l) {
  tcp_registry *r = l->registry;
  if (r->spare < 0) return false;
  close(r->spare);
  int fd = accept(l->fd, NULL, NULL);
  if (fd >= 0) close(fd);
  r->spare = open("/dev/null", O_RDONLY | O_CLOEXEC);
  return fd >= 0;
}

int32_t emela_x_tcp_take_connection(void *registry, int32_t slot, int64_t serial) {
  tcp_registry *r = registry;
  tcp_end *l = tcp_find(r, slot, serial);
  if (l == NULL) return -2;
  for (;;) {
    struct sockaddr_storage there;
    socklen_t size = sizeof there;
    int fd = accept(l->fd, (struct sockaddr *)&there, &size);
    if (fd >= 0) {
      struct sockaddr_storage here;
      size = sizeof here;
      if (!tcp_prepare(fd) || getsockname(fd, (struct sockaddr *)&here, &size) != 0) {
        close(fd);
        l->pause = true;
        return -1;
      }
      tcp_tune(fd, l->keep_alive);
      tcp_end *e = tcp_new_end(r);
      e->fd = fd;
      e->there = there;
      e->here = here;
      return e->slot;
    }
    switch (errno) {
      case EAGAIN:
#if EWOULDBLOCK != EAGAIN
      case EWOULDBLOCK:
#endif
        return -1;
      case EMFILE:
      case ENFILE:
        tcp_turn_away(l);
        l->pause = true;
        return -1;
      case EINTR:
      case ECONNABORTED:
      case EPROTO:
      case ENETDOWN:
      case ENETUNREACH:
      case EHOSTDOWN:
      case EHOSTUNREACH:
        /* The client gave up, or its network did, before it was accepted: the next one. */
        continue;
      default:
        /* ENOBUFS, ENOMEM, or what is not known: again after a while, without spinning. */
        l->pause = true;
        return -1;
    }
  }
}

/* ---- Waiting ---- */

/* Ends a wait: what it waited for may be there, or the fiber was interrupted. */
static void tcp_woken(em_task *task, void *context) {
  tcp_waiter *w = context;
  tcp_unlink(w);
  em_complete_unit(task);
}

static tcp_waiter *tcp_wait(tcp_end *e, em_task *task) {
  tcp_waiter *w = tcp_alloc(sizeof *w);
  w->task = task;
  w->next = e->waiting;
  w->link = &e->waiting;
  if (w->next != NULL) w->next->link = &w->next;
  e->waiting = w;
  em_on_cancel(task, tcp_woken, w);
  return w;
}

void emela_x_tcp_wait_connection(void *registry, int32_t slot, int64_t serial, em_task *task) {
  tcp_end *l = tcp_find(registry, slot, serial);
  if (l == NULL) {
    em_complete_unit(task);
    return;
  }
  tcp_waiter *w = tcp_wait(l, task);
  if (l->pause) {
    l->pause = false;
    em_after(SHORT_OF_MEMORY_MS, task, tcp_woken, w);
  } else {
    em_on_readable(l->fd, task, tcp_woken, w);
  }
}

void emela_x_tcp_wait_bytes(void *registry, int32_t slot, int64_t serial, em_task *task) {
  tcp_end *c = tcp_find(registry, slot, serial);
  if (c == NULL || c->ended || c->over != 0) {
    em_complete_unit(task);
    return;
  }
  em_on_readable(c->fd, task, tcp_woken, tcp_wait(c, task));
}

/* ---- Reading ---- */

bool emela_x_tcp_start_read(void *registry, int32_t slot, int64_t serial) {
  tcp_end *c = tcp_find(registry, slot, serial);
  if (c == NULL) return true; /* take reports CLOSED */
  if (c->reading) return false;
  c->reading = true;
  return true;
}

static void tcp_forget_search(tcp_end *c) {
  c->scanned = c->matched = 0;
  c->sought_size = 0;
  free(c->prefix);
  c->prefix = NULL;
}

void emela_x_tcp_end_read(void *registry, int32_t slot, int64_t serial) {
  tcp_end *c = tcp_find(registry, slot, serial);
  if (c == NULL) return;
  c->reading = false;
  if (c->sought_size == 0) tcp_forget_search(c);
}

static void tcp_append(tcp_end *c, const uint8_t *data, size_t size) {
  size_t held = c->stop - c->start;
  if (c->room - c->stop < size) {
    size_t room = held + size > c->room / 2 ? 2 * (held + size) : c->room;
    uint8_t *in = malloc(room);
    if (in == NULL) abort();
    if (held > 0) memcpy(in, c->in + c->start, held);
    free(c->in);
    c->in = in;
    c->room = room;
    c->start = 0;
    c->stop = held;
  }
  memcpy(c->in + c->stop, data, size);
  c->stop += size;
}

/* Receives into the scratch buffer once: OK and `*got`, or how the wait or the read ends. */
static int tcp_receive(tcp_end *c, size_t most, size_t *got) {
  tcp_registry *r = c->registry;
  if (c->ended) return c->start == c->stop ? END : CLOSED;
  if (c->over != 0) return c->over;
  uint8_t *into = tcp_scratch(r);
  for (;;) {
    ssize_t n = recv(c->fd, into, most < SCRATCH ? most : SCRATCH, 0);
    if (n > 0) {
      *got = (size_t)n;
      return OK;
    }
    if (n == 0) {
      /* A reset is told to one call only: if a write got it, what looks like the end is none. */
      if (c->broken) return c->over = CLOSED;
      c->ended = true;
      return c->start == c->stop ? END : CLOSED;
    }
    if (errno == EINTR) continue;
    if (errno == EAGAIN || errno == EWOULDBLOCK) return WAIT;
    c->over = tcp_stream_code(errno);
    return c->over;
  }
}

/* Keeps a copy of `data` for `taken`. */
static void tcp_give_copy(tcp_registry *r, const uint8_t *data, size_t size) {
  free(r->out);
  r->out = NULL;
  r->out_size = size;
  if (size == 0) return;
  r->out = malloc(size);
  if (r->out == NULL) abort();
  memcpy(r->out, data, size);
}

/* Gives the next `size` bytes of the buffer, and passes over `skip` more. */
static int tcp_give(tcp_end *c, size_t size, size_t skip) {
  if (size > 0 && c->start == 0 && size + skip == c->stop) {
    /* The runtime copies the return value. Avoid one more copy of an entire large message. */
    free(c->registry->out);
    c->registry->out = c->in;
    c->registry->out_size = size;
    c->in = NULL;
  } else {
    tcp_give_copy(c->registry, c->in + c->start, size);
  }
  c->start += size + skip;
  c->scanned = c->matched = 0;
  if (c->start == c->stop) {
    free(c->in);
    c->in = NULL;
    c->start = c->stop = c->room = 0;
  }
  return OK;
}

int32_t emela_x_tcp_take(void *registry, int32_t slot, int64_t serial, int32_t min, int32_t max) {
  tcp_registry *r = registry;
  tcp_end *c = tcp_find(r, slot, serial);
  size_t least = (size_t)min;
  size_t most = (size_t)max;
  if (c == NULL) return CLOSED;
  for (;;) {
    size_t held = c->stop - c->start;
    size_t got = 0;
    if (held >= least) return tcp_give(c, held < most ? held : most, 0);
    int code = tcp_receive(c, held == 0 ? most : SCRATCH, &got);
    if (code != OK) return code;
    if (held == 0 && got >= least) {
      /* Nothing to join: the bytes go out without passing through the buffer. */
      if (got <= SMALL) {
        tcp_give_copy(r, r->scratch, got);
      } else {
        free(r->out);
        r->out = r->scratch;
        r->out_size = got;
        r->scratch = NULL;
      }
      return OK;
    }
    tcp_append(c, r->scratch, got);
  }
}

/* For each prefix ending at i, the length of its longest proper suffix that is also a prefix.
 * Only a mismatch after a partial match needs the table. */
static uint32_t *tcp_prefixes(const uint8_t *delimiter, size_t length) {
  uint32_t *prefix = calloc(length, sizeof *prefix);
  if (prefix == NULL) abort();
  uint32_t n = 0;
  for (size_t i = 1; i < length; i++) {
    while (n > 0 && delimiter[i] != delimiter[n]) n = prefix[n - 1];
    if (delimiter[i] == delimiter[n]) n++;
    prefix[i] = n;
  }
  return prefix;
}

/* The search goes on where the last one stopped if it is for the same delimiter: also in a later
 * read, as after a timeout. One read uses the same delimiter to its end. */
static void tcp_seek(tcp_end *c, const uint8_t *delimiter, size_t length) {
  if (length > SOUGHT) {
    if (c->sought_size > 0) tcp_forget_search(c);
  } else if (c->sought_size != length || memcmp(c->sought, delimiter, length) != 0) {
    tcp_forget_search(c);
    memcpy(c->sought, delimiter, length);
    c->sought_size = length;
  }
}

/* The start of the delimiter, or of the last bytes that may begin it. */
static size_t tcp_search(tcp_end *c, const uint8_t *delimiter, size_t length) {
  const uint8_t *data = c->in + c->start;
  size_t size = c->stop - c->start;
  while (c->matched < length && c->scanned < size) {
    if (c->matched == 0) {
      const uint8_t *p = memchr(data + c->scanned, delimiter[0], size - c->scanned);
      if (p == NULL) return c->scanned = size;
      c->scanned = (size_t)(p - data);
    }
    uint8_t byte = data[c->scanned++];
    while (c->matched > 0 && byte != delimiter[c->matched]) {
      if (c->prefix == NULL) c->prefix = tcp_prefixes(delimiter, length);
      c->matched = c->prefix[c->matched - 1];
    }
    if (byte == delimiter[c->matched]) c->matched++;
  }
  return c->scanned - c->matched;
}

int32_t emela_x_tcp_take_until(void *registry, int32_t slot, int64_t serial,
                               const uint8_t *delimiter, size_t length, int32_t max) {
  tcp_registry *r = registry;
  tcp_end *c = tcp_find(r, slot, serial);
  size_t most = (size_t)max;
  if (c == NULL) return CLOSED;
  tcp_seek(c, delimiter, length);
  for (;;) {
    size_t held = c->stop - c->start;
    size_t got = 0;
    if (held > 0) {
      size_t at = tcp_search(c, delimiter, length);
      if (at > most) return TOO_LONG;
      if (held - at >= length) return tcp_give(c, at, length);
    }
    int code = tcp_receive(c, SCRATCH, &got);
    if (code != OK) return code;
    tcp_append(c, r->scratch, got);
  }
}

em_bytes emela_x_tcp_taken(void *registry) {
  tcp_registry *r = registry;
  em_bytes b = {r->out, r->out_size};
  r->out = NULL;
  r->out_size = 0;
  return b;
}

/* ---- Writing ---- */

/* Sends from `*sent` on until nothing is left (OK) or the system takes no more (WAIT). */
static int tcp_send(tcp_end *c, const uint8_t *data, size_t size, size_t *sent) {
  while (*sent < size) {
    ssize_t n = send(c->fd, data + *sent, size - *sent, MSG_NOSIGNAL);
    if (n > 0) {
      *sent += (size_t)n;
    } else if (n == 0 || errno == EAGAIN || errno == EWOULDBLOCK || errno == ENOBUFS) {
      return WAIT;
    } else if (errno != EINTR) {
      c->broken = c->broken || errno == ECONNRESET;
      c->deaf = tcp_stream_code(errno);
      return c->deaf;
    }
  }
  return OK;
}

static void tcp_writable(em_task *task, void *context);

static void tcp_remove_first(tcp_end *c) {
  tcp_write *w = c->first;
  c->first = w->next;
  if (c->first == NULL) c->last = &c->first;
  free(w);
}

static void tcp_begin(tcp_end *c) {
  if (c->first != NULL) em_on_writable(c->fd, c->first->task, tcp_writable, c->first);
}

static int tcp_finish(tcp_end *c) {
  while (shutdown(c->fd, SHUT_WR) != 0) {
    if (errno == EINTR) continue;
    c->broken = c->broken || errno == ECONNRESET;
    return c->deaf = tcp_stream_code(errno);
  }
  c->finished = true;
  return OK;
}

static void tcp_writable(em_task *task, void *context) {
  tcp_write *w = context;
  tcp_end *c = w->end;
  int code;
  if (c->over != 0) {
    code = c->over;
  } else if (w->finish) {
    code = tcp_finish(c);
  } else {
    code = tcp_send(c, w->data, w->size, &w->sent);
  }
  if (code == WAIT) {
    em_on_writable(c->fd, task, tcp_writable, w);
    return;
  }
  tcp_remove_first(c);
  if (code == OK && !c->finished) {
    tcp_begin(c);
    em_complete_int(task, code);
    return;
  }
  /* A queued finish is a barrier. A later finish succeeds, but no more writes are allowed. */
  tcp_write *left = c->first;
  c->first = NULL;
  c->last = &c->first;
  for (tcp_write *l = left; l != NULL; l = l->next) l->end = NULL;
  em_complete_int(task, code);
  while (left != NULL) {
    tcp_write *l = left;
    em_task *next = l->task;
    int result = code == OK && !l->finish ? CLOSED : code;
    left = l->next;
    free(l);
    em_complete_int(next, result);
  }
}

/* The fiber of a write was interrupted. */
static void tcp_write_dropped(em_task *task, void *context) {
  tcp_write *w = context;
  tcp_end *c = w->end;
  if (c == NULL || w->sent > 0) return; /* completed by the list, or when all of it is sent */
  tcp_write **link = &c->first;
  while (*link != w) link = &(*link)->next;
  bool first = w == c->first;
  *link = w->next;
  if (w->next == NULL) c->last = link;
  free(w);
  if (first) tcp_begin(c);
  em_complete_int(task, OK);
}

/* Puts a write at the end of the line, of which `sent` bytes are sent. */
static void tcp_enqueue(tcp_end *c, em_task *task, const uint8_t *data, size_t size, size_t sent,
                        bool finish) {
  tcp_write *w = tcp_alloc(sizeof *w);
  *w = (tcp_write){task, c, data, size, sent, finish, NULL};
  *c->last = w;
  c->last = &w->next;
  em_on_cancel(task, tcp_write_dropped, w);
  if (c->first == w) tcp_begin(c);
}

/* What is sent at once and what waits is decided in one call: between two, the runtime may let
 * another fiber write, or end this one. */
void emela_x_tcp_write(void *registry, int32_t slot, int64_t serial, const uint8_t *data,
                       size_t size, em_task *task) {
  tcp_end *c = tcp_find(registry, slot, serial);
  int code = CLOSED;
  size_t sent = 0;
  if (c != NULL && !c->finished) {
    code = c->deaf != 0 ? c->deaf : c->over;
    if (code == OK) code = c->first == NULL ? tcp_send(c, data, size, &sent) : WAIT;
  }
  if (code == WAIT) {
    tcp_enqueue(c, task, data, size, sent, false);
  } else {
    em_complete_int(task, code);
  }
}

void emela_x_tcp_finish(void *registry, int32_t slot, int64_t serial, em_task *task) {
  tcp_end *c = tcp_find(registry, slot, serial);
  if (c == NULL || c->deaf != 0 || c->over != 0) {
    em_complete_int(task, c == NULL ? CLOSED : (c->deaf != 0 ? c->deaf : c->over));
  } else if (c->finished) {
    em_complete_int(task, OK);
  } else if (c->first != NULL) {
    tcp_enqueue(c, task, NULL, 0, 0, true);
  } else {
    em_complete_int(task, tcp_finish(c));
  }
}
