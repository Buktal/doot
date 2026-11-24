/**
 * Declares the core built-in providers surfaced in onboarding, Settings, and the composer switcher.
 * Centralizes provider metadata, OS-specific install commands, login commands, and localized hints.
 */
import type { HostPlatform } from "@/agent/shell";

export const CORE_PROVIDER_IDS = ["codex", "claude", "antigravity"] as const;

export type CoreProviderId = (typeof CORE_PROVIDER_IDS)[number];

export interface CoreProviderCommand {
  command: string;
  labelKey: string;
}

export interface CoreProviderMeta {
  id: CoreProviderId;
  nameKey: string;
  shortNameKey: string;
  protocolTagKey: string;
  subtitleKey: string;
  pathPlaceholderWindowsKey: string;
  pathPlaceholderUnixKey: string;
  authUnknownHintKey: string;
  installCommands: Record<HostPlatform, readonly CoreProviderCommand[]>;
  loginCommand: CoreProviderCommand;
  loginHintKey: string;
}

const CODEX_UNIX_INSTALL: readonly CoreProviderCommand[] = [
  {
    command: "npm i -g @openai/codex",
    labelKey: "provider.copyInstallCommand",
  },
];

const CLAUDE_UNIX_INSTALL: readonly CoreProviderCommand[] = [
  {
    command: "curl -fsSL https://claude.ai/install.sh | bash",
    labelKey: "provider.copyInstallCommand",
  },
  {
    command: "npm i -g @anthropic-ai/claude-code",
    labelKey: "provider.copyNpmInstallCommand",
  },
];

const ANTIGRAVITY_UNIX_INSTALL: readonly CoreProviderCommand[] = [
  {
    command: "curl -fsSL https://antigravity.google/cli/install.sh | sh",
    labelKey: "provider.copyInstallCommand",
  },
];

export const CORE_PROVIDER_CATALOG: Record<CoreProviderId, CoreProviderMeta> = {
  codex: {
    id: "codex",
    nameKey: "provider.codexName",
    shortNameKey: "provider.codexShortName",
    protocolTagKey: "provider.tagNative",
    subtitleKey: "provider.codexSubtitle",
    pathPlaceholderWindowsKey: "provider.codexPathWindows",
    pathPlaceholderUnixKey: "provider.codexPathUnix",
    authUnknownHintKey: "provider.authUnknownHint",
    installCommands: {
      windows: CODEX_UNIX_INSTALL,
      linux: CODEX_UNIX_INSTALL,
      macos: [
        ...CODEX_UNIX_INSTALL,
        {
          command: "brew install --cask codex",
          labelKey: "provider.copyBrewCommand",
        },
      ],
    },
    loginCommand: {
      command: "codex login",
      labelKey: "provider.copyLoginCommand",
    },
    loginHintKey: "provider.codexLoginHint",
  },
  claude: {
    id: "claude",
    nameKey: "provider.claudeName",
    shortNameKey: "provider.claudeShortName",
    protocolTagKey: "provider.tagNative",
    subtitleKey: "provider.claudeSubtitle",
    pathPlaceholderWindowsKey: "provider.claudePathWindows",
    pathPlaceholderUnixKey: "provider.claudePathUnix",
    authUnknownHintKey: "provider.authUnknownHint",
    installCommands: {
      windows: [
        {
          command: "irm https://claude.ai/install.ps1 | iex",
          labelKey: "provider.copyInstallCommand",
        },
        {
          command: "npm i -g @anthropic-ai/claude-code",
          labelKey: "provider.copyNpmInstallCommand",
        },
      ],
      macos: CLAUDE_UNIX_INSTALL,
      linux: CLAUDE_UNIX_INSTALL,
    },
    loginCommand: {
      command: "claude auth login",
      labelKey: "provider.copyLoginCommand",
    },
    loginHintKey: "provider.claudeLoginHint",
  },
  antigravity: {
    id: "antigravity",
    nameKey: "provider.antigravityName",
    shortNameKey: "provider.antigravityShortName",
    protocolTagKey: "provider.tagAcp",
    subtitleKey: "provider.antigravitySubtitle",
    pathPlaceholderWindowsKey: "provider.antigravityPathWindows",
    pathPlaceholderUnixKey: "provider.antigravityPathUnix",
    authUnknownHintKey: "provider.antigravityAuthUnknownHint",
    installCommands: {
      windows: [
        {
          command: "irm https://antigravity.google/cli/install.ps1 | iex",
          labelKey: "provider.copyInstallCommand",
        },
      ],
      macos: ANTIGRAVITY_UNIX_INSTALL,
      linux: ANTIGRAVITY_UNIX_INSTALL,
    },
    loginCommand: {
      command: "agy acp --login",
      labelKey: "provider.copyLoginCommand",
    },
    loginHintKey: "provider.antigravityLoginHint",
  },
};

// Checks whether an arbitrary string matches one of the core built-in provider IDs.
export function isCoreProviderId(
  value: string | null | undefined,
): value is CoreProviderId {
  return value === "codex" || value === "claude" || value === "antigravity";
}
