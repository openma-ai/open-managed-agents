/** The relay's wire / delivery protocol. 5 = gateway-held per-attempt CA cert
 * delivered in binding.json + remote `/v1/oma/egress/sign` leaf signing (no local
 * `ca.key`), fixed loopback port, Basic sandbox token held in memory and confirmed
 * by deliveryId. The installer replaces any relay reporting an older protocol. */
export const RELAY_PROTOCOL = 5;
