#include <libproc.h>
#include <sys/resource.h>
#include <stdio.h>
#include <stdlib.h>
#include <errno.h>

// Read kernel ledgers for only the Electron PIDs supplied by app.getAppMetrics.
// This observer process is never included in app totals.
int main(int argc, char **argv) {
  printf("[");
  for (int i = 1; i < argc; i++) {
    int pid = atoi(argv[i]);
    struct rusage_info_v4 usage = {0};
    if (proc_pid_rusage(pid, RUSAGE_INFO_V4, (rusage_info_t *)&usage) != 0) {
      fprintf(stderr, "proc_pid_rusage(%d): errno %d\n", pid, errno);
      return 1;
    }
    printf("%s{\"pid\":%d,\"physicalFootprintBytes\":%llu,\"residentBytes\":%llu}",
      i == 1 ? "" : ",", pid,
      (unsigned long long)usage.ri_phys_footprint,
      (unsigned long long)usage.ri_resident_size);
  }
  printf("]\n");
  return 0;
}
