import type Anthropic from "@anthropic-ai/sdk";
import type { APIPromise } from "@anthropic-ai/sdk/api-promise";
import type { PageCursor, PagePromise } from "@anthropic-ai/sdk/core/pagination";
import type {
  BetaEnvironment,
  EnvironmentCreateParams,
  EnvironmentUpdateParams,
} from "@anthropic-ai/sdk/resources/beta/environments/environments";

export interface OpenMaEnvironmentRuntimeAttachmentParams {
  runtime_id: string;
  placement?: "sandbox" | "host";
  env?: Record<string, string>;
}

export interface OpenMaEnvironmentRuntimeAttachment {
  runtime_id: string;
  placement: "sandbox" | "host";
  env: Record<string, string>;
}

/**
 * OpenMA-only Environment settings accepted under `_oma` without altering
 * Anthropic's official CMA `Environment.config` (`BetaCloudConfigParams`).
 *
 * - `sandbox_image`: operator catalog alias (`GET /v1/oma/sandbox_images`); `null` clears.
 * - `env`: plain (non-secret) environment variables injected as real string values
 *   inside the sandbox (aligned with OpenAI Agents API `environment.env`); `null` clears.
 *   Never place secrets here — use Vault `environment_variable` credentials instead.
 * - `runtime`: attaches a `self_hosted` Environment to a paired Runtime; `null` detaches.
 */
export interface OpenMaEnvironmentExtensionParams {
  sandbox_image?: string | null;
  env?: Record<string, string> | null;
  runtime?: OpenMaEnvironmentRuntimeAttachmentParams | null;
}

/** OpenMA extension returned with an Environment when at least one field is set. */
export interface OpenMaEnvironmentExtension {
  sandbox_image?: string;
  env?: Record<string, string>;
  runtime?: OpenMaEnvironmentRuntimeAttachment;
}

export type OpenMaEnvironmentCreateParams = EnvironmentCreateParams & {
  _oma?: OpenMaEnvironmentExtensionParams;
};

export type OpenMaEnvironmentUpdateParams = EnvironmentUpdateParams & {
  _oma?: OpenMaEnvironmentExtensionParams;
};

export type OpenMaEnvironment = BetaEnvironment & {
  _oma?: OpenMaEnvironmentExtension;
};

type OfficialEnvironments = Anthropic["beta"]["environments"];
export type OpenMaEnvironments = Omit<
  OfficialEnvironments,
  "create" | "update" | "retrieve" | "archive" | "list"
> & {
  create(
    params: OpenMaEnvironmentCreateParams,
    options?: Anthropic.RequestOptions,
  ): APIPromise<OpenMaEnvironment>;
  update(
    environmentID: string,
    params: OpenMaEnvironmentUpdateParams,
    options?: Anthropic.RequestOptions,
  ): APIPromise<OpenMaEnvironment>;
  retrieve(
    ...args: Parameters<OfficialEnvironments["retrieve"]>
  ): APIPromise<OpenMaEnvironment>;
  archive(
    ...args: Parameters<OfficialEnvironments["archive"]>
  ): APIPromise<OpenMaEnvironment>;
  list(
    ...args: Parameters<OfficialEnvironments["list"]>
  ): PagePromise<PageCursor<OpenMaEnvironment>, OpenMaEnvironment>;
};

declare module "@anthropic-ai/sdk/resources/beta/environments/environments" {
  interface Environments {
    create(
      params: OpenMaEnvironmentCreateParams,
      options?: Anthropic.RequestOptions,
    ): APIPromise<OpenMaEnvironment>;
    update(
      environmentID: string,
      params: OpenMaEnvironmentUpdateParams,
      options?: Anthropic.RequestOptions,
    ): APIPromise<OpenMaEnvironment>;
  }

  interface EnvironmentCreateParams {
    /** OpenMA-only Environment settings accepted outside CMA `config`. */
    _oma?: OpenMaEnvironmentExtensionParams;
  }

  interface EnvironmentUpdateParams {
    /** Patch OpenMA-only Environment settings. Omit to preserve; `null` clears. */
    _oma?: OpenMaEnvironmentExtensionParams;
  }

  interface BetaEnvironment {
    /** OpenMA-only Environment settings (omitted when unset). */
    _oma?: OpenMaEnvironmentExtension;
  }
}
