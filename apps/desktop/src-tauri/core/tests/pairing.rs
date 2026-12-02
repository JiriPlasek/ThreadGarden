//! Pairing with a machine, as `machine/pairing-client.ts` does it: the
//! machine proves it knows the code for the certificate it shows, and only
//! then is the code sent. The token goes to `Secrets`, never to the store.

#[path = "support/machine.rs"]
mod machine;
mod support;

use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use futures_util::SinkExt;
use machine::{Behaviour, FakeMachine};
use serde_json::{Value, json};
use support::{Next, Ws, block_on, call, core_with_secrets, next, open};
use threadgarden_core::secrets::Secrets;
use tokio_tungstenite::tungstenite::Message;

const CODE: &str = "abcd-efgh-jkmn";

fn pair_params(port: u16, code: &str) -> Value {
    json!({ "address": "127.0.0.1", "port": port, "code": code, "deviceName": "Phone" })
}

/// Sends a request; its answer and the events that came before it.
async fn call_with_events(
    ws: &mut Ws,
    id: u64,
    method: &str,
    params: Value,
) -> (Value, Vec<Value>) {
    ws.send(Message::text(
        json!({ "id": id, "method": method, "params": params }).to_string(),
    ))
    .await
    .unwrap();
    let mut events = Vec::new();
    loop {
        match next(ws).await {
            Next::Frame(v) if v["id"] == json!(id) => return (v, events),
            Next::Frame(v) => events.push(v),
            other => panic!("no answer to {method}: {other:?}"),
        }
    }
}

/// Waits for `machines.changed` with `want`: among `seen`, or still to come
/// (an event may arrive just after the answer it goes with).
async fn changed_to(ws: &mut Ws, seen: &[Value], want: Value) {
    let is_it = |e: &Value| e["event"] == "machines.changed" && e["data"] == want;
    if seen.iter().any(is_it) {
        return;
    }
    loop {
        match next(ws).await {
            Next::Frame(e) if is_it(&e) => return,
            Next::Frame(_) => continue,
            other => panic!("no machines.changed with {want}: {other:?}"),
        }
    }
}

/// Every file under `dir`, as text.
fn files_under(dir: &Path) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            out.extend(files_under(&path));
        } else {
            let text = String::from_utf8_lossy(&std::fs::read(&path).unwrap()).into_owned();
            out.push((path.display().to_string(), text));
        }
    }
    out
}

#[test]
fn a_good_machine_pairs_and_its_token_is_stored_as_a_secret() {
    let dir = tempfile::tempdir().unwrap();
    let (core, secrets) = core_with_secrets(dir.path());
    let desk = FakeMachine::start(Behaviour::default());
    block_on(async {
        let mut ws = open(&core).await;
        let (answer, events) =
            call_with_events(&mut ws, 1, "machines.pair", pair_params(desk.port, CODE)).await;
        let result = &answer["result"];
        let listed = json!({
            "id": "machine-desk",
            "name": "Desk",
            "address": "127.0.0.1",
            "addresses": ["127.0.0.1"],
            "port": desk.port,
            "fingerprint": desk.fingerprint,
            "addedAt": result["machine"]["addedAt"],
            "unlocked": true,
        });
        assert_eq!(result["machine"], listed, "{answer}");
        assert!(result["machine"]["addedAt"].as_u64().is_some_and(|t| t > 0));
        // Returned this once, as the protocol has it.
        assert_eq!(result["token"], desk.token);
        assert_eq!(
            secrets.get("machine-token:machine-desk"),
            Ok(Some(desk.token.clone()))
        );
        // Proof first, then the code (normalised), and nothing else.
        assert_eq!(desk.methods(), ["pair.proof", "pair.claim"]);
        assert_eq!(desk.protocols(), ["threadgarden-pair"]);
        let claim: Value = serde_json::from_str(&desk.frames()[1]).unwrap();
        assert_eq!(
            claim["params"],
            json!({ "code": "ABCDEFGHJKMN", "deviceName": "Phone" })
        );
        // The other screens hear of it.
        changed_to(&mut ws, &events, json!([listed])).await;

        let list = call(&mut ws, 2, "machines.list", json!({})).await;
        assert_eq!(list["result"], json!([listed]));
    });
    core.stop();
}

#[test]
fn a_machine_failing_the_proof_never_gets_the_code() {
    let dir = tempfile::tempdir().unwrap();
    let (core, secrets) = core_with_secrets(dir.path());
    // It shows another code, so it can't prove this one.
    let liar = FakeMachine::start(Behaviour {
        code: Some("ZZZZZZZZZZZZ".into()),
        ..Behaviour::default()
    });
    // No code out at all: its proof is null.
    let blank = FakeMachine::start(Behaviour {
        code: None,
        ..Behaviour::default()
    });
    block_on(async {
        let mut ws = open(&core).await;
        let answer = call(&mut ws, 1, "machines.pair", pair_params(liar.port, CODE)).await;
        assert_eq!(
            answer["error"],
            json!({ "code": "PAIRING_PROOF_FAILED",
                    "message": "The machine could not prove it knows the pairing code; the code was not sent" })
        );
        assert_eq!(liar.methods(), ["pair.proof"]);
        for frame in liar.frames() {
            assert!(
                !frame
                    .to_uppercase()
                    .replace('-', "")
                    .contains("ABCDEFGHJKMN"),
                "{frame}"
            );
        }
        let answer = call(&mut ws, 2, "machines.pair", pair_params(blank.port, CODE)).await;
        // 503 on the pairing socket: no code is out.
        assert_eq!(answer["error"]["code"], "PAIRING_INVALID");
        assert!(blank.methods().is_empty());
        assert_eq!(
            call(&mut ws, 3, "machines.list", json!({})).await["result"],
            json!([])
        );
    });
    assert_eq!(secrets.get("machine-token:machine-desk"), Ok(None));
    core.stop();
}

#[test]
fn a_relayed_proof_under_another_certificate_fails() {
    let dir = tempfile::tempdir().unwrap();
    let (core, _) = core_with_secrets(dir.path());
    let real = FakeMachine::start(Behaviour::default());
    // In the middle: it knows the code (it relays the real machine's proof), under its own certificate.
    let middle = FakeMachine::start(Behaviour {
        proof_fingerprint: Some(real.fingerprint.clone()),
        ..Behaviour::default()
    });
    block_on(async {
        let mut ws = open(&core).await;
        let answer = call(&mut ws, 1, "machines.pair", pair_params(middle.port, CODE)).await;
        assert_eq!(answer["error"]["code"], "PAIRING_PROOF_FAILED");
        assert_eq!(middle.methods(), ["pair.proof"]);
    });
    core.stop();
}

#[test]
fn the_wrong_code_says_so() {
    let dir = tempfile::tempdir().unwrap();
    let (core, _) = core_with_secrets(dir.path());
    let desk = FakeMachine::start(Behaviour::default());
    let expired = FakeMachine::start(Behaviour {
        claim_error: Some("PAIRING_EXPIRED"),
        ..Behaviour::default()
    });
    block_on(async {
        let mut ws = open(&core).await;
        // Not a code at all: refused here, without a connection.
        for (i, bad) in ["ABCD-EFGH", "ABCD-EFGH-JKM0", "ABCD-EFGH-JKMNP"]
            .into_iter()
            .enumerate()
        {
            let answer = call(
                &mut ws,
                i as u64 + 1,
                "machines.pair",
                pair_params(desk.port, bad),
            )
            .await;
            assert_eq!(
                answer["error"],
                json!({ "code": "PAIRING_INVALID", "message": "The pairing code is not valid" }),
                "{bad}"
            );
        }
        assert_eq!(desk.connections(), 0);
        // A well-formed but wrong code: the machine can't prove it, and says nothing more.
        let answer = call(
            &mut ws,
            10,
            "machines.pair",
            pair_params(desk.port, "ZZZZ-ZZZZ-ZZZZ"),
        )
        .await;
        assert_eq!(answer["error"]["code"], "PAIRING_PROOF_FAILED");
        // The machine's own refusal of the claim comes through.
        let answer = call(
            &mut ws,
            11,
            "machines.pair",
            pair_params(expired.port, CODE),
        )
        .await;
        assert_eq!(
            answer["error"],
            json!({ "code": "PAIRING_EXPIRED", "message": "The pairing code has expired" })
        );
        // Nobody there.
        let gone = {
            let mut m = FakeMachine::start(Behaviour::default());
            let p = m.port;
            m.stop();
            p
        };
        let answer = call(&mut ws, 12, "machines.pair", pair_params(gone, CODE)).await;
        assert_eq!(
            answer["error"],
            json!({ "code": "PAIRING_UNREACHABLE", "message": "The machine could not be reached" })
        );
    });
    core.stop();
}

#[test]
fn an_already_paired_machine_is_refused_before_the_code_goes() {
    let dir = tempfile::tempdir().unwrap();
    let (core, _) = core_with_secrets(dir.path());
    let desk = FakeMachine::start(Behaviour::default());
    let again = FakeMachine::start(Behaviour::default());
    block_on(async {
        let mut ws = open(&core).await;
        let first = call(&mut ws, 1, "machines.pair", pair_params(desk.port, CODE)).await;
        assert!(first.get("result").is_some(), "{first}");
        // The same machine (by id) answering elsewhere.
        let answer = call(&mut ws, 2, "machines.pair", pair_params(again.port, CODE)).await;
        assert_eq!(
            answer["error"],
            json!({ "code": "PAIRING_DUPLICATE", "message": "Already paired as Desk" })
        );
        assert_eq!(again.methods(), ["pair.proof"]);

        // This phone itself.
        let me = call(
            &mut ws,
            3,
            "hello",
            json!({ "protocolVersion": 16, "client": "t" }),
        )
        .await;
        let my_id = me["result"]["machine"]["id"].as_str().unwrap().to_string();
        let mirror = FakeMachine::start(Behaviour {
            machine_id: my_id,
            ..Behaviour::default()
        });
        let answer = call(&mut ws, 4, "machines.pair", pair_params(mirror.port, CODE)).await;
        assert_eq!(
            answer["error"],
            json!({ "code": "PAIRING_SELF", "message": "This is this machine" })
        );
        assert_eq!(mirror.methods(), ["pair.proof"]);
    });
    core.stop();
}

#[test]
fn removing_forgets_the_token_first_then_revokes_if_reachable() {
    let dir = tempfile::tempdir().unwrap();
    let (core, secrets) = core_with_secrets(dir.path());
    let desk = FakeMachine::start(Behaviour::default());
    let forgotten_first = Arc::new(AtomicBool::new(false));
    {
        let (secrets, flag, store) = (
            secrets.clone(),
            forgotten_first.clone(),
            dir.path().join("core.json"),
        );
        desk.on_revoke(move || {
            let gone = secrets.get("machine-token:machine-desk") == Ok(None)
                && !std::fs::read_to_string(&store)
                    .unwrap()
                    .contains("machine-desk");
            flag.store(gone, Ordering::SeqCst);
        });
    }
    block_on(async {
        let mut ws = open(&core).await;
        assert!(
            call(&mut ws, 1, "machines.pair", pair_params(desk.port, CODE))
                .await
                .get("result")
                .is_some()
        );
        let (answer, events) = call_with_events(
            &mut ws,
            2,
            "machines.remove",
            json!({ "machineId": "machine-desk", "revoke": true }),
        )
        .await;
        assert_eq!(answer["result"], json!({ "revoked": true }));
        assert!(
            forgotten_first.load(Ordering::SeqCst),
            "the machine was asked before it was forgotten"
        );
        // Over the pinned link, as this device, for its own id.
        assert_eq!(
            desk.protocols().last().unwrap(),
            &format!("threadgarden-device.{}", desk.token)
        );
        let revoke: Value = serde_json::from_str(desk.frames().last().unwrap()).unwrap();
        assert_eq!(revoke["method"], "devices.revoke");
        assert_eq!(revoke["params"], json!({ "deviceId": desk.device_id }));
        changed_to(&mut ws, &events, json!([])).await;
        assert_eq!(
            call(&mut ws, 3, "machines.list", json!({})).await["result"],
            json!([])
        );
    });

    // Unreachable: forgotten all the same, `revoked: false`.
    let mut away = FakeMachine::start(Behaviour {
        machine_id: "machine-away".into(),
        ..Behaviour::default()
    });
    block_on(async {
        let mut ws = open(&core).await;
        assert!(
            call(&mut ws, 1, "machines.pair", pair_params(away.port, CODE))
                .await
                .get("result")
                .is_some()
        );
        away.stop();
        let answer = call(
            &mut ws,
            2,
            "machines.remove",
            json!({ "machineId": "machine-away", "revoke": true }),
        )
        .await;
        assert_eq!(answer["result"], json!({ "revoked": false }));
        assert_eq!(
            call(&mut ws, 3, "machines.list", json!({})).await["result"],
            json!([])
        );
    });
    assert_eq!(secrets.get("machine-token:machine-away"), Ok(None));
    core.stop();
}

#[test]
fn tokens_never_reach_the_store_file_or_a_log() {
    let dir = tempfile::tempdir().unwrap();
    let (core, secrets) = core_with_secrets(dir.path());
    let desk = FakeMachine::start(Behaviour::default());
    block_on(async {
        let mut ws = open(&core).await;
        assert!(
            call(&mut ws, 1, "machines.pair", pair_params(desk.port, CODE))
                .await
                .get("result")
                .is_some()
        );
        let renamed = call(
            &mut ws,
            2,
            "machines.update",
            json!({ "machineId": "machine-desk", "name": "Study" }),
        )
        .await;
        assert_eq!(renamed["result"]["name"], "Study", "{renamed}");
    });
    core.stop();
    assert_eq!(
        secrets.get("machine-token:machine-desk"),
        Ok(Some(desk.token.clone()))
    );
    let files = files_under(dir.path());
    assert!(!files.is_empty());
    for (path, text) in files {
        assert!(!text.contains(&desk.token), "the token is in {path}");
        assert!(!text.contains("ABCDEFGHJKMN"), "the code is in {path}");
    }
    // Nor in what the core shows of itself.
    assert!(!format!("{core:?}").contains(&desk.token));
}

#[test]
fn a_machine_is_renamed_and_moved_its_pin_kept() {
    let dir = tempfile::tempdir().unwrap();
    let (core, _) = core_with_secrets(dir.path());
    let desk = FakeMachine::start(Behaviour::default());
    block_on(async {
        let mut ws = open(&core).await;
        assert!(
            call(&mut ws, 1, "machines.pair", pair_params(desk.port, CODE))
                .await
                .get("result")
                .is_some()
        );
        let moved = call(
            &mut ws,
            2,
            "machines.update",
            json!({ "machineId": "machine-desk", "name": "  Study  ", "address": "desk.local", "port": 47381 }),
        )
        .await;
        let m = &moved["result"];
        assert_eq!(
            (m["name"].clone(), m["address"].clone(), m["port"].clone()),
            (json!("Study"), json!("desk.local"), json!(47381))
        );
        assert_eq!(m["fingerprint"], desk.fingerprint);
        for (i, bad) in [
            json!({ "machineId": "machine-desk", "name": "" }),
            json!({ "machineId": "machine-desk", "name": "x".repeat(41) }),
            json!({ "machineId": "machine-desk", "address": "no spaces" }),
            json!({ "machineId": "machine-desk", "port": 0 }),
        ]
        .into_iter()
        .enumerate()
        {
            let answer = call(&mut ws, 10 + i as u64, "machines.update", bad.clone()).await;
            assert_eq!(answer["error"]["code"], "INVALID_PARAMS", "{bad}");
        }
        let answer = call(
            &mut ws,
            20,
            "machines.update",
            json!({ "machineId": "nope", "name": "X" }),
        )
        .await;
        assert_eq!(
            answer["error"],
            json!({ "code": "NOT_FOUND", "message": "No such machine" })
        );
        let answer = call(
            &mut ws,
            21,
            "machines.unlock",
            json!({ "machineId": "machine-desk", "token": "a".repeat(64) }),
        )
        .await;
        assert_eq!(answer["result"], json!({}));
    });
    core.stop();
}

#[test]
fn removing_revokes_at_the_first_address_that_answers() {
    let dir = tempfile::tempdir().unwrap();
    let (core, _) = core_with_secrets(dir.path());
    let desk = FakeMachine::start(Behaviour::default());
    block_on(async {
        let mut ws = open(&core).await;
        assert!(
            call(&mut ws, 1, "machines.pair", pair_params(desk.port, CODE))
                .await
                .get("result")
                .is_some()
        );
        // First an address nothing answers at (TEST-NET-1), then the machine's.
        let moved = call(
            &mut ws,
            2,
            "machines.update",
            json!({ "machineId": "machine-desk", "addresses": ["192.0.2.1", "127.0.0.1"] }),
        )
        .await;
        assert!(moved.get("result").is_some(), "{moved}");
        let answer = call(
            &mut ws,
            3,
            "machines.remove",
            json!({ "machineId": "machine-desk", "revoke": true }),
        )
        .await;
        assert_eq!(answer["result"], json!({ "revoked": true }));
        assert!(desk.methods().contains(&"devices.revoke".to_string()));
    });
    core.stop();
}

#[test]
fn a_revoke_answered_by_a_4403_close_counts_as_revoked() {
    let dir = tempfile::tempdir().unwrap();
    let (core, _) = core_with_secrets(dir.path());
    let desk = FakeMachine::start(Behaviour {
        revoke_closes: true,
        ..Behaviour::default()
    });
    block_on(async {
        let mut ws = open(&core).await;
        assert!(
            call(&mut ws, 1, "machines.pair", pair_params(desk.port, CODE))
                .await
                .get("result")
                .is_some()
        );
        let answer = call(
            &mut ws,
            2,
            "machines.remove",
            json!({ "machineId": "machine-desk", "revoke": true }),
        )
        .await;
        assert_eq!(answer["result"], json!({ "revoked": true }));
    });
    core.stop();
}

/// Secrets that can't be written (a Keystore key that's gone).
struct Unwritable;

impl Secrets for Unwritable {
    fn get(&self, _: &str) -> Result<Option<String>, threadgarden_core::secrets::SecretsError> {
        Ok(None)
    }
    fn set(&self, _: &str, _: &str) -> Result<(), threadgarden_core::secrets::SecretsError> {
        Err(threadgarden_core::secrets::SecretsError(
            "no keystore".into(),
        ))
    }
    fn delete(&self, _: &str) -> Result<(), threadgarden_core::secrets::SecretsError> {
        Ok(())
    }
}

#[test]
fn a_pairing_that_cant_be_kept_is_undone_on_the_machine() {
    let dir = tempfile::tempdir().unwrap();
    let config = threadgarden_core::CoreConfig {
        secrets: Arc::new(Unwritable),
        ..support::config(dir.path())
    };
    let core = threadgarden_core::Core::spawn(config).unwrap();
    let desk = FakeMachine::start(Behaviour::default());
    block_on(async {
        let mut ws = open(&core).await;
        let answer = call(&mut ws, 1, "machines.pair", pair_params(desk.port, CODE)).await;
        assert_eq!(answer["error"]["code"], "INTERNAL", "{answer}");
        assert_eq!(
            call(&mut ws, 2, "machines.list", json!({})).await["result"],
            json!([])
        );
        // The machine is asked to forget the device it just made.
        let asked = async {
            while !desk.methods().contains(&"devices.revoke".to_string()) {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        };
        tokio::time::timeout(std::time::Duration::from_secs(5), asked)
            .await
            .expect("devices.revoke");
    });
    core.stop();
}

#[test]
fn removing_a_machine_moved_to_an_impostor_sends_it_no_token() {
    let dir = tempfile::tempdir().unwrap();
    let (core, _) = core_with_secrets(dir.path());
    let desk = FakeMachine::start(Behaviour::default());
    let impostor = FakeMachine::start(Behaviour::default());
    block_on(async {
        let mut ws = open(&core).await;
        assert!(
            call(&mut ws, 1, "machines.pair", pair_params(desk.port, CODE))
                .await
                .get("result")
                .is_some()
        );
        let moved = call(
            &mut ws,
            2,
            "machines.update",
            json!({ "machineId": "machine-desk", "port": impostor.port }),
        )
        .await;
        assert!(moved.get("result").is_some(), "{moved}");
        let answer = call(
            &mut ws,
            3,
            "machines.remove",
            json!({ "machineId": "machine-desk", "revoke": true }),
        )
        .await;
        assert_eq!(answer["result"], json!({ "revoked": false }));
    });
    // The pinned link failed in the TLS handshake: no upgrade, so no token, and no frame.
    assert!(impostor.connections() >= 1);
    assert!(
        impostor.protocols().is_empty(),
        "{:?}",
        impostor.protocols()
    );
    assert!(impostor.frames().is_empty());
    core.stop();
}

#[test]
fn pairing_with_a_machine_that_stops_answering_ends_by_its_deadline() {
    let dir = tempfile::tempdir().unwrap();
    let deadline = std::time::Duration::from_millis(600);
    let timing = threadgarden_core::Timing {
        pairing: deadline,
        ..threadgarden_core::Timing::default()
    };
    let core =
        threadgarden_core::Core::spawn_with_timing(support::config(dir.path()), timing).unwrap();
    let silent = FakeMachine::start(Behaviour {
        stall_pairing: true,
        ..Behaviour::default()
    });
    block_on(async {
        let mut ws = open(&core).await;
        let started = std::time::Instant::now();
        let answer = call(&mut ws, 1, "machines.pair", pair_params(silent.port, CODE)).await;
        let took = started.elapsed();
        assert_eq!(answer["error"]["code"], "PAIRING_UNREACHABLE", "{answer}");
        // The deadline covers closing the socket too.
        assert!(
            took < deadline + std::time::Duration::from_millis(300),
            "took {took:?}"
        );
    });
    core.stop();
}

/// Secrets that count their reads (a Keystore call each, on Android).
#[derive(Default)]
struct Counting {
    inner: threadgarden_core::secrets::MemorySecrets,
    gets: std::sync::atomic::AtomicUsize,
}

impl Secrets for Counting {
    fn get(&self, key: &str) -> Result<Option<String>, threadgarden_core::secrets::SecretsError> {
        self.gets.fetch_add(1, Ordering::SeqCst);
        self.inner.get(key)
    }
    fn set(&self, key: &str, value: &str) -> Result<(), threadgarden_core::secrets::SecretsError> {
        self.inner.set(key, value)
    }
    fn delete(&self, key: &str) -> Result<(), threadgarden_core::secrets::SecretsError> {
        self.inner.delete(key)
    }
}

#[test]
fn listing_machines_never_asks_the_keystore() {
    let dir = tempfile::tempdir().unwrap();
    let secrets = Arc::new(Counting::default());
    let config = threadgarden_core::CoreConfig {
        secrets: secrets.clone(),
        ..support::config(dir.path())
    };
    let core = threadgarden_core::Core::spawn(config).unwrap();
    // The alert link reads the token too (off the runtime): only the list is counted here.
    core.disconnect().unwrap();
    let desk = FakeMachine::start(Behaviour::default());
    block_on(async {
        let mut ws = open(&core).await;
        assert!(
            call(&mut ws, 1, "machines.pair", pair_params(desk.port, CODE))
                .await
                .get("result")
                .is_some()
        );
        let before = secrets.gets.load(Ordering::SeqCst);
        for id in 2..7 {
            let list = call(&mut ws, id, "machines.list", json!({})).await;
            assert_eq!(list["result"][0]["unlocked"], true);
        }
        assert_eq!(secrets.gets.load(Ordering::SeqCst), before);
    });
    core.stop();
}

#[cfg(unix)]
#[test]
fn a_remove_the_store_cant_write_keeps_the_token() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let (core, secrets) = core_with_secrets(dir.path());
    let desk = FakeMachine::start(Behaviour::default());
    block_on(async {
        let mut ws = open(&core).await;
        assert!(
            call(&mut ws, 1, "machines.pair", pair_params(desk.port, CODE))
                .await
                .get("result")
                .is_some()
        );
        // The store can't be written now (a full disk, say).
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o555)).unwrap();
        let answer = call(
            &mut ws,
            2,
            "machines.remove",
            json!({ "machineId": "machine-desk", "revoke": true }),
        )
        .await;
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(answer["error"]["code"], "INTERNAL", "{answer}");
        // Still paired, still with its token (so it can be removed, and revoked, again).
        assert_eq!(
            call(&mut ws, 3, "machines.list", json!({})).await["result"][0]["unlocked"],
            true
        );
        assert!(!desk.methods().contains(&"devices.revoke".to_string()));
        let again = call(
            &mut ws,
            4,
            "machines.remove",
            json!({ "machineId": "machine-desk", "revoke": true }),
        )
        .await;
        assert_eq!(again["result"], json!({ "revoked": true }));
    });
    assert_eq!(secrets.get("machine-token:machine-desk"), Ok(None));
    core.stop();
}

/// `open_first_link`: a paired machine dialled at every address it has, all
/// on one port, as `openFirstLink` in `link.ts`. Two listeners stand on the
/// same port, one on each loopback (IPv4 and IPv6), each its own kind of
/// machine. A failure that has to come fast comes from a listener that hangs
/// up at once, never a closed port (Windows takes about 2 s to refuse one).
mod open_first_link {
    use std::future::Future;
    use std::net::{IpAddr, TcpListener as StdListener};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{Duration, Instant};

    use futures_util::{SinkExt, StreamExt};
    use threadgarden_core::{Link, LinkError, Peer, open_first_link};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;
    use tokio::sync::watch;
    use tokio_tungstenite::tungstenite::Message;

    use super::machine::{Behaviour, FakeMachine, TestCert};
    use super::support::block_on;

    const V4: &str = "127.0.0.1";
    const V6: &str = "::1";

    /// One port, held on both loopbacks.
    fn listeners() -> (StdListener, StdListener) {
        if let Err(e) = StdListener::bind((V6, 0)) {
            panic!("these tests need the IPv6 loopback (::1): {e}");
        }
        for _ in 0..100 {
            let v4 = StdListener::bind((V4, 0)).unwrap();
            let port = v4.local_addr().unwrap().port();
            // Taken on ::1 already: another port.
            if let Ok(v6) = StdListener::bind((V6, port)) {
                return (v4, v6);
            }
        }
        panic!("no port free on both loopbacks");
    }

    fn port_of(listener: &StdListener) -> u16 {
        listener.local_addr().unwrap().port()
    }

    /// The device protocol the fake machines let in.
    fn device() -> String {
        format!("threadgarden-device.{}", "7".repeat(64))
    }

    async fn dial(
        port: u16,
        addresses: &[&str],
        pin: &str,
        timeout_ms: u64,
        stagger_ms: u64,
    ) -> Result<(Link, Peer), LinkError> {
        let addresses: Vec<String> = addresses.iter().map(|a| a.to_string()).collect();
        open_first_link(
            &addresses,
            port,
            &device(),
            Some(pin),
            Duration::from_millis(timeout_ms),
            Duration::from_millis(stagger_ms),
            1024 * 1024,
        )
        .await
    }

    /// Where the link went.
    fn address_of(link: &Link) -> IpAddr {
        link.get_ref().get_ref().0.peer_addr().unwrap().ip()
    }

    fn ip(a: &str) -> IpAddr {
        a.parse().unwrap()
    }

    /// Waits up to 3 s for `f`.
    async fn eventually(what: &str, f: impl Fn() -> bool) {
        let until = Instant::now() + Duration::from_secs(3);
        while !f() {
            assert!(Instant::now() < until, "{what}");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    /// A listener of the tests' own, on its own runtime: what each
    /// connection gets, and how many came and ended.
    struct Side {
        runtime: Option<tokio::runtime::Runtime>,
        connections: Arc<AtomicUsize>,
        closed: Arc<AtomicUsize>,
        connected: watch::Receiver<usize>,
    }

    impl Side {
        fn start<F, Fut>(listener: StdListener, serve: F) -> Side
        where
            F: Fn(TcpStream) -> Fut + Send + 'static,
            Fut: Future<Output = ()> + Send + 'static,
        {
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(1)
                .enable_all()
                .build()
                .unwrap();
            listener.set_nonblocking(true).unwrap();
            let listener = {
                let _in = runtime.enter();
                tokio::net::TcpListener::from_std(listener).unwrap()
            };
            let connections = Arc::new(AtomicUsize::new(0));
            let closed = Arc::new(AtomicUsize::new(0));
            let (tx, connected) = watch::channel(0);
            let (c, d) = (connections.clone(), closed.clone());
            runtime.spawn(async move {
                while let Ok((tcp, _)) = listener.accept().await {
                    tx.send_replace(c.fetch_add(1, Ordering::SeqCst) + 1);
                    let (serving, d) = (serve(tcp), d.clone());
                    tokio::spawn(async move {
                        serving.await;
                        d.fetch_add(1, Ordering::SeqCst);
                    });
                }
            });
            Side {
                runtime: Some(runtime),
                connections,
                closed,
                connected,
            }
        }

        fn connections(&self) -> usize {
            self.connections.load(Ordering::SeqCst)
        }

        /// Connections that ended, from the other side.
        fn closed(&self) -> usize {
            self.closed.load(Ordering::SeqCst)
        }
    }

    impl Drop for Side {
        fn drop(&mut self) {
            if let Some(rt) = self.runtime.take() {
                rt.shutdown_background();
            }
        }
    }

    /// Takes the connection and never says a word; it ends when the dial lets it go.
    fn black_hole(listener: StdListener) -> Side {
        Side::start(listener, |mut tcp| async move {
            let mut buf = [0u8; 1024];
            while matches!(tcp.read(&mut buf).await, Ok(n) if n > 0) {}
        })
    }

    /// Takes the connection and hangs up at once: a failure that comes fast.
    fn hangs_up(listener: StdListener) -> Side {
        Side::start(listener, |tcp| async move { drop(tcp) })
    }

    /// Reads an HTTP request's head off a TLS stream.
    async fn request_head<S: AsyncReadExt + Unpin>(tls: &mut S) -> String {
        let mut head = Vec::new();
        let mut byte = [0u8; 1];
        while !head.ends_with(b"\r\n\r\n") {
            match tls.read(&mut byte).await {
                Ok(1) => head.push(byte[0]),
                _ => break,
            }
        }
        String::from_utf8_lossy(&head).into_owned()
    }

    /// Shows `cert` and answers the upgrade 403, once `before` has a connection.
    fn refusing(listener: StdListener, cert: &TestCert, before: watch::Receiver<usize>) -> Side {
        let acceptor = cert.acceptor();
        Side::start(listener, move |tcp| {
            let (acceptor, mut before) = (acceptor.clone(), before.clone());
            async move {
                let Ok(mut tls) = acceptor.accept(tcp).await else {
                    return;
                };
                request_head(&mut tls).await;
                let _ = before.wait_for(|n| *n >= 1).await;
                let _ = tls
                    .write_all(
                        b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
                    )
                    .await;
                let _ = tls.shutdown().await;
            }
        })
    }

    #[test]
    fn first_address_wins() {
        let (v4, v6) = listeners();
        let port = port_of(&v4);
        let wobble = TestCert::new(None);
        let machine = FakeMachine::start_on(Behaviour::default(), &wobble, v4);
        let hole = black_hole(v6);
        block_on(async {
            // A stagger well past a handshake, even on a busy machine.
            let (link, peer) = dial(port, &[V4, V6], &wobble.fingerprint, 5_000, 1_000)
                .await
                .expect("a link");
            assert_eq!(address_of(&link), ip(V4));
            assert_eq!(peer.fingerprint, wobble.fingerprint);
            eventually("the link is open on the machine", || {
                machine.devices_open() == 1
            })
            .await;
            // The second address was never tried, and nothing of the dial goes on.
            tokio::time::sleep(Duration::from_millis(100)).await;
            assert_eq!(hole.connections(), 0);
        });
    }

    #[test]
    fn next_joins_after_stagger() {
        let (v4, v6) = listeners();
        let port = port_of(&v4);
        let wobble = TestCert::new(None);
        let hole = black_hole(v4);
        let _machine = FakeMachine::start_on(Behaviour::default(), &wobble, v6);
        block_on(async {
            let started = Instant::now();
            let (link, _) = dial(port, &[V4, V6], &wobble.fingerprint, 5_000, 100)
                .await
                .expect("a link");
            let took = started.elapsed();
            assert_eq!(address_of(&link), ip(V6));
            assert!(took >= Duration::from_millis(90), "took {took:?}");
            assert!(took < Duration::from_secs(2), "took {took:?}");
            // The losing attempt is let go.
            assert_eq!(hole.connections(), 1);
            eventually("the first address's attempt is closed", || {
                hole.closed() == 1
            })
            .await;
        });
    }

    #[test]
    fn fast_failure_moves_on() {
        let (v4, v6) = listeners();
        let port = port_of(&v4);
        let wobble = TestCert::new(None);
        let gone = hangs_up(v4);
        let _machine = FakeMachine::start_on(Behaviour::default(), &wobble, v6);
        block_on(async {
            let started = Instant::now();
            let (link, _) = dial(port, &[V4, V6], &wobble.fingerprint, 10_000, 5_000)
                .await
                .expect("a link");
            let took = started.elapsed();
            assert_eq!(address_of(&link), ip(V6));
            assert!(took < Duration::from_secs(2), "took {took:?}");
            assert_eq!(gone.connections(), 1);
        });
    }

    #[test]
    fn an_address_no_url_can_carry_is_skipped_at_once() {
        let (v4, _v6) = listeners();
        let port = port_of(&v4);
        let wobble = TestCert::new(None);
        let _machine = FakeMachine::start_on(Behaviour::default(), &wobble, v4);
        block_on(async {
            let started = Instant::now();
            let (link, _) = dial(port, &["a b", V4], &wobble.fingerprint, 10_000, 5_000)
                .await
                .expect("a link");
            assert_eq!(address_of(&link), ip(V4));
            assert!(started.elapsed() < Duration::from_secs(2));
        });
    }

    #[test]
    fn refused_ends_the_dial() {
        let (v4, v6) = listeners();
        let port = port_of(&v4);
        let wobble = TestCert::new(None);
        let hole = black_hole(v6);
        // Refused only once the other attempt is under way.
        let _no = refusing(v4, &wobble, hole.connected.clone());
        block_on(async {
            let started = Instant::now();
            let failed = dial(port, &[V4, V6], &wobble.fingerprint, 5_000, 0).await;
            let took = started.elapsed();
            assert_eq!(failed.err(), Some(LinkError::Refused(403)));
            assert!(took < Duration::from_secs(2), "took {took:?}");
            // The other attempt is cancelled.
            assert_eq!(hole.connections(), 1);
            eventually("the other attempt is closed", || hole.closed() == 1).await;
        });
    }

    #[test]
    fn pin_beats_unreachable() {
        let (v4, v6) = listeners();
        let port = port_of(&v4);
        let wobble = TestCert::new(None);
        // Another certificate on one, a hang-up on the other.
        let impostor_on_v4 = FakeMachine::start_on(Behaviour::default(), &TestCert::new(None), v4);
        let _gone = hangs_up(v6);
        block_on(async {
            for order in [[V4, V6], [V6, V4]] {
                let failed = dial(port, &order, &wobble.fingerprint, 5_000, 100).await;
                assert_eq!(failed.err(), Some(LinkError::Pin), "{order:?}");
            }
        });
        // The token never went to the other certificate.
        assert_eq!(impostor_on_v4.connections(), 2);
        assert!(impostor_on_v4.protocols().is_empty());
    }

    #[test]
    fn bounded_by_timeout() {
        let (v4, v6) = listeners();
        let port = port_of(&v4);
        let wobble = TestCert::new(None);
        let holes = [black_hole(v4), black_hole(v6)];
        block_on(async {
            let started = Instant::now();
            let failed = dial(port, &[V4, V6], &wobble.fingerprint, 600, 100).await;
            let took = started.elapsed();
            assert!(
                matches!(failed, Err(LinkError::Unreachable(_))),
                "{:?}",
                failed.err()
            );
            // From the first start, not the second, nor one per address.
            assert!(took >= Duration::from_millis(550), "took {took:?}");
            assert!(took < Duration::from_millis(1_100), "took {took:?}");
            for hole in &holes {
                assert_eq!(hole.connections(), 1);
                eventually("each attempt is closed", || hole.closed() == 1).await;
            }
        });
    }

    #[test]
    fn late_loser_is_closed() {
        let (v4, v6) = listeners();
        let port = port_of(&v4);
        let wobble = TestCert::new(None);
        let on_v4 = FakeMachine::start_on(Behaviour::default(), &wobble, v4);
        let on_v6 = FakeMachine::start_on(Behaviour::default(), &wobble, v6);
        block_on(async {
            // Both at once: either may win, the other is let go at whatever stage it reached.
            let (mut link, _) = dial(port, &[V4, V6], &wobble.fingerprint, 5_000, 0)
                .await
                .expect("a link");
            let (winner, loser) = if address_of(&link) == ip(V4) {
                (&on_v4, &on_v6)
            } else {
                (&on_v6, &on_v4)
            };
            eventually("the losing attempt is closed", || loser.live() == 0).await;
            assert_eq!(loser.devices_open(), 0);
            // The winner stays up, and works.
            assert_eq!(winner.live(), 1);
            link.send(Message::text("still here")).await.unwrap();
            let back = tokio::time::timeout(Duration::from_secs(5), link.next())
                .await
                .expect("an echo");
            assert!(
                matches!(&back, Some(Ok(Message::Text(t))) if t.as_str() == "still here"),
                "{back:?}"
            );
            assert_eq!(winner.devices_open(), 1);
        });
    }

    #[test]
    fn dropping_the_dial_lets_every_attempt_go() {
        let (v4, v6) = listeners();
        let port = port_of(&v4);
        let wobble = TestCert::new(None);
        let holes = [black_hole(v4), black_hole(v6)];
        block_on(async {
            let mut dialling = Box::pin(dial(port, &[V4, V6], &wobble.fingerprint, 5_000, 0));
            tokio::select! {
                done = &mut dialling => panic!("the black holes never answer: {:?}", done.err()),
                _ = eventually("both attempts under way", || {
                    holes.iter().all(|h| h.connections() == 1)
                }) => {}
            }
            // As a relay's `select!` does when its machine is dropped or the core stops.
            drop(dialling);
            for hole in &holes {
                eventually("each attempt is closed", || hole.closed() == 1).await;
            }
        });
    }

    #[test]
    fn no_address_is_unreachable() {
        block_on(async {
            let failed = dial(1, &[], "AA", 1_000, 100).await;
            assert!(matches!(failed, Err(LinkError::Unreachable(_))));
        });
    }

    /// A frame that comes in the same write as the handshake's answer is
    /// still there for the caller: tungstenite keeps what it read past the
    /// answer, and nothing reads the link until the caller does. (In Node the
    /// winner has to be held paused for that; here nothing is needed.)
    #[test]
    fn a_frame_sent_with_the_handshake_is_kept() {
        let (v4, _v6) = listeners();
        let port = port_of(&v4);
        let wobble = TestCert::new(None);
        let acceptor = wobble.acceptor();
        let _machine = Side::start(v4, move |tcp| {
            let acceptor = acceptor.clone();
            async move {
                let Ok(mut tls) = acceptor.accept(tcp).await else {
                    return;
                };
                let head = request_head(&mut tls).await;
                let key = head
                    .lines()
                    .find_map(|l| {
                        let (name, value) = l.split_once(':')?;
                        name.eq_ignore_ascii_case("sec-websocket-key")
                            .then(|| value.trim().to_string())
                    })
                    .unwrap_or_default();
                let accept =
                    tokio_tungstenite::tungstenite::handshake::derive_accept_key(key.as_bytes());
                let mut out = format!(
                    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\
                     Sec-WebSocket-Accept: {accept}\r\nSec-WebSocket-Protocol: {}\r\n\r\n",
                    device()
                )
                .into_bytes();
                out.extend_from_slice(&[0x81, 5]);
                out.extend_from_slice(b"hello");
                let _ = tls.write_all(&out).await;
                let mut buf = [0u8; 1024];
                while matches!(tls.read(&mut buf).await, Ok(n) if n > 0) {}
            }
        });
        block_on(async {
            let (mut link, _) = dial(port, &[V4], &wobble.fingerprint, 5_000, 100)
                .await
                .expect("a link");
            let first = tokio::time::timeout(Duration::from_secs(5), link.next())
                .await
                .expect("a frame");
            assert!(
                matches!(&first, Some(Ok(Message::Text(t))) if t.as_str() == "hello"),
                "{first:?}"
            );
        });
    }
}
