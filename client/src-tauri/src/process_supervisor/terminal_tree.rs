use std::{
    io, thread,
    time::{Duration, Instant},
};

const REAP_TIMEOUT: Duration = Duration::from_secs(2);
const REAP_INTERVAL: Duration = Duration::from_millis(25);

/// The PTY shell and the jobs launched in its terminal session.
/// `stop` must run before the Unix leader is reaped so its session id remains reserved.
pub(crate) struct TerminalTree {
    #[cfg(unix)]
    leader: libc::pid_t,
    #[cfg(windows)]
    job: super::windows_job::Job,
}

impl TerminalTree {
    pub(crate) fn attach(pid: u32) -> io::Result<Self> {
        #[cfg(unix)]
        {
            let leader = libc::pid_t::try_from(pid).map_err(io::Error::other)?;
            // portable-pty calls setsid before exec. Never send signals for an unowned session.
            if leader <= 1
                || unsafe { libc::getsid(leader) } != leader
                || unsafe { libc::getsid(0) } == leader
            {
                return Err(io::Error::other("终端未建立独立进程会话"));
            }
            Ok(Self { leader })
        }
        #[cfg(windows)]
        {
            use windows_sys::Win32::{
                Foundation::CloseHandle,
                System::Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE},
            };
            let job = super::windows_job::Job::new_child()?;
            let handle = unsafe { OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid) };
            if handle.is_null() {
                return Err(io::Error::last_os_error());
            }
            let assigned = job.assign(handle);
            unsafe { CloseHandle(handle) };
            assigned?;
            Ok(Self { job })
        }
    }

    pub(crate) fn leader_exited(&self, is_alive: impl FnOnce() -> bool) -> io::Result<bool> {
        #[cfg(unix)]
        {
            let _ = is_alive;
            let mut status = std::mem::MaybeUninit::<libc::siginfo_t>::zeroed();
            // Observe the exit without reaping the process and releasing the session id.
            let result = unsafe {
                libc::waitid(
                    libc::P_PID,
                    self.leader as libc::id_t,
                    status.as_mut_ptr(),
                    libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
                )
            };
            if result != 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(unsafe { status.assume_init().si_pid() } != 0)
        }
        #[cfg(windows)]
        {
            Ok(!is_alive())
        }
    }

    pub(crate) fn has_running_commands(&self) -> io::Result<bool> {
        #[cfg(unix)]
        {
            Ok(self.members()?.into_iter().any(|pid| pid != self.leader))
        }
        #[cfg(windows)]
        {
            Ok(self.job.active_process_count()? > 1)
        }
    }

    pub(crate) fn stop(&self) -> io::Result<()> {
        let deadline = Instant::now() + REAP_TIMEOUT;
        #[cfg(unix)]
        {
            let initial = self.members()?;
            if initial.is_empty() {
                return Ok(());
            }
            self.signal(&initial, libc::SIGHUP)?;
            thread::sleep(Duration::from_millis(120));
            loop {
                let members = self.members()?;
                if members.is_empty() {
                    return Ok(());
                }
                if Instant::now() >= deadline {
                    break;
                }
                self.signal(&members, libc::SIGKILL)?;
                thread::sleep(REAP_INTERVAL);
            }
        }
        #[cfg(windows)]
        {
            if self.job.has_processes()? {
                self.job.terminate()?;
            }
            while Instant::now() < deadline {
                if !self.job.has_processes()? {
                    return Ok(());
                }
                thread::sleep(REAP_INTERVAL);
            }
        }
        Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "终端进程尚未退出，请重试",
        ))
    }

    #[cfg(unix)]
    pub(crate) fn members(&self) -> io::Result<Vec<libc::pid_t>> {
        Ok(process_ids()?
            .into_iter()
            .filter(|&pid| pid > 1 && unsafe { libc::getsid(pid) } == self.leader && is_live(pid))
            .collect())
    }

    #[cfg(unix)]
    fn signal(&self, members: &[libc::pid_t], signal: libc::c_int) -> io::Result<()> {
        for &pid in members {
            // Interactive jobs may each lead a separate process group. Signal
            // only processes still in the owned session, never the app's group.
            if unsafe { libc::getsid(pid) } != self.leader {
                continue;
            }
            if unsafe { libc::kill(pid, signal) } != 0 {
                let error = io::Error::last_os_error();
                if error.raw_os_error() != Some(libc::ESRCH) {
                    return Err(error);
                }
            }
        }
        Ok(())
    }
}

#[cfg(target_os = "linux")]
fn process_ids() -> io::Result<Vec<libc::pid_t>> {
    Ok(std::fs::read_dir("/proc")?
        .filter_map(|entry| entry.ok()?.file_name().to_str()?.parse().ok())
        .collect())
}

#[cfg(target_os = "linux")]
fn is_live(pid: libc::pid_t) -> bool {
    std::fs::read(format!("/proc/{pid}/stat"))
        .ok()
        .is_none_or(|stat| {
            stat.iter()
                .rposition(|&byte| byte == b')')
                .and_then(|end| stat.get(end + 2))
                .is_some_and(|state| !matches!(state, b'Z' | b'X'))
        })
}

#[cfg(target_os = "macos")]
fn process_ids() -> io::Result<Vec<libc::pid_t>> {
    let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    if count <= 0 {
        return Err(io::Error::last_os_error());
    }
    let mut ids = vec![0; count as usize + 128];
    loop {
        let size = (ids.len() * std::mem::size_of::<libc::pid_t>()) as libc::c_int;
        let actual = unsafe { libc::proc_listallpids(ids.as_mut_ptr().cast(), size) };
        if actual <= 0 {
            return Err(io::Error::last_os_error());
        }
        if (actual as usize) < ids.len() {
            ids.truncate(actual as usize);
            return Ok(ids);
        }
        ids.resize(ids.len() + 128, 0);
    }
}

#[cfg(target_os = "macos")]
fn is_live(pid: libc::pid_t) -> bool {
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    let actual = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            size,
        )
    };
    actual != size || unsafe { info.assume_init() }.pbi_status != libc::SZOMB
}
