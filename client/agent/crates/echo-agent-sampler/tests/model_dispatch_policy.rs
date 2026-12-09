use std::sync::{Arc, Mutex};

use axum::{Json, Router, extract::State, http::StatusCode, routing::post};
use echo_agent_sampler::{
    ApiBackend, ModelIdentity, SamplerConfig, SamplingClient, install_model_dispatch_guard,
    replace_approved_insecure_http_urls,
};
use echo_agent_sampling_types::{ConversationItem, ConversationRequest, SamplingError};
use serde_json::Value;

const WIRE_MODEL: &str = "shared-wire-model";
const ALLOWED: &str = "catalog/allowed";
const DENIED: &str = "catalog/other";
const REJECTED: &str = "model denied by fixture policy";

// This integration harness owns the process-global dispatch guard. Tests in
// other binaries continue to use their ordinary sampler configuration.
static ALLOWLIST: Mutex<Option<Vec<&str>>> = Mutex::new(None);

fn request() -> ConversationRequest {
    ConversationRequest {
        items: vec![ConversationItem::user("fixture")],
        ..Default::default()
    }
}

fn sampling_client(base_url: &str, backend: ApiBackend, id: Option<&str>) -> SamplingClient {
    SamplingClient::new(SamplerConfig {
        base_url: base_url.into(),
        api_key: Some("synthetic-key".into()),
        api_backend: backend,
        model: WIRE_MODEL.into(),
        model_identity: id
            .map(|id| ModelIdentity::new(id.into(), WIRE_MODEL.into(), base_url.into())),
        ..Default::default()
    })
    .unwrap()
}

async fn sample(client: &SamplingClient, streaming: bool) -> Result<(), SamplingError> {
    let payload = request();
    match (client.api_backend(), streaming) {
        (ApiBackend::ChatCompletions, false) => client.conversation(payload).await.map(|_| ()),
        (ApiBackend::ChatCompletions, true) => {
            client.conversation_stream(payload).await.map(|_| ())
        }
        (ApiBackend::Responses, false) => client.conversation_responses(payload).await.map(|_| ()),
        (ApiBackend::Responses, true) => client
            .conversation_stream_responses(payload)
            .await
            .map(|_| ()),
        (ApiBackend::Messages, false) => client.conversation_messages(payload).await.map(|_| ()),
        (ApiBackend::Messages, true) => client
            .conversation_stream_messages(payload)
            .await
            .map(|_| ()),
    }
}

#[tokio::test]
async fn current_policy_guards_the_wire_model_for_each_backend_and_attempt() {
    async fn receive(
        State(requests): State<Arc<Mutex<Vec<Value>>>>,
        Json(body): Json<Value>,
    ) -> StatusCode {
        requests.lock().unwrap().push(body);
        StatusCode::IM_A_TEAPOT
    }

    *ALLOWLIST.lock().unwrap() = Some(vec![ALLOWED]);
    install_model_dispatch_guard(|id| {
        let list = ALLOWLIST.lock().unwrap();
        if list
            .as_ref()
            .is_none_or(|list| id.is_some_and(|id| list.contains(&id)))
        {
            Ok(())
        } else {
            Err(REJECTED)
        }
    });

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/v1", listener.local_addr().unwrap());
    let different_base = format!("{base}/other");
    replace_approved_insecure_http_urls([base.clone(), different_base.clone()]);
    let requests = Arc::new(Mutex::new(Vec::<Value>::new()));
    let router = Router::new()
        .route("/v1/chat/completions", post(receive))
        .route("/v1/responses", post(receive))
        .route("/v1/messages", post(receive))
        .with_state(Arc::clone(&requests));
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

    let clients = [
        ApiBackend::ChatCompletions,
        ApiBackend::Responses,
        ApiBackend::Messages,
    ]
    .map(|backend| sampling_client(&base, backend, Some(ALLOWED)));
    for client in &clients {
        for streaming in [false, true] {
            assert!(matches!(
                sample(client, streaming).await,
                Err(SamplingError::Api { status, .. }) if status.as_u16() == 418
            ));
        }
    }
    assert_eq!(requests.lock().unwrap().len(), 6);
    assert!(
        requests
            .lock()
            .unwrap()
            .iter()
            .all(|body| body["model"] == WIRE_MODEL)
    );

    let chat = &clients[0];
    let alias = sampling_client(&base, ApiBackend::ChatCompletions, Some(DENIED));
    let missing = sampling_client(&base, ApiBackend::ChatCompletions, None);
    for client in [&alias, &missing] {
        assert!(matches!(
            sample(client, false).await,
            Err(SamplingError::InvalidConfiguration(REJECTED))
        ));
    }
    let mut different_payload = request();
    different_payload.model = Some("different-wire-model".into());
    assert!(matches!(
        chat.conversation(different_payload).await,
        Err(SamplingError::InvalidConfiguration(REJECTED))
    ));
    let different_route = SamplingClient::new(SamplerConfig {
        base_url: different_base,
        model: WIRE_MODEL.into(),
        model_identity: Some(ModelIdentity::new(
            ALLOWED.into(),
            WIRE_MODEL.into(),
            base.clone(),
        )),
        ..Default::default()
    })
    .unwrap();
    assert!(matches!(
        sample(&different_route, false).await,
        Err(SamplingError::InvalidConfiguration(REJECTED))
    ));

    *ALLOWLIST.lock().unwrap() = Some(Vec::new());
    for client in &clients {
        for streaming in [false, true] {
            assert!(matches!(
                sample(client, streaming).await,
                Err(SamplingError::InvalidConfiguration(REJECTED))
            ));
        }
    }
    assert_eq!(requests.lock().unwrap().len(), 6);

    *ALLOWLIST.lock().unwrap() = None;
    assert!(matches!(
        sample(&missing, false).await,
        Err(SamplingError::Api { status, .. }) if status.as_u16() == 418
    ));
    assert_eq!(requests.lock().unwrap().len(), 7);
    server.abort();
}
