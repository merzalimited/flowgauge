use std::sync::MutexGuard;

// A sign-in's session slot and the authentication epoch beside it, behind that sign-in's one mutex.
pub(crate) trait EpochCell {
    type Session;
    // Both fields in one borrow: the commit compares one and writes the other.
    fn slot_and_epoch(&mut self) -> (&mut Option<Self::Session>, &mut u64);
}

// Every caller commits while holding the session lock, so the guard is a cell too.
impl<T: EpochCell> EpochCell for MutexGuard<'_, T> {
    type Session = T::Session;
    fn slot_and_epoch(&mut self) -> (&mut Option<T::Session>, &mut u64) {
        T::slot_and_epoch(self)
    }
}

// The latest sign-in attempt wins: install `session` only while `mine`, the epoch the attempt was
// stamped with, is still current. A disconnect, a cancel or a newer attempt moved it, so a stale
// commit is refused, changes nothing and drops its credential here. The caller holds the session
// lock with no .await between the check and the write. The install bumps the epoch too: `mine` was
// stamped while the previous credential was in force, so it must not also name this one (the Jira
// changelog cache keys on it). The attempt-time stamp stays beside this bump; it is what lets the
// newer of two concurrent attempts win.
pub(crate) fn commit_if_current<C: EpochCell>(
    cell: &mut C,
    mine: u64,
    session: C::Session,
) -> Result<(), String> {
    let (current, epoch) = cell.slot_and_epoch();
    if *epoch != mine {
        return Err("superseded".into());
    }
    *current = Some(session);
    *epoch += 1;
    Ok(())
}
