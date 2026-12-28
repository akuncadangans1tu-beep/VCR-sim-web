/*
 * vcr_threads.h — single-threaded std::threading compatibility layer for the
 * WASM build.
 *
 * Zig's bundled libc++ for wasm32-wasi is configured without threads
 * (_LIBCPP_HAS_NO_THREADS): <mutex> only defines std::once_flag, <future>
 * and <thread> are hard errors, and the threaded implementations are absent
 * from the prebuilt library. The engine only ever runs on one thread in the
 * browser, so this header skips libc++'s <future>/<thread>/<condition_variable>
 * (pre-defining their include guards), pulls in <mutex> for std::once_flag,
 * and provides minimal, semantics-preserving replacements for everything
 * else the engine uses:
 *
 *   std::mutex, lock_guard, unique_lock, condition_variable,
 *   std::future, promise, shared_future, packaged_task, async,
 *   std::launch, std::call_once
 *
 * It is force-included via -include for the WASM build only; the Android
 * build (CMake) never sees it and keeps using the real libc++ pthreads.
 */
#ifndef VCR_THREADS_H
#define VCR_THREADS_H

/* --- skip libc++'s <future> / <thread> / <condition_variable> entirely
      (they are #errors or depend on the threaded library). <mutex> is NOT
      skipped: it still provides std::once_flag even in no-threads mode. */
#ifndef _LIBCPP_HAS_NO_THREADS
#  define _LIBCPP_HAS_NO_THREADS 1
#endif
#ifndef _LIBCPP_FUTURE
#  define _LIBCPP_FUTURE 1
#endif
#ifndef _LIBCPP_THREAD
#  define _LIBCPP_THREAD 1
#endif
#ifndef _LIBCPP_CONDITION_VARIABLE
#  define _LIBCPP_CONDITION_VARIABLE 1
#endif
#ifndef _LIBCPP___MUTEX_MUTEX_H
#  define _LIBCPP___MUTEX_MUTEX_H 1
#endif
#ifndef _LIBCPP___MUTEX_LOCK_GUARD_H
#  define _LIBCPP___MUTEX_LOCK_GUARD_H 1
#endif
#ifndef _LIBCPP___MUTEX_UNIQUE_LOCK_H
#  define _LIBCPP___MUTEX_UNIQUE_LOCK_H 1
#endif
#ifndef _LIBCPP___MUTEX_TAG_TYPES_H
#  define _LIBCPP___MUTEX_TAG_TYPES_H 1
#endif

#include <chrono>
#include <cstddef>
#include <exception>
#include <functional>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <type_traits>
#include <utility>

_LIBCPP_BEGIN_NAMESPACE_STD

/* ---------------------------------------------------------------- mutex */
class mutex {
public:
    mutex() = default;
    ~mutex() = default;
    mutex(const mutex&) = delete;
    mutex& operator=(const mutex&) = delete;

    void lock() {}
    void unlock() {}
    bool try_lock() { return true; }
};

/* std::once_flag and std::call_once come from libc++'s <mutex>, which
   still provides them in no-threads mode. */

/* Zig's bundled libcxxabi sources are C++26-era and reference
   std::unexpected_handler / std::get_unexpected; provide a C++17 shim so
   the exception-handling sources (cxa_exception.cpp, cxa_personality.cpp)
   compiled from Zig's tree build cleanly. */
using unexpected_handler = void (*)();
inline unexpected_handler get_unexpected() _NOEXCEPT { return nullptr; }
inline void set_unexpected(unexpected_handler) _NOEXCEPT {}

/* ------------------------------------------------------------ locking */
template <class Mutex>
class lock_guard {
public:
    explicit lock_guard(Mutex& m) : m_(m) { m_.lock(); }
    ~lock_guard() { m_.unlock(); }
    lock_guard(const lock_guard&) = delete;
    lock_guard& operator=(const lock_guard&) = delete;

private:
    Mutex& m_;
};

template <class Mutex>
class unique_lock {
public:
    unique_lock() = default;
    explicit unique_lock(Mutex& m) : m_(m), owns(true) { m_.lock(); }
    ~unique_lock() { if (owns) m_.unlock(); }
    unique_lock(const unique_lock&) = delete;
    unique_lock& operator=(const unique_lock&) = delete;

    void lock() { if (!owns) { m_.lock(); owns = true; } }
    void unlock() { if (owns) { m_.unlock(); owns = false; } }
    bool owns_lock() const { return owns; }
    bool try_lock() { if (!owns && m_.try_lock()) { owns = true; return true; } return false; }

private:
    Mutex& m_;
    bool owns = false;
};

class condition_variable {
public:
    condition_variable() = default;
    ~condition_variable() = default;
    condition_variable(const condition_variable&) = delete;
    condition_variable& operator=(const condition_variable&) = delete;

    /* single thread: waiting is a no-op */
    template <class Lock>
    void wait(Lock&) {}
    template <class Lock, class Rep, class Period>
    void wait_for(Lock&, const std::chrono::duration<Rep, Period>&) {}
    void notify_one() {}
    void notify_all() {}
};

/* --------------------------------------------------------------- future */
namespace __vcr_detail {
template <class T>
struct future_state {
    T value{};
    bool ready = false;
    std::exception_ptr exc;
};
} // namespace __vcr_detail

class future_error : public std::logic_error {
public:
    explicit future_error(int) : std::logic_error("future error") {}
};

template <class T>
class shared_future;

template <class T>
class future {
public:
    future() = default;
    explicit future(std::shared_ptr<__vcr_detail::future_state<T>> s) : s_(std::move(s)) {}

    bool valid() const { return s_ != nullptr; }

    /* single-threaded: state is ready as soon as it exists */
    void wait() {}

    T get() {
        if (!s_ || !s_->ready) throw future_error(1);
        if (s_->exc) {
            std::exception_ptr e = s_->exc;
            s_.reset();
            std::rethrow_exception(e);
        }
        T v = std::move(s_->value);
        s_.reset();
        return v;
    }

    shared_future<T> share() { return shared_future<T>(s_); }

private:
    std::shared_ptr<__vcr_detail::future_state<T>> s_;
};

template <class T>
class shared_future {
public:
    shared_future() = default;
    explicit shared_future(const std::shared_ptr<__vcr_detail::future_state<T>>& s) : s_(s) {}

    bool valid() const { return s_ != nullptr; }
    const T& get() const {
        if (!s_ || !s_->ready) throw future_error(1);
        return s_->value;
    }

private:
    std::shared_ptr<__vcr_detail::future_state<T>> s_;
};

template <class T>
class promise {
public:
    promise() : s_(std::make_shared<__vcr_detail::future_state<T>>()) {}

    future<T> get_future() { return future<T>(s_); }

    void set_value(T v) {
        s_->value = std::move(v);
        s_->ready = true;
    }
    void set_exception(std::exception_ptr e) {
        s_->exc = e;
        s_->ready = true;
    }

private:
    std::shared_ptr<__vcr_detail::future_state<T>> s_;
};

template <class F>
class packaged_task;

template <class R, class... Args>
class packaged_task<R(Args...)> {
public:
    explicit packaged_task(std::function<R(Args...)> f) : f_(std::move(f)), s_(std::make_shared<__vcr_detail::future_state<R>>()) {}

    future<R> get_future() { return future<R>(s_); }

    void operator()(Args... args) {
        if (!s_->ready) {
            s_->value = f_(std::forward<Args>(args)...);
            s_->ready = true;
        }
    }

private:
    std::function<R(Args...)> f_;
    std::shared_ptr<__vcr_detail::future_state<R>> s_;
};

enum class launch { deferred, async };

template <class F, class... Args>
auto async(launch, F&& f, Args&&... args)
    -> future<decltype(std::forward<F>(f)(std::forward<Args>(args)...))> {
    using R = decltype(std::forward<F>(f)(std::forward<Args>(args)...));
    auto st = std::make_shared<__vcr_detail::future_state<R>>();
    try {
        st->value = std::forward<F>(f)(std::forward<Args>(args)...);
    } catch (...) {
        st->exc = std::current_exception();
    }
    st->ready = true;
    return future<R>(st);
}

_LIBCPP_END_NAMESPACE_STD

#endif // VCR_THREADS_H
