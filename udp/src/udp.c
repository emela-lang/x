/* Host functions of SystemUdp (lib.emel) on native, over the sockets of POSIX.
 *
 * A registry holds the sockets of one SystemUdp in slots. The program names a socket by its slot
 * and its serial number, never by an address in memory; the serial of a slot changes when its
 * socket is closed, so a handle of a closed socket is recognized after the slot was used again.
 *
 * The queue of datagrams is the receive buffer of the system. `take` receives without waiting,
 * and `wait_datagram` only waits until the descriptor is readable, so an interrupted wait loses
 * nothing: the datagram is still in the system's buffer.
 *
 * The numbers that say how a function ended are explained by `raise_open` and `raise_send`. */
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
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#include "emela.h"

#ifndef IPV6_JOIN_GROUP
#define IPV6_JOIN_GROUP IPV6_ADD_MEMBERSHIP
#endif

/* FAILED and more is any other error: FAILED + errno. */
enum {
  OK, WAIT, CLOSED, IN_USE, UNAVAILABLE, DENIED, TOO_LARGE, UNREACHABLE, INVALID, FAILED = 1000
};

/* Larger than any datagram, so that none is cut short. */
#define SCRATCH 65536
/* A send buffer below the size of a datagram refuses it (macOS starts with 9,216). */
#define SEND_BUFFER (128 * 1024)
/* An address, `%` and the name of an interface. */
#define HOST_SIZE (INET6_ADDRSTRLEN + 1 + IF_NAMESIZE)

typedef struct udp_waiter udp_waiter;
typedef struct udp_socket udp_socket;

/* A task waiting for a socket to become readable or writable. */
struct udp_waiter {
  em_task *task;
  udp_waiter *next;
  udp_waiter **link;
};

struct udp_socket {
  int fd;
  int32_t slot;
  int64_t serial;
  bool six;
  bool claimed;
  int32_t dropped;
  int result;
  int32_t granted;
  udp_waiter *waiting;
  /* The last destination, so that sending to one address again and again reads it once. */
  char to_host[HOST_SIZE];
  int32_t to_port;
  struct sockaddr_storage to;
  socklen_t to_size;
  /* The text of the last sender, for the same reason. */
  struct sockaddr_storage from;
  socklen_t from_size;
  char from_host[HOST_SIZE];
};

typedef struct udp_registry {
  int64_t id;
  udp_socket **slots;
  int32_t count;
  uint8_t *scratch;
  size_t size;
  char host[HOST_SIZE];
  int32_t port;
} udp_registry;

static uint64_t emela_x_udp_registries = 0;
static uint64_t emela_x_udp_serials = 0;

static void *emela_x_udp_alloc(size_t size) {
  void *p = calloc(1, size);
  if (p == NULL) {
    fputs("udp: out of memory\n", stderr);
    abort();
  }
  return p;
}

/* ---- Errors ---- */

char *emela_x_udp_describe(int32_t code) {
  switch (code) {
    case IN_USE: return strdup("EADDRINUSE");
    case UNAVAILABLE: return strdup("EADDRNOTAVAIL");
    case DENIED: return strdup("EACCES");
    case TOO_LARGE: return strdup("EMSGSIZE");
    case UNREACHABLE: return strdup("ENETUNREACH");
    default: break;
  }
  const char *name = NULL;
  switch (code - FAILED) {
    case EINVAL: name = "EINVAL"; break;
    case EMFILE: name = "EMFILE"; break;
    case ENFILE: name = "ENFILE"; break;
    case ENOBUFS: name = "ENOBUFS"; break;
    case ENOMEM: name = "ENOMEM"; break;
    case EAFNOSUPPORT: name = "EAFNOSUPPORT"; break;
    case EPROTONOSUPPORT: name = "EPROTONOSUPPORT"; break;
    case ENOPROTOOPT: name = "ENOPROTOOPT"; break;
    case EIO: name = "EIO"; break;
    default: break;
  }
  if (name != NULL) return strdup(name);
  char text[32];
  snprintf(text, sizeof text, "error %d", (int)(code - FAILED));
  return strdup(text);
}

static int emela_x_udp_code(int e) {
  switch (e) {
    case EADDRINUSE: return IN_USE;
    case EADDRNOTAVAIL:
    case ENODEV: return UNAVAILABLE;
    case EACCES:
    case EPERM: return DENIED;
    case EMSGSIZE: return TOO_LARGE;
    case ENETUNREACH:
    case EHOSTUNREACH:
    case ENETDOWN:
    case EHOSTDOWN: return UNREACHABLE;
    default: return FAILED + e;
  }
}

/* ---- Addresses ---- */

static bool emela_x_udp_is_number(const char *zone) {
  return zone[strspn(zone, "0123456789")] == '\0';
}

/* Whether an address that this library gives can have `name` as its zone: any other name of an
 * interface could be read as something else. The same rule is in udp.mjs. */
static bool emela_x_udp_is_zone(const char *name) {
  return !emela_x_udp_is_number(name) &&
         name[strspn(name, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-")] == '\0';
}

/* inet_pton, which on macOS also reads `010.0.0.1`. */
static bool emela_x_udp_pton(int family, const char *address, void *to) {
  if (strchr(address, '.') != NULL) {
    const char *colon = strrchr(address, ':');
    const char *part = colon == NULL ? address : colon + 1;
    while (part != NULL) {
      if (part[0] == '0' && part[1] >= '0' && part[1] <= '9') return false;
      const char *dot = strchr(part, '.');
      part = dot == NULL ? NULL : dot + 1;
    }
  }
  return inet_pton(family, address, to) == 1;
}

/* Reads the numeric address `host` for a socket that is IPv6 when `six`. False if it is none. */
static bool emela_x_udp_parse(const char *host, int32_t port, bool six, struct sockaddr_storage *to,
                      socklen_t *size) {
  memset(to, 0, sizeof *to);
  struct in_addr four;
  if (emela_x_udp_pton(AF_INET, host, &four)) {
    if (six) {
      struct sockaddr_in6 *a = (struct sockaddr_in6 *)to;
      a->sin6_family = AF_INET6;
      a->sin6_port = htons((uint16_t)port);
      a->sin6_addr.s6_addr[10] = 0xff;
      a->sin6_addr.s6_addr[11] = 0xff;
      memcpy(&a->sin6_addr.s6_addr[12], &four, 4);
      *size = sizeof *a;
    } else {
      struct sockaddr_in *a = (struct sockaddr_in *)to;
      a->sin_family = AF_INET;
      a->sin_port = htons((uint16_t)port);
      a->sin_addr = four;
      *size = sizeof *a;
    }
    return true;
  }
  if (!six) return false;
  char address[INET6_ADDRSTRLEN];
  const char *zone = strchr(host, '%');
  size_t length = zone == NULL ? strlen(host) : (size_t)(zone - host);
  if (length >= sizeof address) return false;
  memcpy(address, host, length);
  address[length] = '\0';
  struct sockaddr_in6 *a = (struct sockaddr_in6 *)to;
  if (!emela_x_udp_pton(AF_INET6, address, &a->sin6_addr)) return false;
  if (zone != NULL) {
    /* Digits are always a number, even if they are also the name of an interface. */
    unsigned long index = emela_x_udp_is_number(zone + 1) ? strtoul(zone + 1, NULL, 10)
                                                          : if_nametoindex(zone + 1);
    if (index == 0 || index > UINT32_MAX) return false;
    a->sin6_scope_id = (uint32_t)index;
  }
  a->sin6_family = AF_INET6;
  a->sin6_port = htons((uint16_t)port);
  *size = sizeof *a;
  return true;
}

static char *emela_x_udp_put_byte(char *p, unsigned n) {
  if (n >= 100) *p++ = (char)('0' + n / 100);
  if (n >= 10) *p++ = (char)('0' + n / 10 % 10);
  *p++ = (char)('0' + n % 10);
  return p;
}

static void emela_x_udp_format_four(const uint8_t *b, char *out) {
  for (int i = 0; i < 4; i++) {
    if (i > 0) *out++ = '.';
    out = emela_x_udp_put_byte(out, b[i]);
  }
  *out = '\0';
}

/* Writes the address of `from` to `out` (HOST_SIZE bytes), and gives its port. */
static int32_t emela_x_udp_format(const struct sockaddr_storage *from, char *out) {
  if (from->ss_family == AF_INET) {
    const struct sockaddr_in *a = (const struct sockaddr_in *)from;
    emela_x_udp_format_four((const uint8_t *)&a->sin_addr, out);
    return ntohs(a->sin_port);
  }
  const struct sockaddr_in6 *a = (const struct sockaddr_in6 *)from;
  if (IN6_IS_ADDR_V4MAPPED(&a->sin6_addr)) {
    emela_x_udp_format_four(&a->sin6_addr.s6_addr[12], out);
    return ntohs(a->sin6_port);
  }
  if (inet_ntop(AF_INET6, &a->sin6_addr, out, INET6_ADDRSTRLEN) == NULL) out[0] = '\0';
  if (strchr(out, '.') != NULL) {
    /* The system writes `::1:2` as `::0.1.0.2`; `resolve` and the test network do not. */
    const uint8_t *b = &a->sin6_addr.s6_addr[12];
    unsigned high = b[0] * 256u + b[1];
    unsigned low = b[2] * 256u + b[3];
    snprintf(out, HOST_SIZE, high == 0 ? "::%.0x%x" : "::%x:%x", high, low);
  }
  if (a->sin6_scope_id != 0) {
    char name[IF_NAMESIZE];
    size_t used = strlen(out);
    if (if_indextoname(a->sin6_scope_id, name) != NULL && emela_x_udp_is_zone(name)) {
      snprintf(out + used, HOST_SIZE - used, "%%%s", name);
    } else {
      snprintf(out + used, HOST_SIZE - used, "%%%u", (unsigned)a->sin6_scope_id);
    }
  }
  return ntohs(a->sin6_port);
}

/* ---- Registries and handles ---- */

void *emela_x_udp_open_registry(void) {
  udp_registry *r = emela_x_udp_alloc(sizeof *r);
  r->id = ++emela_x_udp_registries;
  r->scratch = emela_x_udp_alloc(SCRATCH);
  return r;
}

int64_t emela_x_udp_registry_id(void *registry) { return ((udp_registry *)registry)->id; }

static udp_socket *emela_x_udp_find(udp_registry *r, int32_t slot, int64_t serial) {
  if (slot < 0 || slot >= r->count || r->slots[slot] == NULL) return NULL;
  return r->slots[slot]->serial == serial ? r->slots[slot] : NULL;
}

static udp_socket *emela_x_udp_new_socket(udp_registry *r) {
  udp_socket *s = emela_x_udp_alloc(sizeof *s);
  s->fd = -1;
  s->serial = ++emela_x_udp_serials;
  int32_t slot = 0;
  while (slot < r->count && r->slots[slot] != NULL) slot++;
  if (slot == r->count) {
    int32_t count = r->count == 0 ? 8 : r->count * 2;
    udp_socket **slots = emela_x_udp_alloc((size_t)count * sizeof *slots);
    if (r->count > 0) memcpy(slots, r->slots, (size_t)r->count * sizeof *slots);
    free(r->slots);
    r->slots = slots;
    r->count = count;
  }
  s->slot = slot;
  r->slots[slot] = s;
  return s;
}

static void emela_x_udp_unlink(udp_waiter *w) {
  *w->link = w->next;
  if (w->next != NULL) w->next->link = w->link;
  free(w);
}

static void emela_x_udp_shut(udp_registry *r, udp_socket *s) {
  r->slots[s->slot] = NULL;
  if (s->fd >= 0) close(s->fd);
  udp_waiter *waiting = s->waiting;
  if (waiting != NULL) waiting->link = &waiting;
  free(s);
  /* Completing a task may run the program, which may interrupt another waiting task: the socket is
   * gone before the first completion, and the list stays whole through all of them. */
  while (waiting != NULL) {
    em_task *task = waiting->task;
    emela_x_udp_unlink(waiting);
    em_complete_unit(task);
  }
}

void emela_x_udp_release_registry(void *registry) {
  udp_registry *r = registry;
  for (int32_t i = 0; i < r->count; i++) {
    if (r->slots[i] != NULL) emela_x_udp_shut(r, r->slots[i]);
  }
  free(r->slots);
  free(r->scratch);
  free(r);
}

/* ---- Opening ---- */

/* Sets the receive buffer to `wanted`, or to the largest that the system accepts, and gives the
 * size it has. Linux counts twice what was asked for (its own bookkeeping included). */
static int32_t emela_x_udp_resize(int fd, int32_t wanted) {
  int size = 0;
  socklen_t length = sizeof size;
  if (wanted > 0 && setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &wanted, sizeof wanted) != 0) {
    int low = 0;
    int high = wanted;
    while (high - low > 4096) {
      int middle = low + (high - low) / 2;
      if (setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &middle, sizeof middle) == 0) {
        low = middle;
      } else {
        high = middle;
      }
    }
  }
  if (getsockopt(fd, SOL_SOCKET, SO_RCVBUF, &size, &length) != 0) return -1;
#if defined(__linux__)
  size /= 2;
#endif
  return size;
}

/* Whether `e` is what macOS says when `at` has the number of an interface that is not there. */
static bool emela_x_udp_no_interface(const struct sockaddr_storage *at, int e) {
  char name[IF_NAMESIZE];
  if (e != EINVAL || at->ss_family != AF_INET6) return false;
  uint32_t index = ((const struct sockaddr_in6 *)at)->sin6_scope_id;
  return index != 0 && if_indextoname(index, name) == NULL;
}

static int emela_x_udp_open(udp_socket *s, const char *host, int32_t port,
                    int32_t receive_buffer, bool shared, bool broadcast,
                    const char *from, int32_t hops, bool loopback) {
  struct sockaddr_storage at;
  socklen_t size;
  s->six = strchr(host, ':') != NULL;
  if (!emela_x_udp_parse(host, port, s->six, &at, &size)) return INVALID;
  s->fd = socket(s->six ? AF_INET6 : AF_INET, SOCK_DGRAM, 0);
  if (s->fd < 0) return emela_x_udp_code(errno);
  int flags = fcntl(s->fd, F_GETFL);
  if (flags < 0 || fcntl(s->fd, F_SETFD, FD_CLOEXEC) < 0 ||
      fcntl(s->fd, F_SETFL, flags | O_NONBLOCK) < 0) return emela_x_udp_code(errno);
  int on = 1;
  int off = 0;
  if (broadcast && setsockopt(s->fd, SOL_SOCKET, SO_BROADCAST, &on, sizeof on) != 0) {
    return emela_x_udp_code(errno);
  }
  if (s->six && setsockopt(s->fd, IPPROTO_IPV6, IPV6_V6ONLY, &off, sizeof off) != 0) {
    return emela_x_udp_code(errno);
  }
  if (shared) {
    /* On macOS, SO_REUSEADDR is not enough for two sockets on one address and port. On Linux,
     * SO_REUSEPORT would spread broadcast datagrams instead of copying them. */
#if defined(__APPLE__)
    if (setsockopt(s->fd, SOL_SOCKET, SO_REUSEPORT, &on, sizeof on) != 0) {
      return emela_x_udp_code(errno);
    }
#else
    if (setsockopt(s->fd, SOL_SOCKET, SO_REUSEADDR, &on, sizeof on) != 0) {
      return emela_x_udp_code(errno);
    }
#endif
  }
  int sending = 0;
  socklen_t length = sizeof sending;
  getsockopt(s->fd, SOL_SOCKET, SO_SNDBUF, &sending, &length);
  if (sending < SEND_BUFFER) {
    sending = SEND_BUFFER;
    setsockopt(s->fd, SOL_SOCKET, SO_SNDBUF, &sending, sizeof sending);
  }
  s->granted = emela_x_udp_resize(s->fd, receive_buffer);
  if (s->granted < 0) return emela_x_udp_code(errno);
  if (s->six) {
    if (setsockopt(s->fd, IPPROTO_IPV6, IPV6_MULTICAST_HOPS, &hops, sizeof hops) != 0) {
      return emela_x_udp_code(errno);
    }
    unsigned loop = loopback;
    if (setsockopt(s->fd, IPPROTO_IPV6, IPV6_MULTICAST_LOOP, &loop, sizeof loop) != 0) {
      return emela_x_udp_code(errno);
    }
    if (from[0] != '\0') {
      struct sockaddr_storage through;
      socklen_t ignored;
      if (!emela_x_udp_parse(from, 0, true, &through, &ignored)) return -INVALID;
      unsigned index = ((struct sockaddr_in6 *)&through)->sin6_scope_id;
      if (setsockopt(s->fd, IPPROTO_IPV6, IPV6_MULTICAST_IF, &index, sizeof index) != 0) {
        int e = errno;
        return emela_x_udp_no_interface(&through, e) ? -UNAVAILABLE : -emela_x_udp_code(e);
      }
    }
  } else {
    unsigned char ttl = (unsigned char)hops;
    unsigned char loop = loopback;
    if (setsockopt(s->fd, IPPROTO_IP, IP_MULTICAST_TTL, &ttl, sizeof ttl) != 0) {
      return emela_x_udp_code(errno);
    }
    if (setsockopt(s->fd, IPPROTO_IP, IP_MULTICAST_LOOP, &loop, sizeof loop) != 0) {
      return emela_x_udp_code(errno);
    }
    if (from[0] != '\0') {
      struct in_addr through;
      if (inet_pton(AF_INET, from, &through) != 1) return -INVALID;
      if (setsockopt(s->fd, IPPROTO_IP, IP_MULTICAST_IF, &through, sizeof through) != 0) {
        return -emela_x_udp_code(errno);
      }
    }
  }
  if (bind(s->fd, (struct sockaddr *)&at, size) != 0) {
    int e = errno;
    return emela_x_udp_no_interface(&at, e) ? UNAVAILABLE : emela_x_udp_code(e);
  }
  return OK;
}

int32_t emela_x_udp_start_bind(void *registry, const char *host, int32_t port,
                               int32_t receive_buffer, bool shared, bool broadcast,
                               const char *from, int32_t hops, bool loopback) {
  udp_registry *r = registry;
  udp_socket *s = emela_x_udp_new_socket(r);
  s->result = emela_x_udp_open(s, host, port, receive_buffer, shared, broadcast, from, hops, loopback);
  return s->slot;
}

void emela_x_udp_wait_bound(void *registry, int32_t slot, em_task *task) {
  (void)registry;
  (void)slot;
  em_complete_unit(task);
}

int32_t emela_x_udp_opened(void *registry, int32_t slot) {
  udp_registry *r = registry;
  udp_socket *s = r->slots[slot];
  if (s->result == OK) {
    struct sockaddr_storage at;
    socklen_t size = sizeof at;
    memset(&at, 0, sizeof at);
    if (getsockname(s->fd, (struct sockaddr *)&at, &size) != 0) return emela_x_udp_code(errno);
    r->port = emela_x_udp_format(&at, r->host);
  }
  return s->result;
}

int32_t emela_x_udp_join(void *registry, int32_t slot, const char *group, const char *through) {
  udp_registry *r = registry;
  udp_socket *s = r->slots[slot];
  struct sockaddr_storage at;
  socklen_t size;
  if ((strchr(group, ':') != NULL) != s->six || !emela_x_udp_parse(group, 0, s->six, &at, &size)) {
    return INVALID;
  }
  int failed;
  if (s->six) {
    struct ipv6_mreq m;
    memset(&m, 0, sizeof m);
    m.ipv6mr_multiaddr = ((struct sockaddr_in6 *)&at)->sin6_addr;
    m.ipv6mr_interface = ((struct sockaddr_in6 *)&at)->sin6_scope_id;
    failed = setsockopt(s->fd, IPPROTO_IPV6, IPV6_JOIN_GROUP, &m, sizeof m);
  } else {
    struct ip_mreq m;
    memset(&m, 0, sizeof m);
    m.imr_multiaddr = ((struct sockaddr_in *)&at)->sin_addr;
    if (through[0] != '\0' && inet_pton(AF_INET, through, &m.imr_interface) != 1) {
      return UNAVAILABLE;
    }
    failed = setsockopt(s->fd, IPPROTO_IP, IP_ADD_MEMBERSHIP, &m, sizeof m);
  }
  if (failed == 0) return OK;
  int e = errno;
  if (emela_x_udp_no_interface(&at, e)) return UNAVAILABLE;
  return e == EINVAL ? INVALID : emela_x_udp_code(e);
}

int32_t emela_x_udp_receive_buffer(void *registry, int32_t slot) {
  return ((udp_registry *)registry)->slots[slot]->granted;
}

int64_t emela_x_udp_claim(void *registry, int32_t slot) {
  udp_socket *s = ((udp_registry *)registry)->slots[slot];
  s->claimed = true;
  return s->serial;
}

void emela_x_udp_abandon(void *registry, int32_t slot) {
  udp_registry *r = registry;
  udp_socket *s = r->slots[slot];
  if (s != NULL && !s->claimed) emela_x_udp_shut(r, s);
}

/* ---- Waiting ---- */

/* Ends the wait of `task`: the descriptor is ready, or the fiber was interrupted. */
static void emela_x_udp_woken(em_task *task, void *waiter) {
  emela_x_udp_unlink(waiter);
  em_complete_unit(task);
}

static void emela_x_udp_wait(udp_socket *s, em_task *task) {
  udp_waiter *w = emela_x_udp_alloc(sizeof *w);
  w->task = task;
  w->next = s->waiting;
  w->link = &s->waiting;
  if (w->next != NULL) w->next->link = &w->next;
  s->waiting = w;
  /* Register cancellation last: the runtime can invoke it immediately. */
  em_on_readable(s->fd, task, emela_x_udp_woken, w);
  em_on_cancel(task, emela_x_udp_woken, w);
}

/* ---- Receiving ---- */

int32_t emela_x_udp_take(void *registry, int32_t slot, int64_t serial) {
  udp_registry *r = registry;
  udp_socket *s = emela_x_udp_find(r, slot, serial);
  if (s == NULL) return CLOSED;
  /* Errors of earlier sends come back here too, and say nothing about receiving. */
  for (int soft = 0; soft < 64;) {
    struct sockaddr_storage from;
    socklen_t size = sizeof from;
    ssize_t n = recvfrom(s->fd, r->scratch, SCRATCH, 0, (struct sockaddr *)&from, &size);
    if (n >= 0) {
      r->size = (size_t)n;
      if (size != s->from_size || memcmp(&from, &s->from, size) != 0) {
        s->from_size = size;
        memcpy(&s->from, &from, size);
        emela_x_udp_format(&from, s->from_host);
      }
      memcpy(r->host, s->from_host, sizeof r->host);
      r->port = ntohs(from.ss_family == AF_INET ? ((struct sockaddr_in *)&from)->sin_port
                                                : ((struct sockaddr_in6 *)&from)->sin6_port);
      return OK;
    }
    if (errno == EAGAIN || errno == EWOULDBLOCK) return WAIT;
    if (errno == EINTR) continue;
    int code = emela_x_udp_code(errno);
    if (code != UNREACHABLE && code != FAILED + ECONNREFUSED) return code;
    soft++;
  }
  return WAIT;
}

em_bytes emela_x_udp_taken_data(void *registry) {
  udp_registry *r = registry;
  em_bytes b = {NULL, r->size};
  if (r->size > 0) {
    b.data = malloc(r->size);
    if (b.data == NULL) abort();
    memcpy(b.data, r->scratch, r->size);
  }
  return b;
}

char *emela_x_udp_taken_host(void *registry) { return strdup(((udp_registry *)registry)->host); }

int32_t emela_x_udp_taken_port(void *registry) { return ((udp_registry *)registry)->port; }

void emela_x_udp_wait_datagram(void *registry, int32_t slot, int64_t serial, em_task *task) {
  udp_socket *s = emela_x_udp_find(registry, slot, serial);
  if (s == NULL) {
    em_complete_unit(task);
    return;
  }
  emela_x_udp_wait(s, task);
}

/* ---- Sending ---- */

static int emela_x_udp_try_send(udp_registry *r, int32_t slot, int64_t serial, const uint8_t *data,
                                size_t size, const char *host, int32_t port) {
  udp_socket *s = emela_x_udp_find(r, slot, serial);
  if (s == NULL) return CLOSED;
  if (port != s->to_port || strcmp(host, s->to_host) != 0) {
    s->to_port = 0;
    if (strlen(host) >= HOST_SIZE || !emela_x_udp_parse(host, port, s->six, &s->to, &s->to_size)) {
      return INVALID;
    }
    s->to_port = port;
    strcpy(s->to_host, host);
  }
  /* An empty datagram has no data to point at. */
  static const uint8_t nothing[1];
  for (;;) {
    if (sendto(s->fd, size == 0 ? nothing : data, size, 0, (struct sockaddr *)&s->to,
               s->to_size) >= 0) {
      return OK;
    }
    if (errno == EINTR) continue;
    if (errno == EAGAIN || errno == EWOULDBLOCK) return WAIT;
    int e = errno;
    return emela_x_udp_no_interface(&s->to, e) ? UNREACHABLE : emela_x_udp_code(e);
  }
}

int32_t emela_x_udp_send_now(void *registry, int32_t slot, int64_t serial, const uint8_t *data,
                             size_t size, const char *host, int32_t port) {
  int code = emela_x_udp_try_send(registry, slot, serial, data, size, host, port);
  return code == FAILED + ENOBUFS ? WAIT : code;
}

/* A datagram that did not fit into the system's buffer yet. */
typedef struct udp_sending {
  udp_registry *registry;
  int32_t slot;
  int64_t serial;
  const uint8_t *data;
  size_t size;
  const char *host;
  int32_t port;
  int no_buffers;
} udp_sending;

static void emela_x_udp_send_again(em_task *task, void *context) {
  udp_sending *w = context;
  int code = emela_x_udp_try_send(w->registry, w->slot, w->serial, w->data, w->size, w->host,
                                  w->port);
  if (code == WAIT || (code == FAILED + ENOBUFS && ++w->no_buffers < 1000)) {
    /* A full queue of the network interface (ENOBUFS) is not seen by waiting for the descriptor:
     * it is writable all the time. */
    em_after(1, task, emela_x_udp_send_again, w);
    return;
  }
  free(w);
  em_complete_int(task, code);
}

static void emela_x_udp_send_dropped(em_task *task, void *context) {
  free(context);
  em_complete_int(task, OK);
}

void emela_x_udp_send_later(void *registry, int32_t slot, int64_t serial, const uint8_t *data,
                            size_t size, const char *host, int32_t port, em_task *task) {
  udp_sending *w = emela_x_udp_alloc(sizeof *w);
  *w = (udp_sending){registry, slot, serial, data, size, host, port, 0};
  em_after(1, task, emela_x_udp_send_again, w);
  em_on_cancel(task, emela_x_udp_send_dropped, w);
}

/* ---- Names ---- */

/* A name being resolved on a thread of its own. The thread says through a pipe that `text` is
 * there, so the task is completed on the runtime's thread only, by the first of the answer and an
 * interruption. The thread and the runtime's side hold it; the last to leave frees it. */
typedef struct udp_lookup {
  char *host;
  bool six;
  _Atomic(char *) text;
  int reading;
  int writing;
  atomic_int users;
} udp_lookup;

static void emela_x_udp_lookup_leave(udp_lookup *l) {
  if (atomic_fetch_sub(&l->users, 1) == 1) {
    free(l->host);
    free(l->text);
    free(l);
  }
}

static char *emela_x_udp_text(const char *kind, const char *text) {
  size_t size = strlen(kind) + 1 + strlen(text) + 1;
  char *out = emela_x_udp_alloc(size);
  snprintf(out, size, "%s|%s", kind, text);
  return out;
}

static void *emela_x_udp_lookup_run(void *context) {
  udp_lookup *l = context;
  struct addrinfo hints;
  struct addrinfo *found = NULL;
  memset(&hints, 0, sizeof hints);
  hints.ai_family = l->six ? AF_UNSPEC : AF_INET;
  hints.ai_socktype = SOCK_DGRAM;
  int e = getaddrinfo(l->host, NULL, &hints, &found);
  if (e == 0) {
    struct sockaddr_storage at;
    char host[HOST_SIZE];
    memset(&at, 0, sizeof at);
    memcpy(&at, found->ai_addr, found->ai_addrlen);
    emela_x_udp_format(&at, host);
    l->text = emela_x_udp_text("found", host);
    freeaddrinfo(found);
  } else if (e == EAI_NONAME
#ifdef EAI_NODATA
             || e == EAI_NODATA
#endif
  ) {
    l->text = emela_x_udp_text("missing", "");
  } else {
    l->text = emela_x_udp_text("failed", e == EAI_AGAIN ? "EAI_AGAIN" : gai_strerror(e));
  }
  /* The other end is closed when the fiber was interrupted: SIGPIPE is ignored by the runtime. */
  while (write(l->writing, "", 1) < 0 && errno == EINTR) {}
  close(l->writing);
  emela_x_udp_lookup_leave(l);
  return NULL;
}

static void emela_x_udp_lookup_ready(em_task *task, void *context) {
  udp_lookup *l = context;
  char *text = l->text;
  l->text = NULL;
  close(l->reading);
  emela_x_udp_lookup_leave(l);
  em_complete_string(task, text);
}

static void emela_x_udp_lookup_dropped(em_task *task, void *context) {
  udp_lookup *l = context;
  close(l->reading);
  emela_x_udp_lookup_leave(l);
  em_complete_string(task, emela_x_udp_text("closed", ""));
}

void emela_x_udp_resolve(void *registry, int32_t slot, int64_t serial, const char *host,
                         em_task *task) {
  udp_socket *s = emela_x_udp_find(registry, slot, serial);
  struct sockaddr_storage at;
  socklen_t size;
  if (s == NULL) {
    em_complete_string(task, emela_x_udp_text("closed", ""));
    return;
  }
  if (emela_x_udp_parse(host, 0, s->six, &at, &size)) {
    char named[HOST_SIZE];
    if (strchr(host, '%') != NULL) {
      emela_x_udp_format(&at, named);
      host = named;
    }
    em_complete_string(task, emela_x_udp_text("found", host));
    return;
  }
  if (strpbrk(host, ":%") != NULL) {
    em_complete_string(task, emela_x_udp_text("missing", ""));
    return;
  }
  int ends[2];
  if (pipe(ends) != 0) {
    em_complete_string(task, emela_x_udp_text("failed", "EMFILE"));
    return;
  }
  if (fcntl(ends[0], F_SETFD, FD_CLOEXEC) < 0 || fcntl(ends[1], F_SETFD, FD_CLOEXEC) < 0) {
    close(ends[0]);
    close(ends[1]);
    em_complete_string(task, emela_x_udp_text("failed", "fcntl"));
    return;
  }
  udp_lookup *l = emela_x_udp_alloc(sizeof *l);
  atomic_init(&l->text, NULL);
  l->host = strdup(host);
  l->six = s->six;
  l->reading = ends[0];
  l->writing = ends[1];
  atomic_init(&l->users, 2);
  pthread_attr_t detached;
  pthread_t thread;
  pthread_attr_init(&detached);
  pthread_attr_setdetachstate(&detached, PTHREAD_CREATE_DETACHED);
  int failed = pthread_create(&thread, &detached, emela_x_udp_lookup_run, l);
  pthread_attr_destroy(&detached);
  if (failed != 0) {
    close(l->writing);
    emela_x_udp_lookup_leave(l);
    close(l->reading);
    emela_x_udp_lookup_leave(l);
    em_complete_string(task, emela_x_udp_text("failed", "no thread"));
    return;
  }
  em_on_readable(l->reading, task, emela_x_udp_lookup_ready, l);
  em_on_cancel(task, emela_x_udp_lookup_dropped, l);
}

/* ---- Losses ---- */

int32_t emela_x_udp_lost(void *registry, int32_t slot, int64_t serial) {
  udp_socket *s = emela_x_udp_find(registry, slot, serial);
  if (s == NULL) return -1;
#if defined(__linux__) && defined(SO_MEMINFO)
  /* The ninth number of SO_MEMINFO is SK_MEMINFO_DROPS. */
  uint32_t numbers[9] = {0};
  socklen_t size = sizeof numbers;
  if (getsockopt(s->fd, SOL_SOCKET, SO_MEMINFO, numbers, &size) == 0 && size >= sizeof numbers) {
    /* A smaller count means the kernel counter wrapped between reads. */
    uint32_t count = numbers[8];
    s->dropped = count >= INT32_MAX || count < (uint32_t)s->dropped ? INT32_MAX : (int32_t)count;
    return s->dropped;
  }
#endif
  return -2;
}

bool emela_x_udp_counts_losses(void) {
#if defined(__linux__) && defined(SO_MEMINFO)
  return true;
#else
  return false;
#endif
}

/* ---- Closing ---- */

void emela_x_udp_close(void *registry, int32_t slot, int64_t serial) {
  udp_registry *r = registry;
  udp_socket *s = emela_x_udp_find(r, slot, serial);
  if (s != NULL) emela_x_udp_shut(r, s);
}
