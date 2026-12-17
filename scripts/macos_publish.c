// Keep the macOS no-overwrite operation out of the long-running Python process.
// Return Darwin errno to the caller. Never fall back to replacing a destination.
#include <errno.h>
#include <stdio.h>

int main(int argc, char **argv) {
    if (argc != 3) return EINVAL;
    if (renamex_np(argv[1], argv[2], RENAME_EXCL) == 0) return 0;
    return errno;
}
