// Agents proposing MCP servers (design `mcp-gateway` D14): the card is the only way in, whatever the permission mode.
// Included into `orchestrator::tests` for its fixture and the tool-call helpers of `lead_setup_tests.rs` and
// `secret_tests.rs`.

mod mcp_proposal_tests {
    use super::*;

    fn gateway_on(fixture: &Fixture, on: bool) {
        fixture
            .orchestrator
            .inner
            .settings
            .update(|settings| {
                let mut next = settings.clone();
                next.mcp_gateway.enabled = on;
                Some((next, ()))
            })
            .unwrap();
    }

    async fn proposal_thread(fixture: &Fixture, mode: PermissionMode) -> (Thread, Arc<LiveSession>) {
        let mut thread = fixture.thread(ThreadStatus::Idle);
        thread.permission_mode = mode;
        fixture.store.thread_upsert(&thread).unwrap();
        let (live, _) = fixture.active_app_tool_session(&thread).await;
        (thread, live)
    }

    #[tokio::test]
    async fn only_the_users_answer_adds_a_server_even_in_full_access_and_it_is_turned_on_for_the_thread() {
        let fixture = Fixture::new();
        std::fs::create_dir_all(&fixture.root).unwrap();
        gateway_on(&fixture, true);
        let (thread, live) = proposal_thread(&fixture, PermissionMode::FullAccess).await;
        let call = start_tool_call(&fixture, &thread, &live, "m1", "kybern_mcp_propose", json!({"catalog_id": "sentry", "reason": "Read the crash behind issue 12"}));
        let card = secret_card(&live).await;
        let (request, _) = fixture.store.approval_get(card).unwrap().unwrap();
        assert_eq!(request.tool_name, MCP_PROPOSAL_TOOL);
        assert!(!request.agent_answerable(), "no agent answers it for the user");
        let input: McpProposalInput = serde_json::from_value(request.input).unwrap();
        assert_eq!((input.name.as_str(), input.target.as_str()), ("sentry", "https://mcp.sentry.dev/mcp"), "the catalog's verified address");
        assert!(fixture.orchestrator.inner.settings.get().mcp_gateway.servers.is_empty(), "nothing is added before the user answers");
        assert!(!call.is_finished(), "Full access doesn't answer the card");

        fixture.orchestrator.respond_approval(card, ApprovalDecision::AllowOnce).await.unwrap();
        let result = call.await.unwrap().unwrap();
        assert_eq!(result["status"], "added", "{result}");
        let gateway = fixture.orchestrator.inner.settings.get().mcp_gateway;
        assert_eq!(gateway.servers["sentry"].transport, input.server.transport);
        assert_eq!(gateway.threads[&thread.id.to_string()]["sentry"].enabled, Some(true));

        // Proposed again, it is already there: no second card.
        let again = start_tool_call(&fixture, &thread, &live, "m2", "kybern_mcp_propose", json!({"catalog_id": "sentry", "reason": "again"}));
        assert_eq!(again.await.unwrap().unwrap()["status"], "already_listed");
    }

    #[tokio::test]
    async fn a_dismissed_proposal_adds_nothing_and_the_tools_need_the_gateway_on() {
        let fixture = Fixture::new();
        std::fs::create_dir_all(&fixture.root).unwrap();
        gateway_on(&fixture, true);
        let (thread, live) = proposal_thread(&fixture, PermissionMode::Supervised).await;
        let call = start_tool_call(&fixture, &thread, &live, "d1", "kybern_mcp_propose", json!({"catalog_id": "linear", "reason": "Track the bug"}));
        let card = secret_card(&live).await;
        fixture.orchestrator.respond_approval(card, ApprovalDecision::Deny { reason: None }).await.unwrap();
        let result = call.await.unwrap().unwrap();
        assert_eq!(result["status"], "dismissed", "{result}");
        assert!(fixture.orchestrator.inner.settings.get().mcp_gateway.servers.is_empty());

        // A written key never reaches a card.
        let keyed = start_tool_call(
            &fixture,
            &thread,
            &live,
            "d2",
            "kybern_mcp_propose",
            json!({"name": "acme", "url": "https://mcp.acme.test/mcp", "headers": {"Authorization": "Bearer sk-live-1"}, "reason": "r"}),
        );
        assert!(keyed.await.unwrap().unwrap_err().to_string().contains("never takes a key from an agent"));

        gateway_on(&fixture, false);
        let off = start_tool_call(&fixture, &thread, &live, "d3", "kybern_mcp_found", json!({}));
        assert!(off.await.unwrap().unwrap_err().to_string().contains("Settings → Tools"));
    }

    /// A server added with a `${NAME}` nobody set yet: the result says to ask for it, and `kybern_request_secret` with
    /// `mcp_server` asks on a card of its own, checked before the user is asked.
    #[tokio::test]
    async fn a_reference_left_unset_is_asked_for_with_request_secret() {
        const TOKEN: &str = "KYBERN_TEST_PROPOSAL_TOKEN_NEVER_SET";
        let fixture = Fixture::new();
        std::fs::create_dir_all(&fixture.root).unwrap();
        gateway_on(&fixture, true);
        let (thread, live) = proposal_thread(&fixture, PermissionMode::Supervised).await;
        let call = start_tool_call(
            &fixture,
            &thread,
            &live,
            "k1",
            "kybern_mcp_propose",
            json!({"name": "kdi", "url": "https://kdi.example.test/mcp", "headers": {"Authorization": format!("Bearer ${{{TOKEN}}}")}, "reason": "Query kdi"}),
        );
        let card = secret_card(&live).await;
        fixture.orchestrator.respond_approval(card, ApprovalDecision::AllowOnce).await.unwrap();
        let result = call.await.unwrap().unwrap();
        assert_eq!((result["status"].as_str(), &result["needs_secret"]), (Some("added"), &json!([TOKEN])), "{result}");
        assert!(result["message"].as_str().unwrap().contains("kybern_request_secret"), "{result}");

        let ask = |call: &'static str, extra: serde_json::Value| {
            let mut args = json!({"label": "kdi token", "reason": "Reach kdi", "env_key": TOKEN});
            args.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            start_tool_call(&fixture, &thread, &live, call, "kybern_request_secret", args)
        };
        // Refused before any card: a server the list doesn't have, or a name it doesn't read.
        let missing = ask("s1", json!({"mcp_server": "nope"})).await.unwrap().unwrap_err().to_string();
        assert!(missing.contains("no server named nope"), "{missing}");
        let wrong = ask("s2", json!({"mcp_server": "kdi", "env_key": "OTHER"})).await.unwrap().unwrap_err().to_string();
        assert!(wrong.contains("no header or env value that reads ${OTHER}") && wrong.contains(TOKEN), "{wrong}");

        let call = ask("s3", json!({"mcp_server": "kdi"}));
        let card = secret_card(&live).await;
        let (request, _) = fixture.store.approval_get(card).unwrap().unwrap();
        let input: SecretRequestInput = serde_json::from_value(request.input).unwrap();
        assert_eq!((input.mcp_server.as_deref(), input.file.as_str()), (Some("kdi"), "MCP gateway · kdi"));
        fixture.orchestrator.respond_approval(card, ApprovalDecision::Submit { response: json!({ "secret": "kdi_live_1" }) }).await.unwrap();
        let outcome = call.await.unwrap();
        let listed = fixture.orchestrator.inner.settings.get().mcp_gateway.servers["kdi"].clone();
        match crate::secret_store::current() {
            // Without a secret store nothing is kept, and the settings still hold the reference.
            None => {
                assert!(outcome.unwrap_err().to_string().contains("could not save the value for kdi"));
                let McpTransport::Http { headers, .. } = &listed.transport else { panic!("an address") };
                assert_eq!(headers[0].value, format!("Bearer ${{{TOKEN}}}"));
            }
            Some(_) => {
                assert_eq!(outcome.unwrap(), json!({"status": "saved", "env_key": TOKEN, "mcp_server": "kdi", "replaced": false}));
                let McpTransport::Http { headers, .. } = &listed.transport else { panic!("an address") };
                assert!(headers[0].secret && headers[0].value_redacted && headers[0].value.is_empty());
            }
        }
        assert!(files_containing(&fixture.root, "kdi_live_1").is_empty(), "the value is in no file Kybern wrote");
    }
}
