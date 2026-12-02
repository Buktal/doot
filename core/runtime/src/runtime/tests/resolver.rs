//! Unit tests for `DefaultProviderInstanceResolver` and `HostInstanceResolver`.

use std::{collections::BTreeMap, path::PathBuf, sync::Arc};

use pamu_provider_api::{
    ProviderAdapter, ProviderCapabilities, ProviderDescription, ProviderFuture,
    ProviderInstanceResolver, ProviderSession, ProviderSettings, ProviderStatus,
    ResolvedProviderInstance, SessionContext,
};
use uuid::Uuid;

use super::super::resolver::{
    DefaultProviderInstanceResolver, HostInstanceResolver, RuntimeInstanceResolver,
};
use crate::{
    RuntimeError,
    error::RuntimeCoreError,
    model::{PermissionMode, Thread},
};

/// Minimal stub adapter for exercising `DefaultProviderInstanceResolver` construction.
struct StubAdapter(&'static str, &'static str);

impl ProviderAdapter for StubAdapter {
    /// Returns static metadata for the stub adapter.
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: self.0,
            name: self.1,
            capabilities: ProviderCapabilities::default(),
            supports_server_url: false,
        }
    }

    /// Reports unavailable for stub probes.
    fn probe(&self, _settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        Box::pin(async { ProviderStatus::unavailable("stub") })
    }

    /// Rejects session startup for stub adapters.
    fn connect(&self, _context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        Box::pin(async { Err("stub".into()) })
    }
}

/// Static in-memory `ProviderInstanceResolver` for unit testing `HostInstanceResolver`.
struct StaticHostResolver(Option<ResolvedProviderInstance>);

impl ProviderInstanceResolver for StaticHostResolver {
    /// Resolves only when the configured instance ID matches.
    fn resolve(&self, instance_id: &str) -> Result<ResolvedProviderInstance, String> {
        self.0
            .as_ref()
            .filter(|item| item.instance_id == instance_id)
            .cloned()
            .ok_or_else(|| format!("missing {instance_id}"))
    }
}

/// Builds a minimal `Thread` record for testing `resolve_for_turn`.
fn sample_thread(instance_id: &str, display_name: Option<&str>) -> Thread {
    Thread {
        id: Uuid::new_v4(),
        workspace_id: None,
        workspace: PathBuf::from("/tmp/ws"),
        provider: ProviderSettings {
            provider: "claude".into(),
            instance_id: Some(instance_id.into()),
            executable_path: Some(PathBuf::from("/custom/claude")),
            ..ProviderSettings::default()
        },
        instance_id: instance_id.into(),
        instance_display_name: display_name.map(str::to_string),
        instance_accent_color: None,
        instance_deleted: false,
        title: None,
        title_locked: false,
        native_session: None,
        permission_mode: PermissionMode::ReadOnly,
        model_id: None,
        reasoning_effort: None,
        pinned_at: None,
        archived_at: None,
        created_at: 0,
        updated_at: 0,
    }
}

/// Verifies `DefaultProviderInstanceResolver` resolves registered providers and preserves inline settings.
#[test]
fn default_resolver_resolves_registered_providers_and_preserves_inline_settings() {
    let mut providers: BTreeMap<&'static str, Arc<dyn ProviderAdapter>> = BTreeMap::new();
    providers.insert("claude", Arc::new(StubAdapter("claude", "Claude Code")));
    let resolver = DefaultProviderInstanceResolver::from_providers(&providers);

    assert!(ProviderInstanceResolver::exists(&resolver, "claude"));
    assert!(!ProviderInstanceResolver::exists(&resolver, "unknown"));

    let resolved = ProviderInstanceResolver::resolve(&resolver, "claude").unwrap();
    assert_eq!(resolved.instance_id, "claude");
    assert_eq!(resolved.display_name, "Claude Code");
    assert!(resolved.enabled);
    assert_eq!(resolved.runtime_settings.provider, "claude");

    assert!(matches!(
        resolver.resolve_instance("unknown"),
        Err(RuntimeError::Core(
            RuntimeCoreError::ProviderInstanceNotFound(id)
        )) if id == "unknown"
    ));

    let inline = ProviderSettings {
        provider: "claude".into(),
        executable_path: Some(PathBuf::from("/fixture/claude")),
        ..ProviderSettings::default()
    };
    let created = resolver
        .resolve_for_create_thread(inline.clone(), None)
        .unwrap();
    assert_eq!(created.instance_id, "claude");
    assert_eq!(
        created.sanitized_settings.executable_path,
        inline.executable_path
    );

    let thread = sample_thread("claude", None);
    let turn_settings = resolver.resolve_for_turn(&thread).unwrap();
    assert_eq!(
        turn_settings.executable_path,
        thread.provider.executable_path
    );
    assert!(resolver.instance_exists("any-inline-id"));
}

/// Verifies `HostInstanceResolver` enforces enabled, deleted, and missing-instance error contracts.
#[test]
fn host_resolver_enforces_disabled_deleted_and_missing_contracts() {
    let disabled_instance = ResolvedProviderInstance {
        instance_id: "claude-work".into(),
        display_name: "Claude Work".into(),
        accent_color: None,
        enabled: false,
        sanitized_settings: ProviderSettings::new("claude"),
        runtime_settings: ProviderSettings::new("claude"),
    };
    let host = HostInstanceResolver::new(Arc::new(StaticHostResolver(Some(disabled_instance))));
    let thread = sample_thread("claude-work", Some("Claude Work"));

    assert!(host.instance_exists("claude-work"));
    assert!(!host.instance_exists("missing"));
    assert!(matches!(
        host.resolve_for_create_thread(
            ProviderSettings::new("claude"),
            Some("claude-work".into())
        ),
        Err(RuntimeError::Core(
            RuntimeCoreError::ProviderInstanceDisabled(name)
        )) if name == "Claude Work"
    ));
    assert!(matches!(
        host.resolve_for_turn(&thread),
        Err(RuntimeError::Core(
            RuntimeCoreError::ProviderInstanceDisabled(name)
        )) if name == "Claude Work"
    ));

    let empty_host = HostInstanceResolver::new(Arc::new(StaticHostResolver(None)));
    assert!(matches!(
        empty_host.resolve_for_turn(&thread),
        Err(RuntimeError::Core(
            RuntimeCoreError::ProviderInstanceDeleted(label)
        )) if label == "Claude Work"
    ));
    assert!(matches!(
        empty_host.hydrate_settings(ProviderSettings {
            provider: "claude".into(),
            instance_id: Some("missing".into()),
            ..ProviderSettings::default()
        }),
        Err(RuntimeError::Core(
            RuntimeCoreError::ProviderInstanceNotFound(id)
        )) if id == "missing"
    ));
    let adhoc = ProviderSettings::new("claude");
    assert_eq!(
        empty_host.hydrate_settings(adhoc.clone()).unwrap().provider,
        adhoc.provider
    );
}
