import type { AuthPlugin, BondPluginDescriptor } from "@openma/console-engine";
import type { Layer } from "effect";
import type { ReactNode } from "react";

export interface AuthPluginUi {
  readonly id: string;
  readonly label: string;
  readonly layer: Layer.Layer<AuthPlugin>;
  /** Optional Fetch credentials mode (e.g. `"include"` for HttpOnly Cookie BFF plugins). */
  readonly credentials?: RequestCredentials;
  readonly renderBadge: (
    onAuthenticate: () => void,
    status: string,
    onSignOut?: () => void,
  ) => ReactNode;
}

export interface BondPluginUi {
  readonly descriptor: BondPluginDescriptor;
  readonly renderPage: () => ReactNode;
  readonly renderSessionPanel: (sessionId: string) => ReactNode;
}
