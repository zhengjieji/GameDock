// MIT. Linux x86-64 fixture for the PokerLab test subprocess only.
// Use a fixed UTC instant for CLOCK_REALTIME. Kernel timers, monotonic
// deadlines, WebSocket traffic, the test client and the host clock remain live.
#define _GNU_SOURCE
#include <time.h>
#include <fcntl.h>
#include <stdlib.h>
#include <stdint.h>
#include <sys/syscall.h>
#include <unistd.h>
int clock_gettime(clockid_t id, struct timespec *out) {
    if (id==CLOCK_REALTIME) {
        const char *file=getenv("RR_TEST_INSTANT");
        if (file) {
            int f=open(file,O_RDONLY|O_CLOEXEC);
            int64_t seconds=0;
            if(f<0 || read(f,&seconds,sizeof(seconds))!=(ssize_t)sizeof(seconds)) _exit(76);
            close(f);
            out->tv_sec=seconds;
            out->tv_nsec=0;
            return 0;
        }
    }
    return (int)syscall(SYS_clock_gettime,id,out);
}
