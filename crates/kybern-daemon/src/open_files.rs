//! Keeps the daemon clear of its open-file limit. A daemon that reaches it accepts connections and
//! drops them at once, and cannot read a logo or start an agent, until it is restarted.
//!
//! Two things took it there on macOS, where launchd gives a process 256 files: the limit itself, and
//! connections whose other end went to sleep or changed network. Such an end never says goodbye, and
//! axum has no idle limit for HTTP connections, so each one kept its file for as long as the daemon ran.

use std::time::Duration;

use tokio::net::TcpStream;

/// Enough for hundreds of clients, agents and terminals. macOS refuses more than this (`OPEN_MAX`)
/// when the hard limit is "unlimited".
#[cfg(unix)]
const WANTED: libc::rlim_t = 10_240;

/// A connection that is silent this long is asked whether its other end is still there...
const KEEPALIVE_IDLE: Duration = Duration::from_secs(120);
/// ...this often...
const KEEPALIVE_EVERY: Duration = Duration::from_secs(30);
/// ...and closed after this many questions without an answer: five minutes in all, so a phone that
/// loses its signal for a moment keeps its connection.
const KEEPALIVE_TRIES: u32 = 6;

/// The soft limit to set, or `None` when the current one is enough or the hard limit allows no more.
#[cfg(unix)]
fn raised(soft: libc::rlim_t, hard: libc::rlim_t) -> Option<libc::rlim_t> {
    let target = WANTED.min(hard);
    (target > soft).then_some(target)
}

/// Raise the soft open-file limit of this process, and so of the agents and terminals it starts.
#[cfg(unix)]
pub fn raise_limit() {
    let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    // SAFETY: `limit` is a valid `rlimit` that outlives the call.
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } != 0 {
        tracing::warn!(error = %std::io::Error::last_os_error(), "could not read the open-file limit");
        return;
    }
    let before = limit.rlim_cur;
    let Some(target) = raised(before, limit.rlim_max) else { return };
    limit.rlim_cur = target;
    // SAFETY: `limit` is a valid `rlimit`; the hard limit is unchanged.
    if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) } != 0 {
        tracing::warn!(error = %std::io::Error::last_os_error(), before, target, "could not raise the open-file limit");
        return;
    }
    tracing::info!(before, now = target, "raised the open-file limit");
}

/// Windows has no such limit on sockets and handles.
#[cfg(not(unix))]
pub fn raise_limit() {}

/// Options for every connection a listener accepts: small writes go out at once (previews, relayed
/// pages and session frames are latency-bound), and the system closes it once the other end is gone.
pub fn tune_accepted(socket: &mut TcpStream) {
    let _ = socket.set_nodelay(true);
    let keepalive = socket2::TcpKeepalive::new().with_time(KEEPALIVE_IDLE).with_interval(KEEPALIVE_EVERY).with_retries(KEEPALIVE_TRIES);
    if let Err(error) = socket2::SockRef::from(&*socket).set_tcp_keepalive(&keepalive) {
        tracing::debug!(%error, "could not turn on keepalive for a connection");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn the_limit_only_goes_up_and_never_past_the_hard_one() {
        // launchd's default: 256 soft, unlimited hard.
        assert_eq!(raised(256, libc::RLIM_INFINITY), Some(WANTED));
        assert_eq!(raised(1024, 524_288), Some(WANTED));
        assert_eq!(raised(256, 4096), Some(4096));
        assert_eq!(raised(4096, 4096), None);
        assert_eq!(raised(65_536, libc::RLIM_INFINITY), None);
        assert_eq!(raised(libc::RLIM_INFINITY, libc::RLIM_INFINITY), None);
    }

    #[tokio::test]
    async fn accepted_connections_notice_a_peer_that_is_gone() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let _client = TcpStream::connect(listener.local_addr().unwrap()).await.unwrap();
        let (mut accepted, _) = listener.accept().await.unwrap();
        assert!(!socket2::SockRef::from(&accepted).keepalive().unwrap());
        tune_accepted(&mut accepted);
        assert!(accepted.nodelay().unwrap());
        let socket = socket2::SockRef::from(&accepted);
        assert!(socket.keepalive().unwrap());
        #[cfg(unix)]
        {
            assert_eq!(socket.tcp_keepalive_time().unwrap(), KEEPALIVE_IDLE);
            assert_eq!(socket.tcp_keepalive_interval().unwrap(), KEEPALIVE_EVERY);
            assert_eq!(socket.tcp_keepalive_retries().unwrap(), KEEPALIVE_TRIES);
        }
    }
}
