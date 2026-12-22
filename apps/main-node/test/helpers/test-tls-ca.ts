// Test-only self-signed CA + leaf helper for fake HTTPS upstream/control servers.
// Production egress NEVER generates a CA inside a sandbox; this helper uses
// the pure WebCrypto DER encoder from `@open-managed-agents/sandbox-gateway`.
import {
  generateEgressCa,
  signTestServerLeafCertificate,
  type EgressCaMaterial,
} from "../../../../packages/sandbox-gateway/src/egress-ca";

export interface TestTlsAuthority {
  certificatePem: string;
  ca: EgressCaMaterial;
  leafFor(host: string): Promise<{ cert: string; key: string }>;
}

export async function createTestTlsAuthority(): Promise<TestTlsAuthority> {
  const ca = await generateEgressCa();
  return {
    certificatePem: ca.certPem,
    ca,
    leafFor: (host: string) => signTestServerLeafCertificate({ ca, host }),
  };
}
