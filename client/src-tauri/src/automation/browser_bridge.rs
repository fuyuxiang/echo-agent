//! Explicit, single-task pairing with the browser extension over loopback WebSocket.
use futures::{Sink, SinkExt, StreamExt};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    future::{poll_fn, Future},
    pin::Pin,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::Duration,
};
use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::handshake::server::{
    Callback, ErrorResponse, Request, Response,
};
use tokio_tungstenite::tungstenite::{Error, Message};
use tokio_util::sync::CancellationToken;

struct PairingHandshake {
    expected: String,
    host: String,
}

impl Callback for PairingHandshake {
    fn on_request(self, request: &Request, response: Response) -> Result<Response, ErrorResponse> {
        let origin = request
            .headers()
            .get("origin")
            .and_then(|value| value.to_str().ok())
            .unwrap_or("");
        if request.uri().path() != self.expected
            || !origin.starts_with("chrome-extension://")
            || request
                .headers()
                .get("host")
                .and_then(|value| value.to_str().ok())
                != Some(self.host.as_str())
        {
            return Err(tokio_tungstenite::tungstenite::http::Response::builder()
                .status(403)
                .body(Some("pairing denied".into()))
                .unwrap());
        }
        Ok(response)
    }
}

const COMMAND_TIMEOUT: Duration = Duration::from_secs(25);
pub(super) const NOT_CONNECTED: &str =
    "browser_extension_not_dispatched: 浏览器扩展已断开，本次操作未发送。请重新连接后重试。";
const NOT_SENT_EXPIRED: &str =
    "browser_extension_not_dispatched: 等待浏览器扩展超时，本次操作未发送。";
const BUSY: &str = "browser_extension_busy: 浏览器扩展正忙，本次操作未发送。";
const RESULT_UNKNOWN: &str =
    "browser_extension_disconnected: 浏览器扩展已断开，结果未知。请先核对页面状态。";
const RESULT_TIMED_OUT: &str =
    "browser_extension_timeout: 浏览器扩展未及时返回操作结果，请先核对页面状态。";

/// A later verification or release command can fail before sending even
/// though an earlier part of the same action already reached the browser.
pub(super) fn after_dispatch(error: String) -> String {
    if error.starts_with("browser_extension_not_dispatched:")
        || error.starts_with("browser_extension_busy:")
    {
        return "result_unknown: 浏览器操作已开始，后续步骤未完成。请先核对页面状态。".into();
    }
    error
}

#[derive(PartialEq, Eq)]
enum DispatchPhase {
    Queued,
    Started,
    Withdrawn,
}

struct DispatchReceipt(Arc<Mutex<DispatchPhase>>);

impl DispatchReceipt {
    /// Withdraw a queued command, or report that the socket already owns it.
    fn withdraw(&self) -> bool {
        let mut phase = self.0.lock().unwrap();
        if *phase == DispatchPhase::Started {
            return false;
        }
        *phase = DispatchPhase::Withdrawn;
        true
    }
}

impl Drop for DispatchReceipt {
    fn drop(&mut self) {
        self.withdraw();
    }
}

type CommandReply = oneshot::Sender<Result<Value, String>>;

struct Command {
    id: String,
    message: Message,
    reply: CommandReply,
    deadline: Instant,
    dispatch: Arc<Mutex<DispatchPhase>>,
}

impl Command {
    /// Wait for socket readiness with the command still withdrawable. A failed
    /// write after start_send may have reached the extension.
    async fn write(
        mut self,
        socket: &mut (impl Sink<Message, Error = Error> + Unpin),
        stop: &CancellationToken,
    ) -> Result<Option<(String, CommandReply)>, ()> {
        let ready = tokio::select! {
            biased;
            _ = self.reply.closed() => return Ok(None),
            ready = before_deadline(
                poll_fn(|cx| Pin::new(&mut *socket).poll_ready(cx)),
                stop,
                self.deadline,
            ) => ready,
        };
        match ready {
            None => {
                let error = if stop.is_cancelled() {
                    NOT_CONNECTED
                } else {
                    NOT_SENT_EXPIRED
                };
                let _ = self.reply.send(Err(error.into()));
                return Ok(None);
            }
            Some(Err(_)) => {
                let _ = self.reply.send(Err(NOT_CONNECTED.into()));
                return Err(());
            }
            Some(Ok(())) => {}
        }
        {
            let mut phase = self.dispatch.lock().unwrap();
            if stop.is_cancelled() {
                let _ = self.reply.send(Err(NOT_CONNECTED.into()));
                return Ok(None);
            }
            if *phase != DispatchPhase::Queued || Instant::now() >= self.deadline {
                let _ = self.reply.send(Err(NOT_SENT_EXPIRED.into()));
                return Ok(None);
            }
            *phase = DispatchPhase::Started;
        }
        if Pin::new(&mut *socket).start_send(self.message).is_err()
            || !matches!(
                before_deadline(socket.flush(), stop, self.deadline).await,
                Some(Ok(()))
            )
        {
            let _ = self.reply.send(Err(RESULT_UNKNOWN.into()));
            return Err(());
        }
        Ok(Some((self.id, self.reply)))
    }
}

async fn before_deadline<T>(
    operation: impl Future<Output = T>,
    stop: &CancellationToken,
    deadline: Instant,
) -> Option<T> {
    tokio::pin!(operation);
    tokio::select! {
        biased;
        _ = stop.cancelled() => None,
        _ = tokio::time::sleep_until(deadline) => None,
        result = poll_fn(|cx| {
            if Instant::now() >= deadline {
                std::task::Poll::Ready(None)
            } else {
                operation.as_mut().poll(cx).map(Some)
            }
        }) => result,
    }
}

struct PairingSlot {
    token: String,
    cancellation: CancellationToken,
    connection: Option<Arc<Connection>>,
}
impl Drop for PairingSlot {
    fn drop(&mut self) {
        self.cancellation.cancel();
        if let Some(connection) = &self.connection {
            connection.close();
        }
    }
}
static PAIRINGS: OnceLock<Mutex<HashMap<String, PairingSlot>>> = OnceLock::new();
fn pairings() -> &'static Mutex<HashMap<String, PairingSlot>> {
    PAIRINGS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Own the registry entry as long as binding or serving the ticket is in flight.
struct PairingReservation {
    session: String,
    token: String,
    cancellation: CancellationToken,
}
impl PairingReservation {
    fn new(session: &str) -> Self {
        let token = format!(
            "{}{}",
            uuid::Uuid::now_v7().simple(),
            uuid::Uuid::now_v7().simple()
        );
        let cancellation = CancellationToken::new();
        pairings().lock().unwrap().insert(
            session.into(),
            PairingSlot {
                token: token.clone(),
                cancellation: cancellation.clone(),
                connection: None,
            },
        );
        Self {
            session: session.into(),
            token,
            cancellation,
        }
    }

    fn connect(&self, connection: Arc<Connection>) -> bool {
        let mut slots = pairings().lock().unwrap();
        let Some(slot) = slots.get_mut(&self.session) else {
            return false;
        };
        if slot.token != self.token {
            return false;
        }
        slot.connection = Some(connection);
        true
    }

    fn remove(&self) -> bool {
        let mut slots = pairings().lock().unwrap();
        if slots
            .get(&self.session)
            .is_some_and(|slot| slot.token == self.token)
        {
            slots.remove(&self.session);
            return true;
        }
        false
    }
}
impl Drop for PairingReservation {
    fn drop(&mut self) {
        self.remove();
    }
}

pub struct Connection {
    sender: mpsc::Sender<Command>,
    live: AtomicBool,
    stop: CancellationToken,
}
impl Connection {
    pub async fn pause(&self) -> Result<(), String> {
        self.call("Echo.pause", json!({}), None).await.map(|_| ())
    }
    pub async fn resume(&self) -> Result<(), String> {
        self.call("Echo.resume", json!({}), None).await.map(|_| ())
    }
    pub fn live(&self) -> bool {
        self.live.load(Ordering::SeqCst)
    }
    pub fn close(&self) {
        self.live.store(false, Ordering::SeqCst);
        self.stop.cancel();
    }
    pub async fn call(
        &self,
        method: &str,
        params: Value,
        target: Option<&str>,
    ) -> Result<Value, String> {
        self.call_until(method, params, target, Instant::now() + COMMAND_TIMEOUT)
            .await
    }

    async fn call_until(
        &self,
        method: &str,
        params: Value,
        target: Option<&str>,
        deadline: Instant,
    ) -> Result<Value, String> {
        if !self.live() {
            return Err(NOT_CONNECTED.into());
        }
        let (reply, response) = oneshot::channel();
        let receipt = DispatchReceipt(Arc::new(Mutex::new(DispatchPhase::Queued)));
        let id = uuid::Uuid::now_v7().to_string();
        let request = json!({
            "id": id,
            "method": method,
            "params": params,
            "targetId": target,
        });
        let command = Command {
            id,
            message: Message::Text(request.to_string().into()),
            reply,
            deadline,
            dispatch: receipt.0.clone(),
        };
        match before_deadline(self.sender.send(command), &self.stop, deadline).await {
            Some(Ok(())) => {}
            Some(Err(_)) => return Err(NOT_CONNECTED.into()),
            None if self.stop.is_cancelled() => return Err(NOT_CONNECTED.into()),
            None => return Err(NOT_SENT_EXPIRED.into()),
        }
        tokio::select! {
            biased;
            result = response => match result {
                Ok(result) => result,
                Err(_) => Err(if receipt.withdraw() { NOT_CONNECTED } else { RESULT_UNKNOWN }.into()),
            },
            _ = self.stop.cancelled() => {
                Err(if receipt.withdraw() { NOT_CONNECTED } else { RESULT_UNKNOWN }.into())
            }
            _ = tokio::time::sleep_until(deadline) => {
                Err(if receipt.withdraw() { NOT_SENT_EXPIRED } else { RESULT_TIMED_OUT }.into())
            }
        }
    }
}
pub fn connected(session: &str) -> Option<Arc<Connection>> {
    pairings()
        .lock()
        .unwrap()
        .get(session)
        .and_then(|slot| slot.connection.as_ref())
        .filter(|connection| connection.live())
        .cloned()
}
pub fn disconnect(session: &str) {
    pairings().lock().unwrap().remove(session);
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pairing {
    pub endpoint: String,
    pub expires_in_seconds: u64,
    pub extension_path: String,
}
pub async fn pair(
    session: &str,
    extension_path: String,
    on_change: fn(String),
) -> Result<Pairing, String> {
    pair_with_listener(
        session,
        extension_path,
        on_change,
        tokio::net::TcpListener::bind("127.0.0.1:0"),
    )
    .await
}

async fn pair_with_listener(
    session: &str,
    extension_path: String,
    on_change: fn(String),
    bind: impl Future<Output = std::io::Result<tokio::net::TcpListener>>,
) -> Result<Pairing, String> {
    let reservation = PairingReservation::new(session);
    let listener = tokio::select! {
        biased;
        _ = reservation.cancellation.cancelled() => return Err("browser_extension_pairing_cancelled".into()),
        result = bind => result.map_err(|error| error.to_string())?,
    };
    let address = listener.local_addr().map_err(|error| error.to_string())?;
    let endpoint = format!("ws://{address}/{}", reservation.token);
    tokio::spawn(async move {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(300);
        loop {
            let accepted = tokio::select! {
                biased;
                _ = reservation.cancellation.cancelled() => break,
                value = tokio::time::timeout_at(deadline, listener.accept()) => value,
            };
            let Ok(Ok((socket, _))) = accepted else { break };
            let expected = format!("/{}", reservation.token);
            let host = address.to_string();
            let handshake =
                tokio_tungstenite::accept_hdr_async(socket, PairingHandshake { expected, host });
            let handshake_deadline =
                deadline.min(tokio::time::Instant::now() + Duration::from_secs(3));
            let result = tokio::select! {
                biased;
                _ = reservation.cancellation.cancelled() => break,
                value = tokio::time::timeout_at(handshake_deadline, handshake) => value,
            };
            let Ok(Ok(mut socket)) = result else { continue };
            let (sender, mut commands) = mpsc::channel::<Command>(8);
            let connection = Arc::new(Connection {
                sender,
                live: AtomicBool::new(true),
                stop: CancellationToken::new(),
            });
            if !reservation.connect(connection.clone()) {
                break;
            }
            on_change(reservation.session.clone());
            let mut pending: HashMap<String, CommandReply> = HashMap::new();
            let close_socket = loop {
                tokio::select! {
                    _ = connection.stop.cancelled() => break true,
                    command = commands.recv() => {
                        let Some(command) = command else { break true };
                        pending.retain(|_, reply| !reply.is_closed());
                        if pending.len() >= 32 {
                            let _ = command.reply.send(Err(BUSY.into()));
                            continue;
                        }
                        match command.write(&mut socket, &connection.stop).await {
                            Ok(Some((id, reply))) => { pending.insert(id, reply); }
                            Ok(None) => {}
                            Err(()) => break false,
                        }
                    }
                    message = socket.next() => match message {
                        Some(Ok(Message::Text(text))) if text.len() <= 24 * 1024 * 1024 => {
                            if let Ok(value) = serde_json::from_str::<Value>(&text) {
                                if let Some(reply) = value["id"].as_str().and_then(|id| pending.remove(id)) {
                                    let result = if let Some(error) = value["error"].as_str() {
                                        Err(error.into())
                                    } else {
                                        Ok(value["result"].clone())
                                    };
                                    let _ = reply.send(result);
                                }
                            }
                        }
                        Some(Ok(Message::Ping(bytes))) => {
                            let deadline = Instant::now() + COMMAND_TIMEOUT;
                            let send = socket.send(Message::Pong(bytes));
                            if !matches!(before_deadline(send, &connection.stop, deadline).await, Some(Ok(()))) {
                                break false;
                            }
                        }
                        _ => break true,
                    }
                }
            };
            connection.close();
            commands.close();
            while let Ok(command) = commands.try_recv() {
                let _ = command.reply.send(Err(NOT_CONNECTED.into()));
            }
            if reservation.remove() {
                on_change(reservation.session.clone());
            }
            for (_, reply) in pending {
                let _ = reply.send(Err(RESULT_UNKNOWN.into()));
            }
            if close_socket {
                // A timed-out send may have left an incomplete write in the sink.
                // Dropping it avoids trying to flush that command during shutdown.
                let _ = tokio::time::timeout(Duration::from_secs(3), socket.close(None)).await;
            }
            break;
        }
    });
    Ok(Pairing {
        endpoint,
        expires_in_seconds: 300,
        extension_path,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::task::{Context, Poll};
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    struct TestSocket {
        ready_at: Instant,
        started: bool,
    }

    impl Sink<Message> for TestSocket {
        type Error = Error;

        fn poll_ready(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Error>> {
            if Instant::now() >= self.ready_at {
                Poll::Ready(Ok(()))
            } else {
                Poll::Pending
            }
        }

        fn start_send(mut self: Pin<&mut Self>, _: Message) -> Result<(), Error> {
            self.started = true;
            Ok(())
        }

        fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Error>> {
            Poll::Ready(Ok(()))
        }

        fn poll_close(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Error>> {
            Poll::Ready(Ok(()))
        }
    }

    #[tokio::test]
    async fn disconnect_releases_call_waiting_for_queue_space() {
        let (sender, mut commands) = mpsc::channel(1);
        let connection = Connection {
            sender,
            live: AtomicBool::new(true),
            stop: CancellationToken::new(),
        };
        let queued_call = connection.call("Echo.tabs", json!({}), None);
        tokio::pin!(queued_call);
        assert!(futures::poll!(&mut queued_call).is_pending());
        let waiting_call = connection.call("Echo.tabs", json!({}), None);
        tokio::pin!(waiting_call);
        assert!(futures::poll!(&mut waiting_call).is_pending());

        connection.close();
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), &mut waiting_call)
                .await
                .expect("disconnect must release a caller even when the command queue is full"),
            Err(NOT_CONNECTED.into())
        );
        assert!(commands.try_recv().is_ok());
        assert!(commands.try_recv().is_err());
    }

    #[tokio::test]
    async fn socket_readiness_at_the_deadline_does_not_dispatch() {
        let (sender, mut queue) = mpsc::channel(1);
        let connection = Connection {
            sender,
            live: AtomicBool::new(true),
            stop: CancellationToken::new(),
        };
        let deadline = Instant::now() + Duration::from_millis(100);
        let mut call =
            std::pin::pin!(connection.call_until("Echo.tabs", json!({}), None, deadline));
        assert!(futures::poll!(&mut call).is_pending());
        let command = queue.try_recv().unwrap();
        let mut socket = TestSocket {
            ready_at: deadline,
            started: false,
        };
        {
            let mut write = std::pin::pin!(command.write(&mut socket, &connection.stop));
            assert!(futures::poll!(&mut write).is_pending());
            tokio::time::sleep_until(deadline + Duration::from_millis(1)).await;
            assert!(matches!(write.await, Ok(None)));
            assert_eq!(call.await, Err(NOT_SENT_EXPIRED.into()));
        }
        assert!(!socket.started);
    }

    #[tokio::test]
    async fn abandoned_call_cannot_write_and_started_call_times_out_as_unknown() {
        let (sender, mut queue) = mpsc::channel(1);
        let connection = Connection {
            sender,
            live: AtomicBool::new(true),
            stop: CancellationToken::new(),
        };
        let mut socket = TestSocket {
            ready_at: Instant::now(),
            started: false,
        };
        {
            let mut call = std::pin::pin!(connection.call("Echo.tabs", json!({}), None));
            assert!(futures::poll!(&mut call).is_pending());
        }
        let command = queue.try_recv().unwrap();
        assert!(matches!(
            command.write(&mut socket, &connection.stop).await,
            Ok(None)
        ));
        assert!(!socket.started);

        let deadline = Instant::now() + Duration::from_millis(100);
        let mut call =
            std::pin::pin!(connection.call_until("Echo.tabs", json!({}), None, deadline));
        assert!(futures::poll!(&mut call).is_pending());
        let command = queue.try_recv().unwrap();
        let (_, reply) = command
            .write(&mut socket, &connection.stop)
            .await
            .unwrap()
            .unwrap();
        assert!(socket.started);
        assert_eq!(call.await, Err(RESULT_TIMED_OUT.into()));
        drop(reply);
    }

    #[tokio::test]
    async fn disconnect_interrupts_a_stalled_socket_write() {
        let stop = CancellationToken::new();
        let send = before_deadline(
            std::future::pending::<()>(),
            &stop,
            Instant::now() + COMMAND_TIMEOUT,
        );
        tokio::pin!(send);
        assert!(futures::poll!(&mut send).is_pending());
        stop.cancel();
        assert!(send.await.is_none());
    }

    #[test]
    fn failed_verification_does_not_erase_an_earlier_dispatch() {
        for error in [NOT_CONNECTED, NOT_SENT_EXPIRED, BUSY] {
            assert!(after_dispatch(error.into()).starts_with("result_unknown:"));
        }
        let denial = "网页地址不在授权范围";
        assert_eq!(after_dispatch(denial.into()), denial);
    }

    #[test]
    fn pairing_checks_token_host_and_extension_origin_independently() {
        for (path, host, origin, accepted) in [
            (
                "/token",
                "127.0.0.1:1234",
                "chrome-extension://synthetic",
                true,
            ),
            (
                "/wrong",
                "127.0.0.1:1234",
                "chrome-extension://synthetic",
                false,
            ),
            (
                "/token",
                "untrusted.example",
                "chrome-extension://synthetic",
                false,
            ),
            (
                "/token",
                "127.0.0.1:1234",
                "https://untrusted.example",
                false,
            ),
        ] {
            let request = Request::builder()
                .uri(path)
                .header("host", host)
                .header("origin", origin)
                .body(())
                .unwrap();
            let response = Response::builder().status(101).body(()).unwrap();
            let result = PairingHandshake {
                expected: "/token".into(),
                host: "127.0.0.1:1234".into(),
            }
            .on_request(&request, response);
            if accepted {
                assert_eq!(result.unwrap().status(), 101);
            } else {
                assert_eq!(result.unwrap_err().status(), 403);
            }
        }
    }
    #[tokio::test]
    async fn pairing_requires_extension_origin_and_routes_only_its_session() {
        let session = uuid::Uuid::now_v7().to_string();
        let pairing = pair(&session, "/synthetic-extension".into(), |_| {})
            .await
            .unwrap();
        let mut bad = pairing.endpoint.clone().into_client_request().unwrap();
        bad.headers_mut()
            .insert("origin", "https://untrusted.example".parse().unwrap());
        assert!(tokio_tungstenite::connect_async(bad).await.is_err());
        let mut request = pairing.endpoint.into_client_request().unwrap();
        request
            .headers_mut()
            .insert("origin", "chrome-extension://synthetic".parse().unwrap());
        let (mut socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
        for _ in 0..100 {
            if connected(&session).is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(connected("other-task").is_none());
        let connection = connected(&session).unwrap();
        let client = tokio::spawn(async move {
            let message = socket.next().await.unwrap().unwrap();
            let value: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
            assert_eq!(value["method"], "Echo.tabs");
            socket
                .send(tokio_tungstenite::tungstenite::Message::Text(
                    json!({"id":value["id"],"result":[{"id":"42"}]})
                        .to_string()
                        .into(),
                ))
                .await
                .unwrap();
            let _ = socket.next().await;
        });
        assert_eq!(
            connection.call("Echo.tabs", json!({}), None).await.unwrap()[0]["id"],
            "42"
        );
        disconnect(&session);
        client.await.unwrap();
        assert!(connected(&session).is_none());
    }
    #[tokio::test]
    async fn disconnect_while_listener_binds_revokes_pending_pairing() {
        let session = uuid::Uuid::now_v7().to_string();
        let (binding, started) = oneshot::channel();
        let (release, proceed) = oneshot::channel();
        let pending_session = session.clone();
        let pending = tokio::spawn(async move {
            pair_with_listener(&pending_session, "/fixture".into(), |_| {}, async {
                binding.send(()).unwrap();
                proceed.await.unwrap();
                tokio::net::TcpListener::bind("127.0.0.1:0").await
            })
            .await
        });
        started.await.unwrap();
        disconnect(&session);
        let _ = release.send(());
        assert!(pending.await.unwrap().is_err());
    }

    #[tokio::test]
    async fn newer_pairing_survives_a_slow_older_listener() {
        let session = uuid::Uuid::now_v7().to_string();
        let (binding, started) = oneshot::channel();
        let (release, proceed) = oneshot::channel();
        let pending_session = session.clone();
        let pending = tokio::spawn(async move {
            pair_with_listener(&pending_session, "/fixture".into(), |_| {}, async {
                binding.send(()).unwrap();
                proceed.await.unwrap();
                tokio::net::TcpListener::bind("127.0.0.1:0").await
            })
            .await
        });
        started.await.unwrap();
        let current = pair(&session, "/fixture".into(), |_| {}).await.unwrap();
        let _ = release.send(());
        assert!(pending.await.unwrap().is_err());
        let mut request = current.endpoint.into_client_request().unwrap();
        request
            .headers_mut()
            .insert("origin", "chrome-extension://synthetic".parse().unwrap());
        let (_socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
        tokio::time::timeout(Duration::from_secs(1), async {
            while connected(&session).is_none() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        disconnect(&session);
    }

    #[tokio::test]
    async fn replacing_pairing_revokes_the_old_endpoint() {
        let session = uuid::Uuid::now_v7().to_string();
        let old = pair(&session, "/fixture".into(), |_| {}).await.unwrap();
        let current = pair(&session, "/fixture".into(), |_| {}).await.unwrap();
        let mut request = old.endpoint.into_client_request().unwrap();
        request
            .headers_mut()
            .insert("origin", "chrome-extension://synthetic".parse().unwrap());
        assert!(tokio_tungstenite::connect_async(request).await.is_err());
        assert!(current.endpoint.starts_with("ws://127.0.0.1:"));
        disconnect(&session);
    }
}
