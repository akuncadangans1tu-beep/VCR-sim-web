/*
 * abi_stubs.cpp — supplementary C++ ABI pieces for the wasm32-wasi build.
 *
 * Zig's prebuilt libcxxabi is linked without the exception-handling
 * implementation (cxa_exception.cpp / cxa_personality.cpp are excluded),
 * and its wasm libunwind provides no _Unwind_RaiseException, so real
 * Itanium EH unwinding is unavailable in this runtime.
 *
 * That is acceptable for this engine: it never throws deliberately (the
 * only throw sites reachable at runtime are failure paths inside the
 * standard library, e.g. std::bad_alloc from operator new on OOM — where
 * aborting is the only sane outcome anyway). So __cxa_allocate_exception
 * is plain malloc and __cxa_throw aborts. Catch landing pads compile and
 * link (the begin/end-catch helpers come from Zig's archives) but are
 * unreachable because no throw ever unwinds.
 */
#include <cstddef>
#include <cstdlib>

extern "C" {

void* __cxa_allocate_exception(std::size_t thrown_size) {
    return std::malloc(thrown_size);
}

void __cxa_free_exception(void* thrown_exception) {
    std::free(thrown_exception);
}

__attribute__((noreturn)) void __cxa_throw(void*, void*, void (*)(void*)) {
    std::abort();
}

__attribute__((noreturn)) void __cxa_rethrow() {
    std::abort();
}

/* Single-threaded engine: thread-exit callbacks are not needed. */
int __cxa_thread_atexit(void (*)(void*), void*, void*) { return 0; }

} // extern "C"
