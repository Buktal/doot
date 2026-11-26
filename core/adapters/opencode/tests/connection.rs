// OpenCode connection rules contract: valid URLs are normalized and stored, invalid shapes are rejected case by case, empty values count as unset.
use doot_adapter_opencode::OpenCodeAdapter;
use doot_provider_api::{ProviderAdapter, ProviderSettings, WorkspaceBinding};

fn settings(url: Option<&str>) -> ProviderSettings {
    ProviderSettings {
        provider: "opencode".into(),
        executable_path: None,
        server_url: url.map(Into::into),
        ..ProviderSettings::default()
    }
}

// Exercises each accepted and rejected URL shape against the adapter's rules.
#[test]
fn normalizes_and_rejects_server_urls() {
    let adapter = OpenCodeAdapter::default();
    let ok = adapter
        .normalize_settings(settings(Some(" http://127.0.0.1:4096 ")))
        .unwrap();
    assert_eq!(ok.server_url.as_deref(), Some("http://127.0.0.1:4096/"));
    assert_eq!(
        adapter.workspace_binding(&ok),
        WorkspaceBinding::Remote,
        "远端地址应按远端语义处理工作目录"
    );

    let empty = adapter.normalize_settings(settings(Some("  "))).unwrap();
    assert_eq!(empty.server_url, None);
    assert_eq!(adapter.workspace_binding(&empty), WorkspaceBinding::Local);

    for invalid in [
        "ftp://127.0.0.1",
        "http://user:pass@127.0.0.1",
        "http://127.0.0.1/?x=1",
        "http://127.0.0.1/#frag",
        "http://",
        "not a url",
    ] {
        assert!(
            adapter.normalize_settings(settings(Some(invalid))).is_err(),
            "应拒绝无效服务地址：{invalid}"
        );
    }
}
