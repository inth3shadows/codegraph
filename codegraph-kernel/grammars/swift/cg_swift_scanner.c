/*
 * The Swift external scanner as the native kernel compiles it: scanner.c,
 * unchanged (the bytes the shipped wasm is built from), with the
 * wide-character functions it calls answering as the wasm runtime's do
 * (../cfml/cg_wctype.h). A platform's C library calls letters outside ASCII no
 * letters, which made `isÉtat(b())` at the start of a line a cast of the line
 * above. Native build only.
 */
#include "../cfml/cg_wctype.h"
#include "scanner.c"
