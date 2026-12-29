import { resolveConcurrencyDefault } from './limits';

// Derived from device RAM with no Platform branch: mobile tends to report no `deviceMemory`, which
// yields the conservative value.
export function autoNetworkConcurrency(): number {
  const deviceMemoryGB = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  return resolveConcurrencyDefault(deviceMemoryGB);
}
