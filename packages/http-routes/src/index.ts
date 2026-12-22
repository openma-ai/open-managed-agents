// Public surface — every mount factory and the shared types.
//
// CF + Node both `import { buildXxxRoutes, type RouteServices } from
// "@open-managed-agents/http-routes"`, build their services bundle, and
// mount the routes under the same paths.

export type {
  RouteServices,
  RouteServicesArg,
  EventStreamHub,
  BackgroundRunner,
} from "./types";
export { resolveServices } from "./types";

export { buildWorkStartupFailureRoutes } from "./work-startup-failure";
export { buildWorkInputRoutes } from "./work-inputs";

export { buildModelCardRoutes } from "./model-cards";
export { modelCardProbeUrl } from "./model-cards";
export type { ModelCardRoutesDeps } from "./model-cards";

export { buildEnvironmentRoutes } from "./environments";
export type { EnvironmentRoutesDeps } from "./environments";

export { buildSandboxImageRoutes } from "./sandbox-images";
export type {
  SandboxImageListingSource,
  SandboxImageListingView,
} from "./sandbox-images";

export { buildHarnessCatalogRoutes } from "./harnesses";

export {
  buildSessionRoutes,
  sessionCreateDecisionToHttpRejection,
} from "./sessions";
export type {
  SessionRoutesDeps,
  SessionLifecycleHooks,
  SessionCreateAdmissionDecisionLike,
  OutputsAdapter,
} from "./sessions";
export {
  loadManagedSessionTrajectory,
  formatManagedSessionTrajectory,
} from "./sessions/trajectory";
export type {
  LoadedManagedSessionTrajectory,
  LoadManagedSessionTrajectoryInput,
} from "./sessions/trajectory";

export { buildTenantRoutes, buildMeRoutes } from "./tenants";
export type { TenantRoutesDeps, MeRoutesDeps } from "./tenants";

export {
  buildApiKeyRoutes,
  mintApiKeyOnStorage,
  sha256Hex,
} from "./api-keys";
export type {
  ApiKeyRoutesDeps,
  ApiKeyStorage,
  ApiKeyRecord,
  ApiKeyMeta,
} from "./api-keys";

export { buildEvalRoutes } from "./evals";
export type { EvalRoutesDeps, EvalTaskSpec } from "./evals";

export { buildIntegrationsRoutes } from "./integrations";
export type {
  IntegrationsRoutesDeps,
  IntegrationsBags,
  IntegrationsRepoBag,
  InstallProxyForwarder,
} from "./integrations";

export { buildIntegrationsGatewayRoutes } from "./integrations/gateway";
export type {
  IntegrationsGatewayDeps,
  WebhookHandler,
  WebhookHandlers,
  RateLimitHooks,
} from "./integrations/gateway";
export { buildWorkFinalizationRoutes } from "./work-finalization";

export * from "./work-bootstrap";
export { buildCoreCustomToolsRoutes } from './core-custom-tools';
export * from "./tool-requests";
