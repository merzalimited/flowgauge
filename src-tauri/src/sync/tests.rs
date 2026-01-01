use super::*;

#[test]
fn lock_field_recovers_a_poisoned_mutex() {
    let m = Mutex::new(Some("x".to_string()));
    assert_eq!(lock_field(&m).as_deref(), Some("x")); // normal lock works
                                                      // Poison it: panic while a guard is held (the panic print below is INTENTIONAL).
    let poisoned = Mutex::new(0u32);
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _g = poisoned.lock().unwrap();
        panic!("intentional: poisoning the mutex");
    }));
    assert!(poisoned.lock().is_err(), "mutex should now be poisoned");
    // lock_field recovers the guard instead of panicking/aborting.
    *lock_field(&poisoned) = 5;
    assert_eq!(*lock_field(&poisoned), 5);
}
