// The one place a `SpendAuthorization` is minted, so a billed provider call
// (task_post, live search, profile / reviews posts) cannot be written by
// accident: `DataForSeoProvider.billed()` requires the token and nothing else
// can construct it. Every billed call spends the operator's own DataForSEO key;
// the per-scan cost ceiling (`maxCostUsd`) is checked when work is admitted.
import type { AppConfig } from "../config";
import type { BilledProvider, DataForSeoProvider, ProviderScope, SpendAuthorization } from "../dataforseo/types";

/** The only mint. Keep it private to this module. */
const authorize = () => ({}) as SpendAuthorization;

export const providerScope = (b: ProviderScope): ProviderScope => ({
  name: b.name,
  placeId: b.placeId,
  domain: b.domain,
  category: b.category,
  lat: b.lat,
  lng: b.lng,
});

type ProviderDeps = {
  provider: DataForSeoProvider;
  /** Builds a provider for one business (its simulated market in local dev); unset = `provider` for all. */
  scopeProvider?: (scope: ProviderScope) => DataForSeoProvider;
  config?: Pick<AppConfig, "dataMode">;
};

/** Billed calls for work that was already admitted (a queued scan or snapshot). */
export function billedProviderFor(deps: ProviderDeps, scope?: ProviderScope): BilledProvider {
  const provider = scope && deps.scopeProvider ? deps.scopeProvider(scope) : deps.provider;
  return provider.billed(authorize());
}
