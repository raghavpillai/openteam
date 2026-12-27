#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/capability.h>
#include <linux/magic.h>
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <sys/sysinfo.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <unistd.h>

static void die(const char *message) { perror(message); exit(1); }
static void write_limit(const char *path, unsigned long long value) {
  FILE *f = fopen(path, "w");
  if (!f) die(path);
  if (fprintf(f, "%llu\n", value) < 0 || fclose(f)) die(path);
}

// The computer cannot write its own ceiling: the kernel refuses writes to a cgroup
// namespace's root from inside it. Settings reach this helper through a file instead.
#define REQUEST "/run/openteam-memory-ceiling"

/** The ceiling the computer asks for: bytes, "max" for all it may have, 0 for no valid request. */
static unsigned long long requested_ceiling(unsigned long long most) {
  char text[32] = "";
  struct stat info;
  int fd = open(REQUEST, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
  if (fd < 0) return 0;
  ssize_t length = fstat(fd, &info) || !S_ISREG(info.st_mode) || info.st_uid != 0 ? -1 : read(fd, text, sizeof text - 1);
  close(fd);
  if (length <= 0) return 0;
  if (strcmp(text, "max\n") == 0) return most;
  char *end;
  unsigned long long value = strtoull(text, &end, 10);
  if (end == text || strcmp(end, "\n") != 0 || value < 64 * 1024 * 1024) return 0;
  return value < most ? value : most;
}

/** The budget this helper published earlier in this same boot of the computer, or 0. */
static unsigned long long published_budget(unsigned long long namespace, unsigned long long starttime) {
  unsigned long long budget = 0, marked_namespace = 0, marked_starttime = 0;
  struct stat info;
  int fd = open("/tmp/openteam-memory-ready", O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
  if (fd < 0) return 0;
  FILE *f = fstat(fd, &info) || !S_ISREG(info.st_mode) || info.st_uid != 0 ? NULL : fdopen(fd, "r");
  if (!f) { close(fd); return 0; }
  int fields = fscanf(f, "%llu %llu %llu", &budget, &marked_namespace, &marked_starttime);
  fclose(f);
  return fields == 3 && marked_namespace == namespace && marked_starttime == starttime ? budget : 0;
}

static int contains_init(const char *path) {
  FILE *f = fopen(path, "r");
  if (!f) return 0;
  long pid; int found = 0;
  while (fscanf(f, "%ld", &pid) == 1) if (pid == 1) found = 1;
  fclose(f); return found;
}

static unsigned long long init_starttime(void) {
  FILE *f = fopen("/proc/1/stat", "r");
  char line[4096];
  if (!f || !fgets(line, sizeof line, f)) die("computer start time");
  fclose(f);
  // comm (field 2) may contain spaces or parentheses. Start after its final ')'.
  char *field = strrchr(line, ')');
  if (field && field[1] == ' ') {
    field += 2;
    for (int number = 3; number < 22 && field; number++) {
      field = strchr(field, ' ');
      if (field) field++;
    }
    if (field) {
      char *end;
      unsigned long long value = strtoull(field, &end, 10);
      if (value && end != field && (*end == ' ' || *end == '\n')) return value;
    }
  }
  fputs("Invalid computer start time\n", stderr); exit(1);
}

int main(void) {
  // This helper shares ONLY the computer's PID namespace. No host PID namespace,
  // Docker socket, host mounts, credentials, network or persistent privilege.
  if (getpid() == 1) { fputs("Expected the computer PID namespace\n", stderr); return 1; }
  int fd = open("/proc/1/ns/mnt", O_RDONLY | O_CLOEXEC);
  struct stat namespace;
  if (fd < 0 || fstat(fd, &namespace) || setns(fd, CLONE_NEWNS)) die("computer mount namespace");
  close(fd);
  unsigned long long starttime = init_starttime();
  struct statfs fs;
  if (statfs("/sys/fs/cgroup", &fs) || fs.f_type != CGROUP2_SUPER_MAGIC ||
      (!contains_init("/sys/fs/cgroup/cgroup.procs") && !contains_init("/sys/fs/cgroup/supervisor/cgroup.procs"))) {
    fputs("Refusing cgroup mount that is not rooted at this computer\n", stderr); return 1;
  }
  if (mount(NULL, "/sys/fs/cgroup", NULL, MS_REMOUNT | MS_NOSUID | MS_NODEV | MS_NOEXEC, NULL)) die("writable private cgroup mount");
  // Bound the whole computer, including shared Bun and every desktop: three quarters
  // of the host's memory. A Docker limit, where an install sets one, remains an upper bound.
  struct sysinfo info;
  if (sysinfo(&info)) die("sysinfo");
  unsigned long long budget = ((unsigned long long)info.totalram * info.mem_unit / 4 * 3) / (1024 * 1024) * (1024 * 1024);
  FILE *f = fopen("/sys/fs/cgroup/memory.max", "r");
  char limit[64];
  if (!f || !fgets(limit, sizeof limit, f)) die("memory.max");
  fclose(f);
  // A helper restarted under a running computer finds in memory.max the ceiling it set itself,
  // perhaps one lowered in Settings, not Docker's limit. Taken for the budget, that ceiling could
  // never be raised again. The budget it published this boot still stands, and so does the request.
  unsigned long long published = published_budget((unsigned long long)namespace.st_ino, starttime);
  unsigned long long configured = published ? published : strncmp(limit, "max", 3) == 0 ? budget : strtoull(limit, NULL, 10);
  if (!configured || budget < 64 * 1024 * 1024) { fputs("Invalid memory budget\n", stderr); return 1; }
  if (configured < budget) budget = configured;
  // A request left by the computer's last run is not this one's.
  if (!published && unlink(REQUEST) && errno != ENOENT) die(REQUEST);
  write_limit("/sys/fs/cgroup/memory.max", budget);
  write_limit("/sys/fs/cgroup/memory.swap.max", 0);
  fprintf(stdout, "Computer memory ceiling: %llu bytes; swap disabled\n", budget);
  fflush(stdout);
  // Drop all effective/permitted/inheritable capabilities before waiting.
  // no_new_privs prevents recovering bounding-set capabilities by exec as root.
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)) die("no_new_privs");
  struct __user_cap_header_struct header = { _LINUX_CAPABILITY_VERSION_3, 0 };
  struct __user_cap_data_struct data[2] = {{0}, {0}};
  if (syscall(SYS_capset, &header, data)) die("drop capabilities");
  // Publish readiness only after both limits and privilege dropping succeed.
  // /tmp survives a normal Docker restart. Bind the marker to the mount
  // namespace we entered and PID 1's start time. Namespace inodes can be reused
  // immediately after shutdown; neither identity alone proves a fresh boot.
  char ready[] = "/tmp/openteam-memory-ready-XXXXXX";
  int ready_fd = mkstemp(ready);
  if (ready_fd < 0) die("memory readiness");
  if (dprintf(ready_fd, "%llu %llu %llu\n", budget, (unsigned long long)namespace.st_ino, starttime) < 0 || close(ready_fd) || rename(ready, "/tmp/openteam-memory-ready")) die("memory readiness");
  // The kernel kills namespace members when the computer's PID 1 exits.
  // Compose restarts this helper into the restarted computer's new namespace.
  // Until then, follow the ceiling the computer asks for, never above this boot's budget.
  // Root owns memory.max, so the write needs none of the capabilities dropped above.
  for (unsigned long long applied = budget, refused = 0;;) {
    sleep(1);
    unsigned long long next = requested_ceiling(budget);
    if (!next || next == applied || next == refused) continue;
    FILE *max = fopen("/sys/fs/cgroup/memory.max", "w");
    int failed = !max || fprintf(max, "%llu\n", next) < 0;
    if (max && fclose(max)) failed = 1;
    // Said once: the computer sees the ceiling it still has and carries on with it.
    if (failed) { perror("memory.max"); refused = next; continue; }
    fprintf(stdout, "Computer memory ceiling: %llu bytes (was %llu)\n", next, applied);
    fflush(stdout);
    applied = next; refused = 0;
  }
}
