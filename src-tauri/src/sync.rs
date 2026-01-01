use std::sync::Mutex;

// Lock a session field, tolerating a POISONED mutex (a prior panic while a guard was held) by
// recovering the guard rather than cascading into a whole-process abort. Each guarded value is an
// Option<String> that is only ever fully written or fully cleared, so a recovered guard is always
// consistent — the poison is benign here.
pub(crate) fn lock_field<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod tests;
