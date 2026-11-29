use super::common::*;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "PTY e2e; run the owning leader_pty_e2e Cargo test with --ignored"]
async fn leader_remote_queue_removal_preserves_edit() {
    const CTRL_SEMICOLON: &[u8] = b"\x1b[59;5u";
    const QUEUED: &str = "queued original draft";
    const EDIT: &str = "recovered-edit-marker";
    const RESPONSE: &str = "EDIT_QUEUE_ACTIVE_TURN";

    let cluster = LeaderCluster::start(DEFAULT_ROWS, DEFAULT_COLS)
        .await
        .expect("start leader cluster");
    let mut turn = cluster
        .content()
        .expect_agent_turn_blocked("initial turn", RESPONSE);
    let mut editor = cluster.spawn_leader(&[]).expect("start editing client");
    editor
        .wait_for_text(WELCOME_SCREEN_SENTINEL, LEADER_TIMEOUT)
        .unwrap();
    editor.inject_keys(b"hold this turn open\r").unwrap();
    editor.wait_for_text(RESPONSE, STREAM_TIMEOUT).unwrap();
    tokio::time::timeout(STREAM_TIMEOUT, turn.wait_blocked())
        .await
        .unwrap();

    let mut peer = cluster.attach(&[]).expect("attach second client");
    peer.wait_for_text(RESPONSE, LEADER_TIMEOUT).unwrap();
    editor
        .inject_keys(format!("{QUEUED}\r").as_bytes())
        .unwrap();
    peer.wait_for_text(&format!("#1 {QUEUED}"), STREAM_TIMEOUT)
        .unwrap();
    editor
        .wait_for_text(&format!("#1 {QUEUED}"), STREAM_TIMEOUT)
        .unwrap();

    editor.inject_keys(CTRL_SEMICOLON).unwrap();
    editor.update(Duration::from_millis(300));
    editor.inject_keys(b"e").unwrap();
    editor
        .wait_for_text("editing queued #1", STREAM_TIMEOUT)
        .unwrap();
    editor.inject_keys(format!(" {EDIT}").as_bytes()).unwrap();
    editor.wait_for_text(EDIT, STREAM_TIMEOUT).unwrap();

    peer.inject_keys(CTRL_SEMICOLON).unwrap();
    peer.update(Duration::from_millis(300));
    peer.inject_keys(b"e").unwrap();
    peer.wait_for_text("editing queued #1", STREAM_TIMEOUT)
        .unwrap();
    turn.release();
    cluster
        .wait_for_turn_completed(STREAM_TIMEOUT)
        .expect("initial turn completes while both peers edit");
    peer.inject_keys(keys::ESC).unwrap();
    peer.wait_until("peer returns to the queue", STREAM_TIMEOUT, |harness| {
        !harness.contains_text("editing queued #1")
            && harness.contains_text(&format!("#1 {QUEUED}"))
    })
    .unwrap();
    editor
        .wait_until_stable(
            "peer backs out while our editor remains open",
            Duration::from_secs(5),
            Duration::from_secs(1),
            |harness| harness.contains_text("editing queued #1"),
        )
        .unwrap();
    peer.inject_keys(b"x").unwrap();
    editor
        .wait_until(
            "remote removal restores edited draft",
            STREAM_TIMEOUT,
            |harness| {
                !harness.contains_text("editing queued #1")
                    && harness
                        .screen_contents()
                        .lines()
                        .any(|line| line.contains('│') && line.contains(EDIT))
            },
        )
        .unwrap();

    assert!(
        cluster
            .content()
            .request_bodies()
            .iter()
            .all(|body| !body.to_string().contains(QUEUED))
    );
    editor.quit().unwrap();
    peer.quit().unwrap();
}
