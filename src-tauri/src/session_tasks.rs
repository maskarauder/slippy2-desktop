use futures::FutureExt;
use std::{collections::HashMap, future::Future, panic::AssertUnwindSafe};
use tokio::{sync::Mutex, task::JoinHandle};

/// Surface an unexpected reader panic without logging its potentially sensitive
/// payload. Cancellation still drops this future and its transport normally.
pub async fn guard_reader(reader: impl Future<Output = ()>) -> Result<(), ()> {
	AssertUnwindSafe(reader)
		.catch_unwind()
		.await
		.map_err(|_| ())
}

const MAX_CONCURRENT_ACCOUNTS: usize = 64;

#[derive(Default)]
pub struct SessionTasks {
	tasks: Mutex<HashMap<String, (String, JoinHandle<()>)>>,
}
impl SessionTasks {
	pub async fn replace(
		&self,
		account: String,
		session: String,
		spawn: impl FnOnce() -> JoinHandle<()>,
	) {
		let mut tasks = self.tasks.lock().await;
		tasks.retain(|_, (_, handle)| !handle.is_finished());
		if let Some((_, old)) = tasks.remove(&account) {
			old.abort();
		}
		if tasks.len() >= MAX_CONCURRENT_ACCOUNTS {
			if let Some(evict) = tasks.keys().next().cloned() {
				if let Some((_, old)) = tasks.remove(&evict) {
					old.abort();
				}
			}
		}
		tasks.insert(account, (session, spawn()));
	}
	pub async fn stop(&self, account: &str, session: &str) {
		let mut tasks = self.tasks.lock().await;
		tasks.retain(|_, (_, handle)| !handle.is_finished());
		if tasks.get(account).is_some_and(|(id, _)| id == session) {
			if let Some((_, task)) = tasks.remove(account) {
				task.abort();
			}
		}
	}
	pub async fn finish(&self, account: &str, session: &str) {
		let mut tasks = self.tasks.lock().await;
		if tasks.get(account).is_some_and(|(id, _)| id == session) {
			tasks.remove(account);
		}
	}
}
impl Drop for SessionTasks {
	fn drop(&mut self) {
		for (_, task) in self.tasks.get_mut().values() {
			task.abort();
		}
	}
}
#[cfg(test)]
mod tests {
	use super::*;
	#[tokio::test]
	async fn reader_panics_are_reported_but_normal_completion_is_preserved() {
		assert_eq!(guard_reader(async {}).await, Ok(()));
		assert_eq!(
			guard_reader(async { panic!("synthetic panic") }).await,
			Err(())
		);
	}

	#[tokio::test]
	async fn aborting_guarded_reader_cancels_instead_of_reporting_a_panic() {
		let task = tokio::spawn(guard_reader(std::future::pending::<()>()));
		task.abort();
		assert!(task.await.unwrap_err().is_cancelled());
	}

	#[tokio::test]
	async fn replacement_and_stale_stop_keep_only_current_session() {
		let tasks = SessionTasks::default();
		let old = tokio::spawn(std::future::pending::<()>());
		let old_abort = old.abort_handle();
		tasks.replace("account".into(), "old".into(), || old).await;
		let current = tokio::spawn(std::future::pending::<()>());
		let current_abort = current.abort_handle();
		tasks
			.replace("account".into(), "current".into(), || current)
			.await;
		tokio::task::yield_now().await;
		assert!(old_abort.is_finished());
		tasks.stop("account", "old").await;
		assert!(!current_abort.is_finished());
		tasks.stop("account", "current").await;
		tokio::task::yield_now().await;
		assert!(current_abort.is_finished());
		assert!(tasks.tasks.lock().await.is_empty());
	}

	#[tokio::test]
	async fn finish_clears_completed_session_and_cap_bounds_accounts() {
		let tasks = SessionTasks::default();
		tasks
			.replace("a".into(), "s1".into(), || tokio::spawn(async {}))
			.await;
		tasks.finish("a", "wrong").await;
		assert_eq!(tasks.tasks.lock().await.len(), 1);
		tasks.finish("a", "s1").await;
		assert_eq!(tasks.tasks.lock().await.len(), 0);

		for idx in 0..(MAX_CONCURRENT_ACCOUNTS + 8) {
			tasks
				.replace(format!("acc-{idx}"), "s".into(), || {
					tokio::spawn(std::future::pending::<()>())
				})
				.await;
		}
		assert!(tasks.tasks.lock().await.len() <= MAX_CONCURRENT_ACCOUNTS);
	}
}
