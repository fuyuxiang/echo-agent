use axum::Router;
use std::{
    net::{Ipv4Addr, TcpListener},
    sync::Mutex,
};
use uuid::Uuid;

pub(crate) fn bind_loopback() -> std::io::Result<TcpListener> {
    TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
}

pub(crate) fn register(listener: TcpListener) -> std::io::Result<tokio::net::TcpListener> {
    listener.set_nonblocking(true)?;
    let handle = tauri::async_runtime::handle();
    let _entered = handle.inner().enter();
    tokio::net::TcpListener::from_std(listener)
}

pub(crate) struct Endpoint {
    start: Mutex<()>,
    current: Mutex<Option<(String, String)>>,
}

impl Endpoint {
    pub const fn new() -> Self {
        Self {
            start: Mutex::new(()),
            current: Mutex::new(None),
        }
    }

    pub fn config(&self) -> Option<(String, String)> {
        self.current.lock().unwrap().clone()
    }

    pub fn ready(&self) -> bool {
        self.current.lock().unwrap().is_some()
    }

    pub fn serve(
        &'static self,
        name: &'static str,
        persisted: Option<&'static Mutex<bool>>,
        build: impl FnOnce(String, String) -> Result<Router, String>,
    ) -> Result<(), String> {
        let _start = self.start.lock().unwrap();
        if self.ready() {
            return Ok(());
        }
        // Register synchronously in Tauri's IO runtime. Only bind/registration
        // may be retried. Never repeat a callback or an MCP request.
        let open = || bind_loopback().and_then(register);
        let listener = open()
            .or_else(|_| open())
            .map_err(|e| format!("{name} MCP: {e}"))?;
        let address = listener.local_addr().map_err(|e| e.to_string())?;
        let authorization = format!(
            "Bearer {}{}",
            Uuid::now_v7().simple(),
            Uuid::now_v7().simple()
        );
        let router = build(authorization.clone(), address.to_string())?;
        *self.current.lock().unwrap() =
            Some((format!("http://{address}/mcp"), authorization.clone()));
        let guard = Publication {
            endpoint: self,
            authorization,
            persisted,
        };
        tauri::async_runtime::spawn(async move {
            let _guard = guard;
            if let Err(error) = axum::serve(listener, router).await {
                tracing::error!(%error, name, "embedded MCP server stopped");
            }
        });
        Ok(())
    }
}

struct Publication {
    endpoint: &'static Endpoint,
    authorization: String,
    persisted: Option<&'static Mutex<bool>>,
}

impl Drop for Publication {
    fn drop(&mut self) {
        let mut config = self.endpoint.current.lock().unwrap();
        if config
            .as_ref()
            .is_some_and(|(_, auth)| auth == &self.authorization)
        {
            *config = None;
            if let Some(persisted) = self.persisted {
                *persisted.lock().unwrap() = false;
            }
        }
    }
}

#[test]
fn setup_failure_is_retryable_and_old_publication_cannot_remove_replacement() {
    static SERVICE: Endpoint = Endpoint::new();
    for _ in 0..2 {
        assert_eq!(
            SERVICE.serve("fixture", None, |_, _| Err("setup failed".into())),
            Err("setup failed".into())
        );
        assert!(!SERVICE.ready());
    }
    let publication = |token: &str| Publication {
        endpoint: &SERVICE,
        authorization: token.to_owned(),
        persisted: None,
    };
    *SERVICE.current.lock().unwrap() = Some(("url".into(), "new".into()));
    drop(publication("old"));
    assert!(SERVICE.ready());
    drop(publication("new"));
    assert!(!SERVICE.ready());
}
